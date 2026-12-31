"""Local, run-scoped guide matching. Only queries and source references belong in a trip."""
from collections import Counter
from datetime import date, timedelta
import re

from supertravel_server import booking_guides as catalog
from supertravel_server.booking_guides import BookingGuideQuery, Venue


class GuideConflict(Exception):
    """The requested schedule needs a decision from the traveller."""


_NUMBERS = "零一二三四五六七八"
_DAY = re.compile(r"第\s*([1-7一二三四五六七])\s*[天日]|(首日|次日|\d{4}-\d\d-\d\d)")
_DAYS = re.compile(rf"(?:{_DAY.pattern})(?:\s*(?:和|与|及|以及|、)\s*(?:{_DAY.pattern}))*")
_ACTION = r"(?:去|选择?|安排|考虑|看|玩|逛|参观)"
_EXCLUDE = rf"(?:(?:不(?:想|要|打算)?|别)(?:给我)?(?:{_ACTION}|改[去用]|购买|买|用|订|预约)|不要|避开|排除)"
_GROUP = r"(?:(?:免费)?(?:团队|团体|旅行团队?)票?|组团|跟团(?!队|体))"
_VISITOR = re.compile(rf"普通散客|{_GROUP}|散客|(?<![\d一二两三四五六七八九十])个人(?={_ACTION}|到|身份|$)")
_PAST = re.compile(r"(?:之前|以前|以往|上次|平时|原来|过去|曾经)(?!.*(?:这次|本次|这回|现在))")
_TICKET_ACTION = re.compile(r"(?:(?P<change>改[成用为买]|换[成为]|选[择用]?)"
                            r"|使用|用|持有?|按|买|订|参加|参与|加入)(?:了|的是)?$")
_NEGATED = re.compile(r"(?:(?:不再?|没有?|别)(?:是|属于|以|要|跟|想过?|用|打算|考虑|准备)?再?|非)$")
_COMPARISON = re.compile(rf"(?:和|跟|与|像|同|比|享受)\s*(?:{_VISITOR.pattern})"
                         r"(?:的[^，]*|享[受有]|是否|有(?:什么)?)?\s*(?:[一同那]样|[相不]同|一致|同等|区别|差别)")
# A second verb, time expression or question after “去参观” does not name another place.
_DESTINATION = re.compile(r"(?:去|到(?!馆|场|达)|逛|游览|参观)\s*"
                          r"(?!参观|游览|参加|一[下次]|之[前后]|[当那]天|展览(?!馆|中心)|博物馆|(?:这个|[进到入该本])馆)"
                          r"(?!哪里|哪儿|怎么|有什么|是否|是不是|会不会|免?预约|[逛看的了需要能可时还得])\w{2,}")
_TICKET = re.compile(rf"(?:大?学生|儿童|成人|老人|老年|优待|优惠|普通日|研学联|年|免费)票"
                     rf"|特展票?|年卡|普通散客|{_GROUP}")


def _visit_date(departure, day):
    try:
        return (date.fromisoformat(departure) + timedelta(days=day - 1)).isoformat() if departure else None
    except (ValueError, TypeError, OverflowError):
        return None


def _day_request(request, day, departure, *, require_day=False, include_global=False):
    """A day heading scopes the following clauses until the next heading."""
    labels = (str(day), _NUMBERS[day], {1: "首日", 2: "次日"}.get(day), _visit_date(departure, day))
    parts = []
    current = not require_day
    request = re.sub(rf"({_DAY.pattern})[，,：:\s]+", r"\1", request)
    for part in re.split(r"[，,。；;！!？?\n]|、(?=[^、，。第]+第)", request):
        # A departure for the whole trip is not a day-one heading.
        if departure and departure in part and re.search(r"出发|[1-7一二两三四五六七](?:天|日游)", part):
            part = part.replace(departure, "")
        headings = list(_DAYS.finditer(part))
        if not headings and (current or (include_global and part.lstrip().startswith("全程"))):
            parts.append(part)
        for index, match in enumerate(headings):
            current = any((number or label) in labels for number, label in _DAY.findall(match[0]))
            if current:
                prefix = part[:match.start()] if not index else ""
                end = headings[index + 1].start() if index + 1 < len(headings) else len(part)
                parts.append(f"{prefix}第{day}天{part[match.end():end]}")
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
            if (query.get("name"), query.get("place_id")) == (venue.name, venue.place_id):
                venue = venue.model_copy(update={k: query[k] for k in ("branch", "ticket") if k in query})
            visits[key] = venue
    return visits


