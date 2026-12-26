"""Local, run-scoped guide matching. Only source references belong in a trip."""
from collections import Counter
from datetime import date, timedelta
import re

from supertravel_server import booking_guides as catalog
from supertravel_server.booking_guides import BookingGuideQuery, Venue


class GuideConflict(Exception):
    """The requested schedule needs a decision from the traveller."""


_NUMBERS = "零一二三四五六七八"
_DAY = re.compile(r"第\s*([1-7一二三四五六七])\s*[天日]|(首日|次日|\d{4}-\d\d-\d\d)")
_ACTION = r"(?:去|选择?|安排|考虑|看|玩|逛|参观)"
_EXCLUDE = rf"(?:(?:不(?:想|要)?|别)(?:给我)?{_ACTION}|不要|避开|排除)"
_TICKET = re.compile(r"(?:学生|儿童|成人|老人|老年|团体|优待|优惠|普通日)票|普通散客")


def _visit_date(departure, day):
    try:
        return (date.fromisoformat(departure) + timedelta(days=day - 1)).isoformat() if departure else None
    except (ValueError, TypeError, OverflowError):
        return None


def _day_request(request, day, departure, *, require_day=False):
    """Keep unscoped clauses only when the target is unambiguous."""
    labels = (str(day), _NUMBERS[day], {1: "首日", 2: "次日"}.get(day), _visit_date(departure, day))
    parts = []
    current = True
    for part in re.split(r"[，,。；;！!？?\n]|、(?=[^、，。]*第)", request):
        mentions = _DAY.findall(part)
        if mentions:
            current = all((number or label) in labels for number, label in mentions)
            if current:
                parts.append(_DAY.sub(f"第{day}天", part))
        elif not require_day and (current or not _TICKET.search(part)):
            parts.append(part)
    return "，".join(parts)


def _exclusions(request):
    # “别只去免预约景点” removes a restriction. “不去需要预约的景点” adds one.
    text = re.sub(r"(?:不(?:要|想|是|用|必|能)?|别|无需|无须|并非)(?:只|仅|避开|排除)", "", request)
    required = r"(?:必须要?|需要?|要|得)(?:提前)?预约"
    exempt = r"(?:(?:免|无须|无需|不用|不必|不需要?|不要求)(?:提前)?预约|不(?:提前)?预约也(?:能|可以)进)"
    free_only = re.search(rf"(?:只|仅)(?:想)?(?:{_ACTION}|要)(?:明确)?{exempt}"
                          rf"|{_EXCLUDE}(?:任何|所有)?{required}|(?:^|，){required}的(?:景点|地方|场馆)?{_EXCLUDE}", text)
    return free_only, re.search(rf"{_EXCLUDE}(?:任何|所有)?博物馆", text)


def _venue(place, departure, day):
    visit = _visit_date(departure, day)
    if departure and not visit:
        return None
    try:
        return Venue(name=place["name"], place_id=place["id"], visit_date=visit)
    except (KeyError, ValueError, TypeError):
        return None  # Some provider names and identifiers are outside the local catalogue format.


def _visits(days, departure, saved=None):
    visits = {}
    for day in days:
        for stop in day.get("activities", []):
            key = stop.get("id")
            if not key or not stop.get("place") or not (venue := _venue(stop["place"], departure, day.get("day"))):
                continue
            query = (saved or {}).get(key, {})
            if query.get("branch") and (query["name"], query.get("place_id")) == (venue.name, venue.place_id):
                venue = venue.model_copy(update={"branch": query["branch"]})
            visits[key] = venue
    return visits


def _reference(row):
    return {key: row[key] for key in ("query", "id", "version", "source_title", "source_url", "checked_on") if key in row}


def _hint(row):
    # Catalogue prose, instructions, release times and URLs never enter model context.
    return {**row["query"], **{key: row[key] for key in ("requirement", "admit_from", "admit_until") if key in row}}


def _branch_excluded(request, name, branch):
    target = rf"(?:{re.escape(name)}[（(，,·\s]*(?:的|馆区是)?)?{re.escape(branch)}"
    return re.search(rf"(?:不(?:要|想|打算)?(?:去|选|安排)?|别去|排除|避开){target}"
                     rf"|{target}[）)]?(?:不(?:要|想)?去|(?:或|和|与|、)[^，。]*馆)", request)


