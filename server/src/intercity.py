"""Read-only, single-leg domestic flight and coach searches via the user's tool service."""
from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from supertravel_server import rail
from supertravel_server.mcp_client import ToolError


Mode = Literal["flight", "bus"]
City = Annotated[str, Field(min_length=2, max_length=30, pattern=r"^[\p{Han}·]+$")]
CLOCK = r"(?:[01][0-9]|2[0-3]):[0-5][0-9]"
STAMP = rf"[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}} {CLOCK}"


class Query(BaseModel):
    """The complete information disclosed to a provider, once per direction."""
    model_config = ConfigDict(strict=True, extra="forbid")
    mode: Mode
    origin: City
    destination: City
    date: str = Field(max_length=10)

    @model_validator(mode="after")
    def route(self):
        if (date.fromisoformat(self.date).isoformat() != self.date or self.origin == self.destination
                or any(name.endswith(("站", "机场")) for name in (self.origin, self.destination))):
            raise ValueError("请提供不同的出发城市、目的城市和有效日期。")
        return self


class Reference(BaseModel):
    """A schedule without verified inventory can only be displayed, never selected."""
    model_config = ConfigDict(strict=True, extra="forbid")
    fromStation: rail.StationName
    toStation: rail.StationName
    depart: str = Field(pattern=rf"^({STAMP}|{CLOCK})$")
    arrive: str | None = Field(default=None, pattern=rf"^{STAMP}$")
    number: str | None = Field(default=None, pattern=r"^[A-Z0-9]{2,12}$")
    price: str | None = Field(default=None, pattern=r"^[0-9]{1,7}(\.[0-9]{1,2})?$")


class Reply(Query):
    """Validate the route and the inventory separately at both sides of the relay."""
    status: Literal["ready", "reference", "not_configured", "unavailable", "quota", "unverified",
                    "unknown_station", "sold_out", "past", "empty"]
    source: rail.SourceName | None = None
    checkedAt: str | None = Field(default=None, max_length=50)
    legs: list[rail.TrainLeg] = Field(default_factory=list, max_length=500)
    references: list[Reference] = Field(default_factory=list, max_length=500)

    @model_validator(mode="after")
    def evidence(self):
        if bool(self.legs) != (self.status == "ready") or bool(self.references) != (self.status == "reference"):
            raise ValueError("班次与可用状态不匹配。")
        if self.status in ("ready", "reference", "sold_out", "empty") and not self.source:
            raise ValueError("缺少班次来源。")
        if self.status in ("ready", "sold_out"):
            if not fresh(self.checkedAt):
                raise ValueError("未取得当前日期和时段的余票依据。")
            # Persist one format that both Python and desktop WebViews can read.
            self.checkedAt = datetime.fromisoformat(self.checkedAt).astimezone(rail.BEIJING).isoformat(timespec="milliseconds")
        for leg in self.legs:
            if (leg.depart[:10] != self.date or leg.fromStation == leg.toStation
                    or datetime.fromisoformat(leg.arrive) - datetime.fromisoformat(leg.depart) > timedelta(days=2)):
                raise ValueError("班次不符合本次查询。")
        for ref in self.references:
            if self.mode == "flight":
                if (not ref.number or ref.depart[:10] != self.date or not ref.arrive
                        or datetime.fromisoformat(ref.arrive) <= datetime.fromisoformat(ref.depart)):
                    raise ValueError("航班时刻无法核实。")
            elif ref.arrive is not None or len(ref.depart) != 5:
                raise ValueError("大巴时刻无法核实。")
        return self

    @classmethod
    def for_query(cls, query: Query, raw: dict):
        reply = cls.model_validate(raw)
        if any(getattr(reply, key) != value for key, value in query.model_dump().items()):
            raise ValueError("查询结果的交通方式、日期或方向不匹配。")
        return reply


def fresh(stamp):
    if not stamp:
        return False
    try:
        checked = datetime.fromisoformat(stamp)
        return checked.tzinfo is not None and timedelta() <= datetime.now(rail.BEIJING) - checked < timedelta(minutes=5)
    except (ValueError, OverflowError):
        return False


def _choices(reply, after, boundary, inbound):
    if reply.status not in ("ready", "reference"):
        return reply.status, [], []
    now = datetime.now(rail.BEIJING).strftime(rail.STAMP)
    rows = reply.legs or reply.references
    upcoming = [row for row in rows if f"{reply.date} {row.depart[-5:]}" > now]
    if not upcoming:
        return "past", [], []
    matches = [row for row in upcoming if row.depart[-5:] >= after]
    if not matches:
        return "filtered", [], []
    # Identical inventory rows should not displace a different service in the three shown.
    if reply.references:
        matches.sort(key=lambda item: item.depart)
    else:
        matches.sort(key=lambda item: rail.rank([item], boundary, inbound))
    shown = []
    for item in matches:
        if item not in shown:
            shown.append(item)
        if len(shown) == 3:
            break
    if reply.references:
        return "reference", [], [dict(item.model_dump(exclude_none=True), source=reply.source) for item in shown]
    options = [[dict(item.model_dump(exclude_none=True), mode=reply.mode, source=reply.source, checkedAt=reply.checkedAt)]
               for item in shown]
    return "ready", options, []


async def _direction(tools, mode, origin, destination, when, after, boundary, inbound):
    if when < datetime.now(rail.BEIJING).date():
        return "past", [], []
    if not hasattr(tools, "intercity"):
        return "not_configured", [], []
    try:
        query = Query(mode=mode, origin=origin, destination=destination, date=when.isoformat())
    except ValueError:
        return "unknown_station", [], []
    try:
        data = await asyncio.wait_for(tools.intercity(query.model_dump()), timeout=12)
        return _choices(Reply.for_query(query, data), after, boundary, inbound)
    except ToolError as exc:
        if exc.code in ("tool_quota", "tool_rate_limit"):
            return "quota", [], []
        if exc.code == "tool_configuration":
            return "not_configured", [], []
        return "unavailable", [], []
    except TimeoutError:
        return "unavailable", [], []
    except (ValueError, OverflowError, RecursionError):
        return "unverified", [], []


async def search(tools, mode, origin, destination, start, days, buffer, outbound_after="00:00", inbound_after="00:00"):
    first = date.fromisoformat(start)
    last = first + timedelta(days=len(days) - 1)
    origin = origin.strip().removesuffix("市")
    destination = destination.strip().removesuffix("市")
    initial, final = rail.boundaries(first, last, days, buffer)
    outbound, inbound = await asyncio.gather(
        _direction(tools, mode, origin, destination, first, outbound_after, initial, False),
        _direction(tools, mode, destination, origin, last, inbound_after, final, True),
    )
    return {"outbound": outbound, "inbound": inbound}
