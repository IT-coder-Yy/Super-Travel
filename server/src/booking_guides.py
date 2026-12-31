"""Read-only, per-venue booking guidance. No model, remote discovery or booking writes."""
from collections import Counter
from datetime import date, timedelta, timezone
from pathlib import Path
import re
import tomllib
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import Field, field_validator

from supertravel_server.bookings import BEIJING_OFFSET, ClockTime, booking_now
from supertravel_server.trips import StrictModel


CATALOG = Path(__file__).with_name("booking_guides.toml")
Name = Annotated[str, Field(min_length=1, max_length=200, pattern=r"^[\w ·•（）()【】、-]+$")]
PlaceID = Annotated[str, Field(pattern=r"^(baidu|amap):[A-Za-z0-9_-]{1,180}$")]
Text = Annotated[str, Field(min_length=1, max_length=500)]


class Venue(StrictModel, frozen=True):
    name: Name
    place_id: PlaceID | None = None
    branch: Name | None = None
    ticket: Name | None = None
    visit_date: str | None = None

    @field_validator("ticket")
    @classmethod
    def normalize_ticket(cls, value):
        return canonical_ticket(value)

    @field_validator("visit_date")
    @classmethod
    def calendar_day(cls, value):
        if value is not None and date.fromisoformat(value).isoformat() != value:
            raise ValueError("到访日应为 YYYY-MM-DD 格式的公历日期。")
        return value


class BookingGuideQuery(StrictModel):
    city: Name
    venues: list[Venue] = Field(min_length=1, max_length=56)  # 7 days × 8 activities


class AdmissionPeriod(StrictModel):
    start: date
    end: date
    admit_from: ClockTime
    admit_until: ClockTime


class SeasonalCutoff(StrictModel):
    start_month: int = Field(ge=1, le=12)
    end_month: int = Field(ge=1, le=12)
    admit_until: ClockTime


class Rule(StrictModel):
    requirement: Literal["必须预约", "部分需要", "无需预约", "暂停开放", "待核实"]
    scope: Text
    channel: Text | None = None
    release: Text | None = None
    release_days: int | None = Field(default=None, ge=0)
    release_time: ClockTime | None = None
    admission: Text | None = None
    admit_from: ClockTime | None = None
    admit_until: ClockTime | None = None
    weekday_cutoffs: dict[Literal["1", "2", "3", "4", "5", "6", "7"], ClockTime] = Field(default_factory=dict, exclude=True)
    seasonal_cutoff: SeasonalCutoff | None = Field(default=None, exclude=True)
    admission_periods: list[AdmissionPeriod] = Field(default_factory=list, exclude=True)
    special: Text | None = None
    refund: Text | None = None
    source_title: Text
    source_url: Text
    checked_on: date
    review_by: date
    valid_from: date | None = None
    valid_through: date | None = None

    def valid_record(self, hosts, today):
        season = self.seasonal_cutoff
        if season and (season.start_month > season.end_month or self.admit_from and self.admit_from >= season.admit_until):
            return False
        if self.admit_from and any(self.admit_from >= end for end in self.weekday_cutoffs.values()):
            return False
        previous_end = None
        for period in self.admission_periods:
            if (period.start > period.end or period.admit_from >= period.admit_until
                    or previous_end and period.start <= previous_end):
                return False
            previous_end = period.end
        url = urlsplit(self.source_url)
        return (url.scheme == "https" and url.netloc in hosts
                and re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,}", url.netloc)
                and not re.search(r"[\s\\\x00-\x1f\x7f]", self.source_url)
                and self.checked_on <= min(self.review_by, today)
                and (self.release_days is None) == (self.release_time is None)
                and (not self.admit_from or not self.admit_until or self.admit_from < self.admit_until)
                and (self.valid_from or date.min) <= (self.valid_through or date.max))

    def for_visit(self, visit):
        rule = self.model_dump(mode="json", exclude_none=True)
        if not visit:
            if self.seasonal_cutoff or self.weekday_cutoffs or self.admission_periods:
                rule.pop("admit_until", None)
            return rule
        season = self.seasonal_cutoff
        if season and season.start_month <= visit.month <= season.end_month:
            rule["admit_until"] = season.admit_until
        if end := self.weekday_cutoffs.get(str(visit.isoweekday())):
            rule["admit_until"] = end
        for period in self.admission_periods:
            if period.start <= visit <= period.end:
                rule.update(admit_from=period.admit_from, admit_until=period.admit_until)
        return rule


class Guide(StrictModel):
    id: Annotated[str, Field(pattern=r"^[a-z0-9-]{1,64}$")]
    version: int = Field(ge=1)
    city: Name
    name: Name
    aliases: list[Name] = []
    place_ids: list[PlaceID] = []
    branch: Name | None = None
    other_branches: list[Name] = []  # Mentioned in the notice but outside this guide's scope.
    ticket: Name | None = None
    default_ticket: Name | None = None  # Exact label for a guide that also accepts no ticket.
    rule: Rule | None = None  # A named venue awaiting review cannot assert a policy.


def _today():
    return booking_now().astimezone(timezone(timedelta(minutes=BEIJING_OFFSET))).date()