def _fixed_change_requested(request, stop, day, index, *, removing, repeated, departure):
    number = day["day"]
    ordinal = rf"第[{index}{_NUMBERS[index]}](?:站|个活动)"
    if index == len(day["activities"]):
        ordinal += "|最后一站|末站|末项"
    target = rf"第{number}天的?(?:{ordinal})"
    if sum(a["title"] == stop["title"] for a in day["activities"]) == 1:
        target += rf"|(?:第{number}天的?)?{re.escape(stop['title'])}"
    target = rf"(?:{target})"
    action = r"删除|删掉|移除|取消|去掉" if removing else r"调整|[改调挪移][到至为成]|改个?时|推迟|延后|提前"
    for clause in _day_request(request, number, departure, require_day=repeated).split("，"):
        if re.search(r"不|别|禁止|保留|备注|费用|时长|提醒|门票|提前预约", clause) or (removing and "预约" in clause):
            continue
        if (not removing and re.fullmatch(r"(?:请|帮我)?调整固定(?:行程|安排|活动)", clause.strip())
                and not re.search(r"只|仅|不|别|保留|第", request)):
            return True
        if re.search(rf"(?:{action})(?:一下)?{target}|{target}(?:的?(?:开始时间|时间|预约))?(?:{action})", clause):
            return True
    return False


class GuideSession:
    def __init__(self, city=None, departure=None, stats=None, *, saved=None):
        self.city = city
        self.departure = departure
        self.saved = saved or {}
        self.cache = {}
        self.version = None
        self.stats = stats if stats is not None else {}
        self.stats.update(guide_calls=0, guide_lookups=0)
        self.references = {}

    def query(self, city, venues):
        venues = list(dict.fromkeys(venues))
        if not venues:
            return {}
        try:
            modified = catalog.CATALOG.stat().st_mtime_ns
        except OSError:
            modified = None
        version = (catalog._today(), modified, city.removesuffix("市"))
        if version != self.version:
            self.cache.clear()
            self.version = version
        missing = [v for v in venues if v not in self.cache]
        for start in range(0, len(missing), 56):
            batch = missing[start:start + 56]
            try:
                request = BookingGuideQuery(city=city, venues=batch)
            except ValueError:
                return {}  # Unsupported destination spelling cannot block an ordinary trip.
            self.stats["guide_calls"] += 1
            self.stats["guide_lookups"] += len(batch)
            rows = catalog.query_booking_guides(request)["results"]
            self.cache.update(zip(batch, rows, strict=True))
        return {venue: self.cache[venue] for venue in venues}

    def _match(self, visits, request):
        rows = self.query(self.city, visits)
        confirmed = {}
        for venue, row in rows.items():
            options = row.get("options", {}).get("branch", [])
            choices = [branch for branch in options if branch in request]
            if len(choices) != 1 or _branch_excluded(request, venue.name, choices[0]):
                continue
            branch = choices[0]
            qualified = venue.model_copy(update={"branch": branch})
            # A generic map label needs a user-selected branch, never just a single catalogue option.
            label = re.escape(branch)
            choice = rf"(?:只|就|确认)?(?:选择?|去|要|安排)?{label}"
            named = rf"{re.escape(venue.name)}[（(，,·\s]*(?:的|馆区是)?{choice}"
            ids = {v.place_id for v in self.cache if v.name == venue.name and v.place_id}
            confirmed_choice = qualified in self.cache and re.fullmatch(rf"(?:请|请帮我)?{choice}[。！]?", request)
            if confirmed_choice or (len(ids) == 1 and re.search(named, request)):
                confirmed[venue] = qualified
        matches = self.query(self.city, confirmed.values())
        rows.update({v: matches[q] for v, q in confirmed.items()})
        return rows

    def _prior_branches(self, request):
        # An explicit change of branch can still return the same generic provider ID.
        return {key: q for key, q in self.saved.items()
                if not _branch_excluded(request, q["name"], q["branch"])
                and not re.search(rf"(?:{re.escape(q['name'])}[（(，,·\s]*|改去|换到)\w+(?<!入)馆", request)}

    def hints(self, places, days, request=""):
        dates = range(1, days + 1) if self.departure else (1,)
        known = (Venue.model_validate(query) for query in self._prior_branches(request).values())
        prior = {v.model_copy(update={"branch": None}): v for v in known}
        visits = (prior.get(v, v) for place in places for day in dates if (v := _venue(place, self.departure, day)))
        rows = self._match(visits, request)
        return [_hint(row) for row in rows.values() if row["status"] == "matched"]

    def explicit(self, arguments):
        query = BookingGuideQuery.model_validate(arguments)
        if self.city and query.city.removesuffix("市") != self.city.removesuffix("市"):
            raise ValueError("预约查询须与本次目的地同城。")
        # A model may repeat a map result by name and supply the missing branch.
        venues = []
        for venue in query.venues:
            names = (venue, venue.model_copy(update={"branch": None}))
            ids = {v.place_id for v in self.cache if not venue.place_id and v.place_id and v.model_copy(update={"place_id": None}) in names}
            venues.append(venue.model_copy(update={"place_id": ids.pop()}) if len(ids) == 1 else venue)
        rows = self.query(query.city, venues).values()
        if self.city:
            return [_hint(row) for row in rows]
        self.city = query.city
        self.references = {i: _reference(row) for i, row in enumerate(rows) if row["status"] == "matched"}
        lines = []
        for row in rows:
            name = row["query"]["name"]
            if row["status"] == "ambiguous":
                labels = {"ticket": "票种", "branch": "馆区", "name": "场馆全名", "visit_date": "到访日期"}
                fields = "、".join(labels[key] for key in row["missing"])
                options = "、".join(v for values in row.get("options", {}).values() for v in values)
                lines.append(f"{name}请补充{fields}" + (f"（{options}）" if options else "") + "。")
            elif row["status"] != "matched":
                reason = {"expired": "攻略已过期", "not_yet_valid": "规则尚未生效", "conflict": "公告有冲突",
                          "out_of_range": "所选日期不适用", "unavailable": "本地攻略暂不可用"}.get(row["status"], "暂无适用的本地攻略")
                lines.append(f"{name} · {reason}，预约要求待核实。")
            else:
                lines.append(f"{row['name']} · {row['requirement']}。")
        return "\n".join([*lines, "本地攻略不含实时余票，未代办预约。"])

    def check(self, days, request, previous):
        visits = _visits(days, self.departure, self._prior_branches(request))
        rows = self._match(visits.values(), request)
        starts = {stop["id"]: (day["day"], stop["time"]) for day in days for stop in day["activities"]}
        titles = Counter(stop["title"] for day in previous or [] for stop in day["activities"])
        for day in previous or []:
            for index, stop in enumerate(day["activities"], 1):
                if not stop.get("fixedStart") or starts.get(stop["id"]) == (day["day"], stop["time"]):
                    continue
                removing = stop["id"] not in starts
                if not _fixed_change_requested(request, stop, day, index, removing=removing,
                                               repeated=titles[stop["title"]] > 1, departure=self.departure):
                    action = "移除" if removing else "调整"
                    raise GuideConflict(f"{stop['title']}已固定时间，请先确认是否{action}。")
        selected = {}
        for day in days:
            free_only, no_museums = _exclusions(_day_request(request, day["day"], self.departure))
            for stop in day["activities"]:
                key, name, time = stop["id"], stop["title"], stop["time"]
                row = rows.get(visits.get(key), {})
                if no_museums and any(re.search(r"博物[馆院]", label) for label in (
                        name, (stop.get("place") or {}).get("name", ""), row.get("name", ""))):
                    raise GuideConflict(f"{name}与不去博物馆的要求冲突，请换一个地点。")
                if free_only and row.get("requirement") != "无需预约":
                    raise GuideConflict(f"{name}没有明确免预约的依据，请换一个地点或调整要求。")
                if row.get("requirement") == "暂停开放":
                    raise GuideConflict(f"{name}在参观日暂停开放，请换地点或调整日期。")
                if (start := row.get("admit_from")) and time < start:
                    raise GuideConflict(f"{name}的入园时段从 {start} 开始，与 {time} 冲突，请确认是否调整。")
                if (end := row.get("admit_until")) and time >= end:
                    raise GuideConflict(f"{name}的入园时段在 {end} 前，与 {time} 冲突，请确认是否调整。")
                if row.get("status") == "matched":
                    selected[key] = _reference(row)
        self.references = selected