def _reference(row):
    if row["status"] != "matched":
        # Retain the requested ticket for rechecks, never a different ticket's source.
        return {"query": row["query"]} if row["query"].get("ticket") else None
    return {key: row[key] for key in ("query", "id", "version", "source_title", "source_url", "checked_on") if key in row}


def _hint(row):
    # Catalogue prose, instructions, release times and URLs never enter model context.
    return {**row["query"], **{key: row[key] for key in ("requirement", "admit_from", "admit_until") if key in row}}


def _labels(venue, row):
    return {venue.name, row.get("name", venue.name), *row.get("aliases", [])}


def _entry_limits(row):
    limits = {k: row[k] for k in ("admit_from", "admit_until") if k in row}
    if row.get("requirement") == "暂停开放":
        limits["requirement"] = "暂停开放"
    return limits


def _choice_excluded(text, name, field, value):
    target = rf"(?:{name}[（(，,·\s]*(?:的|馆区是|票种是)?)?{re.escape(value)}[）)]?"
    if field == "ticket" and "卡" in value:
        # A pass mentioned in a question or no longer valid cannot establish an exemption.
        unavailable = r"(?:没(?:有)?|不再?|未|无)(?:持有?|使用|购买|买|激活)?"
        invalid = r"(?:的?权益)?(?:已(?:经)?)?(?:过期|失效|用完|用尽|核销|未激活|没激活)"
        if re.search(rf"{unavailable}\s*{target}|{target}\s*(?:{invalid}|可以吗|行吗|能用吗)", text):
            return True
    alternative = r"馆区?|分区" if field == "branch" else r"票|散客|参观"
    # “东馆不要安排进行程” rejects the visit, while “东馆不要安排得太晚” only sets a time preference.
    declined = rf"{_EXCLUDE}(?:[进到](?:这次|本次)?行程[里中]?)?(?=了?\s*(?:，|$))"
    return re.search(rf"{_EXCLUDE}{target}|{target}(?:{declined}|(?:只是|作为|仅[作为])?备选|还?没定|尚未决定"
                     rf"|(?:或|还是|和|与|、)[^，。]*(?:{alternative}))", text)


def _visitor_tickets(name, parts, current, mentions_venue):
    selected, declared, local, shared = set(), set(), set(), set()
    rejected = needs_ticket = False
    for index, part in enumerate(parts):
        visitors = list(_VISITOR.finditer(part))
        if not visitors:
            continue
        here = re.search(name, part)
        if not here and (_DESTINATION.search(part) or mentions_venue(part)):
            continue  # A visit to another venue is not a day-wide declaration.
        # A comparison is not an identity. Keep both groups for a side-by-side policy question.
        if comparison := _COMPARISON.search(part):
            if len(visitors) == 1:
                continue
            if comparison[0].endswith("样") and (comparison[0].startswith("像")
                    or re.search(rf"(?:{_ACTION}|到){name}", part[:comparison.start()])):
                part = part[:comparison.start()] + part[comparison.end():]
                visitors = list(_VISITOR.finditer(part))
        for position, match in enumerate(visitors):
            ticket = catalog.canonical_ticket(match[0])
            prefix = part[:match.start()].rstrip()
            if _PAST.search(prefix, visitors[position - 1].end() if position else 0):
                continue
            # Test the entire action: “不想改成散客” does not select a new ticket.
            action = _TICKET_ACTION.search(prefix)
            before = prefix[:action.start()].rstrip() if action else prefix
            negated = _NEGATED.search(before)
            if prefix.endswith("按") and ticket.endswith("散客") and re.match(r"(?:免预约)?(?:可以|行)吗", part[match.end():]):
                continue
            if action and action["change"]:
                if negated or re.search(r"(?:能否|是否|可否|可以|能|怎么|如何)$", before):
                    continue
                if re.match(r"票?(?:需要?|要|得)(?:什么|哪些|怎么|如何)", part[match.end():]):
                    continue
            if re.search(r"退出了?$", prefix) or (negated and (action or ticket == "跟团")):
                needs_ticket = True
                continue
            if negated or len(visitors) == 1 and _choice_excluded(part, name, "ticket", match[0]):
                if current and ticket in current:
                    rejected = True
                continue
            # Bare "个人" and "散客" retain the normal visit without inventing a ticket.
            choice = None if ticket in ("个人", "散客") else ticket
            # A choice for this visit outranks a declaration, which in turn outranks a quoted policy.
            if action or (here and re.search(rf"{name}的?是$", prefix)):
                selected.add(choice)
            elif part.strip() == match[0] or re.search(r"(?:我们?|这次|本次|全程).*(?:是|属于|按|以)|作为$", prefix):
                declared.add(choice)
            elif (current and len(visitors) == 1 and part.endswith(("预约", "免约", "入馆", "进馆", "入园", "入场"))
                  and index + 1 < len(parts) and re.match(r"(?:那(?:么)?)?我们?", parts[index + 1])):
                continue  # “散客免预约，那我们呢？” refers back to the saved ticket.
            else:
                (local if here else shared).add(choice)
    return selected or declared or local or shared or ({None} if rejected else set()), needs_ticket


