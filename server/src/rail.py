"""Read-only, user-initiated rail searches. Never submit an order or store ticket tokens."""
from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta, timezone
import re
from typing import Annotated, Literal

import httpx
from pydantic import BaseModel, ConfigDict, Field, model_validator


ROOT = "https://kyfw.12306.cn/otn"
SOURCE = ROOT + "/leftTicket/init"
BEIJING = timezone(timedelta(hours=8))
STAMP = "%Y-%m-%d %H:%M"  # All station times are local railway time (UTC+8).
NON_BLANK = r"[^\s\ufeff]"  # The client's String.trim() also treats a BOM as whitespace.
StationName = Annotated[str, Field(min_length=1, max_length=60, pattern=NON_BLANK)]
SourceName = Annotated[str, Field(min_length=1, max_length=60, pattern=r"^[\p{Han}A-Za-z0-9][\p{Han}A-Za-z0-9 .·()（）_-]*$")]
SEATS = (
    (30, "二等座", "O"), (29, "硬座", "1"), (31, "一等座", "M"), (28, "硬卧", "3"),
    (23, "软卧", "4"), (24, "软座", "2"), (25, "特等座", "P"), (32, "商务座", "9"),
    (20, "高级软卧", "6"), (26, "无座", "W"),
)


class TrainLeg(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    number: str = Field(pattern=r"^[A-Z0-9]{1,12}$")
    fromStation: StationName
    toStation: StationName
    depart: str = Field(pattern=r"^\d{4}-\d\d-\d\d \d\d:\d\d$")
    arrive: str = Field(pattern=r"^\d{4}-\d\d-\d\d \d\d:\d\d$")
    seat: str = Field(min_length=1, max_length=12, pattern=NON_BLANK)
    remaining: str = Field(pattern=r"^(有|[1-9][0-9]{0,4})$")
    fareFen: int | None = Field(default=None, ge=1, le=100000000)

    @model_validator(mode="after")
    def chronology(self):
        if datetime.fromisoformat(self.depart) >= datetime.fromisoformat(self.arrive):
            raise ValueError("到达时间必须晚于出发时间。")
        return self


class IntercityLeg(TrainLeg):
    """A non-rail direct option with its inventory evidence, never a change of train."""
    mode: Literal["flight", "bus"]
    source: SourceName
    checkedAt: str = Field(max_length=50)

    @model_validator(mode="after")
    def inventory(self):
        if datetime.fromisoformat(self.checkedAt).tzinfo is None or self.fromStation == self.toStation:
            raise ValueError("请核对班次来源、站点和余票核验时间。")
        return self


class RailPlan(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    origin: StationName
    queriedAt: dict[Literal["outbound", "inbound"], str]
    bufferMinutes: int = Field(ge=0, le=240)
    outbound: list[TrainLeg | IntercityLeg] = Field(max_length=2)
    inbound: list[TrainLeg | IntercityLeg] = Field(max_length=2)

    @model_validator(mode="after")
    def connected(self):
        required = {direction for direction in ("outbound", "inbound") if getattr(self, direction)}
        if (not required or required != self.queriedAt.keys()
                or any(datetime.fromisoformat(value).tzinfo is None for value in self.queriedAt.values())):
            raise ValueError("缺少可核对的班次或查询时间。")
        for legs in (self.outbound, self.inbound):
            if len(legs) == 2 and (any(isinstance(leg, IntercityLeg) for leg in legs) or not _connects(*legs)):
                raise ValueError("换乘车站或时间不匹配。")
        return self


def _fits_transfer_window(first, number, depart):
    return (first.number != number and first.depart[:10] == depart.date().isoformat()
            and timedelta(minutes=30) <= depart - datetime.fromisoformat(first.arrive) <= timedelta(hours=4))


def _connects(first, second):
    return (first.toStation == second.fromStation
            and _fits_transfer_window(first, second.number, datetime.fromisoformat(second.depart)))


def limits(rail):
    margin = timedelta(minutes=rail["bufferMinutes"])
    start = rail["outbound"] and datetime.fromisoformat(rail["outbound"][-1]["arrive"]) + margin
    end = rail["inbound"] and datetime.fromisoformat(rail["inbound"][0]["depart"]) - margin
    return start.strftime(STAMP) if start else None, end.strftime(STAMP) if end else None


def dates_match(rail, start, day_count):
    return bool(start and (not rail["outbound"] or rail["outbound"][0]["depart"][:10] == start)
                and (not rail["inbound"] or date.fromisoformat(rail["inbound"][0]["depart"][:10]).toordinal()
                     == date.fromisoformat(start).toordinal() + day_count - 1))


def conflict(days, meta):
    """A choice can be saved alongside conflicting edits, but not applied over them."""
    rail = meta.get("rail")
    if not rail:
        return
    start = meta.get("departureDate")
    if not dates_match(rail, start, len(days)):
        return "出发日期或行程天数已改变，请重新查询或移除往返交通。", None
    earliest, latest = limits(rail)
    if earliest and latest and earliest >= latest:
        return "去返程之间没有可安排活动的时间，请更换班次或核对预留时间。", None
    # Apply checks the current lodging routes after refresh. Unknown legs have no duration.
    routes = (meta.get("lodging") or {}).get("routes") or {}
    for day in days:
        stops = day["activities"]
        legs = routes.get(str(day["day"]), {})
        departure = legs.get("departure", {}).get("durationMinutes")
        back = legs.get("return", {}).get("durationMinutes")
        for item in stops:
            visit = datetime.fromisoformat(f"{start} {item['time']}") + timedelta(days=day["day"] - 1)
            finish = visit + timedelta(minutes=int(re.search(r"\d+", item["duration"])[0]))
            if earliest and visit < datetime.fromisoformat(earliest):
                return f"去程抵达后还需预留时间，请把{item['title']}调整到 {earliest} 或之后。", item["id"]
            if earliest and departure and item is stops[0] and visit - timedelta(minutes=departure) < datetime.fromisoformat(earliest):
                return f"去程抵达后最早 {earliest} 可从住宿出发，前往{item['title']}还需 {departure} 分钟，请推迟活动或更换班次。", item["id"]
            if latest and finish > datetime.fromisoformat(latest):
                return f"为赶上返程，请在 {latest} 前结束{item['title']}，或更换班次。", item["id"]
            if latest and back and item is stops[-1] and finish + timedelta(minutes=back) > datetime.fromisoformat(latest):
                return f"从{item['title']}返回住宿需 {back} 分钟，为赶上返程最晚 {latest} 要抵达住处，请提前结束活动或更换班次。", item["id"]


def _stations(text):
    """Use the published station table, keeping city and exact-station queries distinct."""
    by_name, by_code = {}, {}
    for row in text.split("@")[1:]:
        fields = row.split("|")
        if len(fields) >= 8 and re.search(NON_BLANK, fields[1]) and re.fullmatch("[A-Z]{3}", fields[2]):
            by_name[fields[1]] = fields[2]
            by_code[fields[2]] = (fields[1], fields[7])
    if not by_code:
        raise ValueError("station data unavailable")
    return by_name, by_code


def _station(value, names):
    value = re.sub(r"\s+", "", value)
    return names.get(value) or names.get(re.sub(r"(?:火车站|高铁站|站|市)$", "", value))


def _matches(requested, actual, stations):
    if requested == actual:
        return True
    name, city = stations[requested]
    return bool(city and name == city and stations[actual][1] == city)


def _fare(raw, seat):
    # 12306's public fare column uses 10-character records: class, price in jiao, count.
    # Standing tickets share the class of a seated fare but use a separate count marker.
    if not re.fullmatch(r"(?:[A-Z0-9][0-9]{9})+", raw):
        return None
    values = {int(raw[i + 1:i + 6]) * 10 for i in range(0, len(raw), 10)
              if ("W" if raw[i + 6] == "3" else raw[i]) == seat}
    if len(values) == 1 and (value := values.pop()) > 0:
        return value


@dataclass(frozen=True)
class _TrainQuery:
    when: date
    origin: str
    destination: str
    stations: dict[str, tuple[str, str]]
    now: datetime
    after: str = "00:00"


@dataclass(frozen=True)
class _Arrival:
    """A timetable entry without a selectable seat."""
    number: str
    toStation: str | None
    depart: str
    arrive: str


def _read_train(row, query, arrivals=()):
    fields = row.split("|")
    stations = query.stations
    origin = stations.get(fields[6]) if len(fields) > 6 else None
    destination = stations.get(fields[7]) if len(fields) > 7 else None
    if destination and not _matches(query.destination, fields[7], stations):
        return "empty", None
    if origin and not _matches(query.origin, fields[6], stations):
        return ("no_connection" if arrivals else "empty"), None
    depart = None
    if len(fields) >= 9 and re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", fields[8]):
        depart = datetime.fromisoformat(f"{query.when} {fields[8]}")
        if depart <= query.now:
            return "past", None
        if fields[8] < query.after:
            return "filtered", None
    # A missing time cannot make two different transfer stations connect.
    reachable = {status for status, first in arrivals if (not origin or first.toStation in (None, origin[0]))
                 and (depart is None or _fits_transfer_window(first, fields[3], depart))}
    if arrivals and not reachable:
        return "no_connection", None
    if depart is None or len(fields) < 11:
        return "unverified", None
    duration = re.fullmatch(r"([0-9]{1,3}):([0-5][0-9])", fields[10])
    if not duration:
        return "unverified", None
    arrive = depart + timedelta(hours=int(duration[1]), minutes=int(duration[2]))
    if arrive <= depart or arrive.strftime("%H:%M") != fields[9]:
        return "unverified", None
    arrival = _Arrival(fields[3], destination[0] if destination else None,
                       depart.strftime(STAMP), arrive.strftime(STAMP))
    if not origin or not destination or reachable == {"unknown_station"}:
        return "unknown_station", arrival
    if reachable == {"sold_out"}:
        return "sold_out", None
    if len(fields) < 33 or fields[11] != "Y":
        return "unverified", arrival
    for column, name, code in SEATS:
        count = fields[column]
        if count == "有" or re.fullmatch("[1-9][0-9]{0,4}", count):
            if reachable and "ready" not in reachable:
                return "unverified", None
            leg = TrainLeg(number=fields[3], fromStation=origin[0], toStation=destination[0],
                           depart=arrival.depart, arrive=arrival.arrive, seat=name, remaining=count,
                           fareFen=_fare(fields[39], code) if len(fields) > 39 else None)
            return "ready", leg
    counts = {fields[column] for column, _, _ in SEATS} - {"", "--"}
    return ("sold_out" if counts and counts <= {"无", "0", "候补"} else "unverified"), arrival


async def _trains(client, path, query, arrivals=()):
    params = {"leftTicketDTO.train_date": query.when.isoformat(), "leftTicketDTO.from_station": query.origin,
              "leftTicketDTO.to_station": query.destination, "purpose_codes": "ADULT"}
    response = await client.get(f"{ROOT}/{path}", params=params, headers={"Referer": SOURCE, "Accept": "application/json"})
    payload = response.raise_for_status().json()
    data = payload.get("data") if isinstance(payload, dict) and payload.get("status") is True else None
    if not isinstance(data, dict) or not isinstance(data.get("result"), list):
        return "unverified", [], []
    statuses, trains, timetable = set(), {}, []
    for row in data["result"]:
        try:
            status, leg = _read_train(row, query, arrivals)
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
            status, leg = "unverified", None
        # An unmapped timetable code leaves availability uncertain, even with valid user input.
        statuses.add("unverified" if status == "unknown_station" else status)
        if leg and not arrivals:
            timetable.append((status, leg))
        if status == "ready":
            trains[(leg.number, leg.fromStation, leg.toStation, leg.depart)] = leg
    for status in ("ready", "unverified", "sold_out", "no_connection", "filtered", "past"):
        if status in statuses:
            return status, list(trains.values()), timetable
    return "empty", [], []


def boundaries(first_date, last_date, days, buffer):
    first = next(iter(days[0]["activities"]), None)
    last = next(reversed(days[-1]["activities"]), None)
    initial = datetime.fromisoformat(f"{first_date} {first['time'] if first else '12:00'}") - timedelta(minutes=buffer)
    final = datetime.fromisoformat(f"{last_date} {last['time'] if last else '12:00'}")
    final += timedelta(minutes=buffer + (int(re.search(r"\d+", last["duration"])[0]) if last else 0))
    return initial, final


def rank(legs, boundary, inbound):
    # Prefer a later departure to the destination and an earlier arrival home.
    point = legs[0].depart if inbound else legs[-1].arrive
    difference = (datetime.fromisoformat(point) - boundary).total_seconds()
    duration = datetime.fromisoformat(legs[-1].arrive) - datetime.fromisoformat(legs[0].depart)
    conflict = difference < 0 if inbound else difference > 0
    return (conflict, abs(difference) + (0 if conflict else duration.total_seconds()), duration)


async def _direction(client, path, query, via, sale_dates, boundary, inbound):
    if query.when < query.now.date():
        return "past", []
    if query.when.isoformat() not in sale_dates:
        return "outside_window", []
    try:
        status, first, timetable = await _trains(client, path, replace(query, destination=via) if via else query)
        if not first and not (via and timetable):
            return status, []
        if via:
            status, second, _ = await _trains(client, path, replace(query, origin=via, after="00:00"), timetable)
            if not second:
                return status, []
            paths = ([a, b] for a in first for b in second if _connects(a, b))
        else:
            paths = ([a] for a in first)
        ranked = sorted(paths, key=lambda legs: rank(legs, boundary, inbound))
        return ("ready" if ranked else "no_connection"), [
            [leg.model_dump(exclude_none=True) for leg in legs] for legs in ranked[:3]]
    except (httpx.HTTPError, ValueError):
        return "unavailable", []


def _client():
    return httpx.AsyncClient(timeout=5, follow_redirects=False,
                             headers={"User-Agent": "SuperTravel (+https://github.com/IT-coder-Yy/Super-Travel)"})


async def search(origin, destination, start, days, via, buffer, outbound_after="00:00", inbound_after="00:00"):
    """No model, credentials or activity details leave the device. Both directions use one timetable."""
    now = datetime.now(BEIJING).replace(tzinfo=None)
    first_date = date.fromisoformat(start)
    last_date = first_date + timedelta(days=len(days) - 1)
    if last_date < now.date():
        return {direction: ("past", []) for direction in ("outbound", "inbound")}
    async with _client() as client:
        page = (await client.get(SOURCE)).raise_for_status().text
        endpoint = re.search(r"""CLeftTicketUrl\s*=\s*['"](leftTicket/query[A-Z]?)['"]""", page)
        dates = re.search(r"fullDateArr\s*=\s*\[([^]]+)]", page)
        if not endpoint or not dates:
            raise ValueError("rail timetable unavailable")
        sale_dates = set(re.findall(r"\d{4}-\d\d-\d\d", dates[1]))
        if not sale_dates:
            raise ValueError("rail dates unavailable")
        if start not in sale_dates and last_date.isoformat() not in sale_dates:
            return {"outbound": ("past" if first_date < now.date() else "outside_window", []),
                    "inbound": ("outside_window", [])}
        names, stations = _stations((await client.get(f"{ROOT}/resources/js/framework/station_name.js")).raise_for_status().text)
        a, b = _station(origin, names), _station(destination, names)
        stop = _station(via, names) if via else None
        if not a or not b or via and not stop or a == b or stop in (a, b):
            return {direction: ("unknown_station", []) for direction in ("outbound", "inbound")}
        for label, code in ((origin, a), (destination, b), (via, stop)):
            if code and label.endswith("站"):
                # "南京" allows multiple city terminals; "南京站" asks for the named station.
                stations[code] = (stations[code][0], "")
        initial, final = boundaries(first_date, last_date, days, buffer)
        result = {}
        for direction, when, source, target, boundary, after in (
                ("outbound", first_date, a, b, initial, outbound_after), ("inbound", last_date, b, a, final, inbound_after)):
            query = _TrainQuery(when, source, target, stations, now, after)
            result[direction] = await _direction(client, endpoint[1], query, stop, sale_dates, boundary, direction == "inbound")
        return result