def update_draft_guides(previous, data):
    """Retain the exact prior source for an unchanged visit, including after an update."""
    meta = data.get("draftTrip") or data.get("trip")
    if not meta or data.get("draft") is None:
        data.pop("draftBookingGuides", None)
        return
    old = previous.get("draftTrip") or previous["trip"]
    refs = previous.get("draftBookingGuides", previous.get("bookingGuides", {}))
    saved = {key: ref["query"] for key, ref in refs.items()}
    before = _visits(previous.get("draft") or previous["days"], old.get("departureDate"), saved)
    after = _visits(data["draft"], meta.get("departureDate"), saved)
    kept = {k: refs[k] for k, v in after.items() if before.get(k) == v and k in refs}
    # Legacy trips may have no source yet. Pin it when a new ticket is explicitly saved.
    added = {item["activityId"] for item in data.get("draftBookingActions", []) if item not in previous.get("draftBookingActions", [])}
    changed = {k: v for k, v in after.items() if before.get(k) != v or k in added and k not in refs}
    rows = GuideSession().query(meta["destination"], changed.values())
    kept.update({k: _reference(rows[v]) for k, v in changed.items() if rows.get(v, {}).get("status") == "matched"})
    if kept or data.get("bookingGuides"):
        data["draftBookingGuides"] = kept
    else:
        data.pop("draftBookingGuides", None)