def _fixed_change_requested(request, stop, day, index, *, removing, repeated, departure):
    number = day["day"]
    ordinal = rf"第[{index}{_NUMBERS[index]}](?:站|个活动)"
    if index == len(day["activities"]):
        ordinal += "|最后一站|末站|末项"
    target = rf"第{number}天的?(?:{ordinal})"
    if sum(a["title"] == stop["title"] for a in day["activities"]) == 1:
        target += rf"|(?:第{number}天的?)?{re.escape(stop['title'])}"
    target = rf"(?:{target})"
    if removing:
        action = r"(?:删除|删掉|移除|取消|去掉)"
        permission = rf"(?:{action}{target}|{target}{action})$"
    else:
        when = r"(?:的?(?:开始时间|时间|时刻))?"
        move = r"(?:调整|[改调挪移][到至为成]|改个?时|推迟|延后|提前)"
        time = r"(?:[到至为成]?\s*(?:[上中下]午|[早晚]上|第\d天|\d|[一二两三四五六七八九十半]+[点时分小]))"
        permission = rf"(?:{move}(?:一下)?{target}{when}|{target}{when}{move})\s*(?:$|{time})"
    for clause in _day_request(request, number, departure, require_day=repeated).split("，"):
        clause = clause.strip()
        if re.search(r"不|别|禁止|保留|备注|费用|时长|提醒|门票|提前预约", clause) or (removing and "预约" in clause):
            continue
        if (not removing and re.fullmatch(r"(?:请|帮我)?调整固定(?:行程|安排|活动)", clause)
                and not re.search(r"只|仅|不|别|保留|第", request)):
            return True
        if re.search(permission, clause):
            return True
    return False


