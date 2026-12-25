"""Local, run-scoped guide matching. Only source references belong in a trip."""
from datetime import date, timedelta
import re

from supertravel_server import booking_guides as catalog
from supertravel_server.booking_guides import BookingGuideQuery, Venue


class GuideConflict(Exception):
    """The requested schedule needs a decision from the traveller."""


def _venue(place, departure, day):
    try:
        visit = (date.fromisoformat(departure) + timedelta(days=day - 1)).isoformat() if departure else None
        return Venue(name=place["name"], place_id=place["id"], visit_date=visit)
    except (KeyError, ValueError, TypeError, OverflowError):
        return None  # Some provider names and identifiers are outside the local catalogue format.


def _visits(days, departure):
    return {stop["id"]: venue for day in days for stop in day.get("activities", [])
            if stop.get("id") and stop.get("place") and (venue := _venue(stop["place"], departure, day.get("day")))}


def _reference(row):
    return {key: row[key] for key in ("query", "id", "version", "source_title", "source_url", "checked_on") if key in row}


def _hint(row):
    # Catalogue prose, instructions, release times and URLs never enter model context.
    return {**row["query"], **{key: row[key] for key in ("requirement", "admit_from", "admit_until") if key in row}}


class GuideSession:
    def __init__(self, city=None, departure=None, stats=None):
        self.city = city
        self.departure = departure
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

    def hints(self, places, days):
        dates = range(1, days + 1) if self.departure else (1,)
        visits = (v for place in places for day in dates
                  if (v := _venue(place, self.departure, day)))
        rows = self.query(self.city, visits)
        return [_hint(row) for row in rows.values() if row["status"] == "matched"]

    def explicit(self, arguments):
        query = BookingGuideQuery.model_validate(arguments)
        if self.city and query.city.removesuffix("市") != self.city.removesuffix("市"):
            raise ValueError("预约查询须与本次目的地同城。")
        # A model may repeat a map result by name. Only reuse a unique, identical visit.
        venues = []
        for venue in query.venues:
            known = [v for v in self.cache if not venue.place_id and v.place_id and v.model_copy(update={"place_id": None}) == venue]
            venues.append(known[0] if len(known) == 1 else venue)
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
        visits = _visits(days, self.departure)
        rows = self.query(self.city, visits.values())
        free_only = re.search(r"(?<!不)(?:只|仅)(?:去|选|安排|要|看|玩|考虑)(?:明确)?(?:免|无须|无需|不用|不需要)(?:提前)?预约", request)
        no_museums = re.search(r"(?:不去|不想去|不安排|不要|避开|排除)(?:任何|所有)?博物馆", request)
        # Guard fixed stops affected by the new constraints. An unrelated user-requested
        # reschedule still follows the existing draft and ticket coordination flow.
        fixed = {}
        for day in previous or []:
            for stop in day["activities"]:
                if stop.get("fixedStart"):
                    old = self.cache.get(_venue(stop.get("place"), self.departure, day["day"]), {})
                    if free_only or no_museums or old.get("admit_from") or old.get("admit_until") or old.get("requirement") == "暂停开放":
                        fixed[stop["id"]] = (day["day"], stop["time"])
        selected = {}
        for day in days:
            for stop in day["activities"]:
                key, name, time = stop["id"], stop["title"], stop["time"]
                row = rows.get(visits.get(key), {})
                if key in fixed and fixed.pop(key) != (day["day"], time):
                    raise GuideConflict(f"{name}已固定时间，请先确认是否调整。")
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
        if fixed:
            raise GuideConflict("新安排遗漏了已固定时间的活动，请先确认能否移除。")
        self.references = selected


def update_draft_guides(previous, data):
    """Retain the exact prior source for an unchanged visit, including after an update."""
    meta = data.get("draftTrip") or data.get("trip")
    if not meta or data.get("draft") is None:
        data.pop("draftBookingGuides", None)
        return
    old = previous.get("draftTrip") or previous["trip"]
    before = _visits(previous.get("draft") or previous["days"], old.get("departureDate"))
    after = _visits(data["draft"], meta.get("departureDate"))
    refs = previous.get("draftBookingGuides", previous.get("bookingGuides", {}))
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