def _load(today):
    try:
        data = tomllib.loads(CATALOG.read_text(encoding="utf-8"))
    except (OSError, ValueError, RecursionError):
        return [], 0
    rows, hosts = data.get("guide"), data.get("source_hosts")
    if not isinstance(rows, list) or not isinstance(hosts, list):
        return [], 0
    # Quarantine every occurrence of a duplicate ID, independent of file order.
    ids = Counter(row["id"].strip() for row in rows if isinstance(row, dict) and isinstance(row.get("id"), str))
    guides = []
    for row in rows:
        try:
            guide = Guide.model_validate(row)
            if ids[guide.id] == 1 and (guide.rule is None or guide.rule.valid_record(hosts, today)):
                guides.append(guide)
        except ValueError:
            continue
    return guides, len(rows) - len(guides)


def _status(rule, today, visit):
    if rule is None:
        return "pending"
    if today > rule.review_by or (rule.valid_through and today > rule.valid_through):
        return "expired"
    if rule.valid_from and today < rule.valid_from:
        return "not_yet_valid"
    if visit and not (rule.valid_from or date.min) <= visit <= (rule.valid_through or date.max):
        return "out_of_range"
    return "matched"


def canonical_ticket(value):
    return "免费团队" if value == "免费团队票" else value


def _lookup(guides, city, venue, today):
    if not guides:
        return {"status": "unavailable"}
    # A known provider ID must agree with the city, name and any explicit branch.
    identified = [g for g in guides if venue.place_id in g.place_ids]
    possible = [g for g in identified or guides if g.city == city
                and (identified or not venue.place_id or not g.place_ids)
                and (not venue.branch or g.branch == venue.branch)]
    name = venue.name.replace("（", "(").replace("）", ")")
    qualified = [g for g in possible if g.branch and (
        name == f"{g.name}({g.branch})" or (name in g.aliases and g.branch in name)
    )]
    candidates = [g for g in possible if venue.name in (g.name, *g.aliases) or g in qualified]
    if not candidates:
        return {"status": "not_found"}
    if len({g.name for g in candidates}) > 1:
        return {"status": "ambiguous", "missing": ["name"]}
    # Use only aliases shared by every remaining candidate, even when a ticket is unknown.
    aliases = [label for label in candidates[0].aliases if all(label in g.aliases for g in candidates)]
    identity = {"name": candidates[0].name, "aliases": aliases}
    alternatives = []
    if venue.ticket:
        tickets = [g for g in candidates if (g.ticket or g.default_ticket) == venue.ticket]
        if not tickets:
            return {"status": "not_found", **identity}
        candidates = tickets
    elif defaults := {g.branch for g in candidates if not g.ticket and g.default_ticket}:
        # An explicit default still applies when the same branch has a separate group ticket.
        alternatives = [g for g in candidates if g.ticket and g.branch in defaults]
        candidates = [g for g in candidates if not g.ticket or g.branch not in defaults]
    missing = []
    branches = {g.branch for g in candidates}
    if not venue.branch and (len(branches) > 1 or not (identified or qualified) and branches != {None}):
        missing.append("branch")
    if not venue.ticket and any(g.ticket for g in candidates):
        missing.append("ticket")
    if missing:
        options = {key: sorted({getattr(g, key) for g in candidates} - {None}) for key in missing}
        if "branch" in options:
            # Recognise a change of branch without suggesting an unavailable destination.
            identity["other_branches"] = sorted({b for g in candidates for b in g.other_branches})
        return {"status": "ambiguous", **identity, "missing": missing, "options": options}

    visit = date.fromisoformat(venue.visit_date) if venue.visit_date else None
    states = [(_status(g.rule, today, visit), g) for g in candidates]
    active = [g for status, g in states if status == "matched"]
    if not visit and any(g.rule.valid_through for g in active):
        return {"status": "ambiguous", "missing": ["visit_date"]}
    if len(active) > 1:
        return {"status": "conflict"}
    status, guide = ("matched", active[0]) if active else states[0]
    identity = guide.model_dump(include={"id", "version", "name", "aliases", "branch", "ticket"}, exclude_none=True)
    # Expose names only. A benefit never applies without an explicit ticket selection.
    tickets = {g.ticket for g in alternatives if g.branch == guide.branch and _status(g.rule, today, visit) == "matched"}
    if tickets:
        identity["options"] = {"ticket": sorted(tickets)}
    if guide.branch and not venue.branch:
        siblings = {g.branch for g in possible if g.name == guide.name and g.branch != guide.branch and g.branch}
        identity["other_branches"] = sorted(siblings.union(guide.other_branches))
    rule = guide.rule.for_visit(visit) if active else {}
    return {"status": status, **identity, **rule}


def query_booking_guides(query: BookingGuideQuery):
    """Look up each distinct visit once, preserving first occurrence order."""
    today = _today()
    guides, skipped = _load(today)
    results = []
    for venue in dict.fromkeys(query.venues):
        result = _lookup(guides, query.city.removesuffix("市"), venue, today)
        results.append({"query": venue.model_dump(exclude_none=True), "requirement": "待核实", **result})
    return {"catalog": "unavailable" if not guides else "partial" if skipped else "ok",
            "skipped": skipped, "results": results}


BOOKING_GUIDES_TOOL = {
    "name": "query_booking_guides",
    "description": "按城市与具体场馆查询本地预约资料。仅 matched 有依据，待核实不能视为免约。不能查余票或办理预约。",
    "inputSchema": BookingGuideQuery.model_json_schema(),
}