class GuideSession:
    def __init__(self, city=None, departure=None, stats=None, *, saved=None, previous=None):
        self.city = city
        self.departure = departure
        self.saved = saved or {}
        self.saved_days = {stop["id"]: day["day"] for day in previous or [] for stop in day["activities"]}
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
            self.venue_names = None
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

    def _mentions_venue(self, text):
        # The whole catalogue, not the order of map searches, determines which places are named.
        if self.venue_names is None:
            guides, _ = catalog._load(self.version[0])
            self.venue_names = {label for guide in guides for label in (guide.name, *guide.aliases)}
        return any(label in text for label in self.venue_names)

    def _choice(self, venue, field, options, text, labels, *, pinned_branch=False):
        # A ticket or branch for a different venue in the same sentence is not a choice here.
        current = getattr(venue, field)
        if not options and not current:
            return venue
        name = "(?:" + "|".join(map(re.escape, labels)) + ")"
        if field == "ticket" and venue.branch:
            name += rf"(?:[（(]?{re.escape(venue.branch)}[）)]?)?"
        kind = rf"(?:票|散客|个人|{_GROUP})"
        alternatives = rf"{kind}(?:参观)?(?:还是|或)[^，]*{kind}"
        if field == "ticket" and re.search(rf"{name}，?[^，]*{alternatives}|{alternatives}[^，]*{name}", text):
            raise GuideConflict(f"请确认{venue.name}要用的票种。")
        groups = field == "ticket" and (re.search(_GROUP, text) or current and re.fullmatch(_GROUP, current))
        if current and not (groups and _VISITOR.fullmatch(current)) and _choice_excluded(text, name, field, current):
            venue = venue.model_copy(update={field: None})
        # Unselected map hits cannot invalidate a known branch when checking for a conflict.
        identified = pinned_branch or not venue.place_id or len({v.place_id for v in self.cache if v.name in labels and v.place_id}) == 1
        changing_branch = field == "branch" and current and identified
        replies = text.split("，") if field == "ticket" or changing_branch else [text.strip("， ")]
        choices = []
        needs_ticket = False
        if groups:
            visitors, needs_ticket = _visitor_tickets(name, replies, current, self._mentions_venue)
            choices = [venue.model_copy(update={"ticket": value}) for value in visitors]
            options = [value for value in options if not _VISITOR.fullmatch(value)]
        for value in options:
            if value not in text or _choice_excluded(text, name, field, value):
                continue
            qualified = venue.model_copy(update={field: value})
            choice = rf"(?:只|就|确认|想)?(?:选择?|去|要|安排|改[成用去为]|换[成到]|购买|买|订|用|预约|看)?{re.escape(value)}"
            named = rf"{name}[（(，,·\s]*(?:的|馆区是|票种是?)?{choice}"
            if field == "ticket":
                named += rf"|{name}针?对于?{choice}"
                held = rf"(?:我们?|这次|本次|已经?){{0,2}}(?:持有?|有|用|拿)(?:的是)?{choice}"
                named += rf"|(?:^|，){held}，(?:想|打算)?(?:去|到|参观)?{name}"
                named += rf"|{name}，?{held}(?=，|$|[需要能可怎])"
                named += rf"|{choice}(?:想|一起|身份)?(?:去|到|逛|预约|(?:去|预约)?参观|游览|规划|安排){name}"
            queried = any(v.name in labels and v.place_id == venue.place_id and v.visit_date in (None, venue.visit_date)
                          and (v.branch, v.ticket) == (qualified.branch, qualified.ticket) for v in self.cache)
            confirmed = (queried or changing_branch) and any(
                re.fullmatch(rf"(?:第\d天)?(?:我|请|请帮我)?{choice}", part) for part in replies)
            if confirmed or (identified and re.search(named, text)):
                choices.append(qualified)
        if field == "ticket" and (len(choices) > 1 or (needs_ticket and not choices)):
            raise GuideConflict(f"请确认{venue.name}要用的票种。")
        return choices[0] if len(choices) == 1 else venue

    def _ticket(self, venue, row, text):
        labels = _labels(venue, row)
        tickets = {v.ticket for v in self.cache if v.ticket and v.name in labels
                   and v.place_id in (None, venue.place_id) and v.visit_date in (None, venue.visit_date)
                   and v.branch in (None, venue.branch)}
        tickets.update(row.get("options", {}).get("ticket", []))
        tickets.update(_TICKET.findall(text))
        if (ticket := catalog.canonical_ticket(venue.ticket)) != venue.ticket:
            venue = venue.model_copy(update={"ticket": ticket})
        return self._choice(venue, "ticket", tickets, text, labels)

    def _match(self, visits, request, *, submitting=False):
        # One cached lookup may serve several visits, but each day has its own user choices.
        places = {(day, v): v.model_copy(update={"branch": None, "ticket": None}) for day, v in visits}
        rows = self.query(self.city, places.values())
        texts = {}
        lookup = {}
        for key, place in places.items():
            day, venue = key
            if day not in texts:
                texts[day] = _day_request(request, day, self.departure, include_global=True)
            text = texts[day]
            row = rows.get(place, {})
            labels = _labels(place, row)
            options = row.get("options", {})
            if branch := row.get("branch"):
                # A place already identified as one branch cannot be relabelled as another.
                pinned = venue.model_copy(update={"branch": branch})
                choice = self._choice(pinned, "branch", row.get("other_branches", []), text, labels, pinned_branch=True)
                if choice.branch != branch:
                    if submitting:
                        raise GuideConflict(f"{venue.name}与指定馆区不符，请核对地点。")
                    continue
            else:
                branches = set(options.get("branch", [])).union(row.get("other_branches", []))
                venue = self._choice(venue, "branch", branches, text, labels)
            lookup[key] = self._ticket(venue, row, text)
        matches = self.query(self.city, lookup.values())
        # A missing ticket cannot override a verified venue restriction or inherit a release time.
        pending = {v: v.model_copy(update={"ticket": None}) for v, row in matches.items()
                   if v.ticket and row["status"] == "not_found"}
        common = self.query(self.city, pending.values())
        for venue, base in pending.items():
            rule = common.get(base, {})
            if rule.get("status") == "matched":
                matches[venue] = {**matches[venue], **_entry_limits(rule)}
        return {key: matches[v] for key, v in lookup.items() if v in matches}

    def hints(self, places, days, request=""):
        dates = range(1, days + 1) if self.departure or self.saved or _DAY.search(request) else (1,)
        prior = {}
        for key, query in self.saved.items():
            venue = Venue.model_validate(query)
            prior[self.saved_days.get(key, 1), venue.model_copy(update={"branch": None, "ticket": None})] = venue
        visits = ((day, prior.get((day, v), v)) for place in places for day in dates if (v := _venue(place, self.departure, day)))
        rows = self._match(visits, request)
        return [{**_hint(row), **({"day": day} if not self.departure and len(dates) > 1 else {})}
                for (day, _), row in rows.items() if row["status"] == "matched" or _entry_limits(row)]

    def explicit(self, arguments, request=""):
        query = BookingGuideQuery.model_validate(arguments)
        if self.city and query.city.removesuffix("市") != self.city.removesuffix("市"):
            raise ValueError("预约查询须与本次目的地同城。")
        # The tool can repeat a map result by name and add a branch or ticket.
        venues = []
        for venue in query.venues:
            ids = {v.place_id for v, row in self.cache.items() if not venue.place_id and v.place_id and venue.name in _labels(v, row)
                   and (not venue.visit_date or v.visit_date == venue.visit_date)
                   and (not v.branch or v.branch == venue.branch)}
            venues.append(venue.model_copy(update={"place_id": ids.pop()}) if len(ids) == 1 else venue)
        # Resolve the user's choice against all ticket options, even if the tool repeated an old ticket.
        if request:
            bases = {v: v.model_copy(update={"ticket": None}) for v in venues}
            matches = self.query(query.city, bases.values())
            dates = {_visit_date(self.departure, d): d for d in range(1, 8)} if self.departure else {}
            venues = []
            for venue, base in bases.items():
                row = matches[base]
                if day := dates.get(venue.visit_date):
                    text = _day_request(request, day, self.departure, include_global=True)
                elif venue.visit_date and venue.visit_date in request:
                    text = _day_request(request, 1, venue.visit_date, include_global=True)
                else:
                    text = re.sub(r"[,。；;！!？?\n]", "，", request)
                if row["requirement"] != "暂停开放":
                    venue = self._ticket(venue, row, text)
                venues.append(venue)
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
        starts = {stop["id"]: (day["day"], stop["time"]) for day in days for stop in day["activities"]}
        visits = _visits(days, self.departure, self.saved)
        rows = self._match(((starts[key][0], venue) for key, venue in visits.items()), request, submitting=True)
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
            scoped = _day_request(request, day["day"], self.departure, include_global=True)
            free_only, no_museums = _exclusions(scoped)
            for stop in day["activities"]:
                key, name, time = stop["id"], stop["title"], stop["time"]
                row = rows.get((day["day"], visits.get(key)), {})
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
                if row and (ref := _reference(row)):
                    selected[key] = ref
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
    kept.update({k: ref for k, v in changed.items() if v in rows and (ref := _reference(rows[v]))})
    if kept or data.get("bookingGuides"):
        data["draftBookingGuides"] = kept
    else:
        data.pop("draftBookingGuides", None)
