"""Apply verified trips through the existing revisioned JSON store."""
import asyncio
from collections import Counter
from copy import deepcopy
from datetime import date, datetime
from secrets import token_urlsafe
from time import monotonic
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Request
import httpx
from pydantic import BaseModel, ConfigDict, Field

from supertravel_server import intercity, rail
from supertravel_server.bookings import (ScheduledVisit, apply_booking_changes, booking_now, booking_reminders,
                                        draft_booking_differences, guard_booking_write, home_booking_reminders, mark_booking, merged_bookings)
from supertravel_server.candidates import (Candidate, active_candidates, as_candidate, has_draft, insertion_options,
                                minutes, validate_candidate_snapshot)
from supertravel_server.day_routes import compare_day, confirm_day
from supertravel_server.guide_planning import update_draft_guides
from supertravel_server.mcp_client import ToolError
from supertravel_server.preparations import detach_replaced_preparations, guard_preparations
from supertravel_server.trips import (ActivityCost, IncomingRoute, IncomingTransportOverride, Lodging, Place, TransportMode,
                                      TripMeta, TripResearch, TripResult, TripTimingError, lodging_legs, lodging_stops,
                                      lodging_time, retain_lodging_routes, validate_result)
from supertravel_server.trip_routes import (MAX_ROUTE_CHECKS, ROUTE_BUDGET_SECONDS, RouteSelectionExpired, check_selected_routes_fresh, leg_transport_mode, query_route, query_transit_options, route_contexts,
                                           route_fresh, route_matches, unknown_route)


class TripRevision(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    expected_revision: int = Field(ge=1)


class TripTransport(TripRevision):
    mode: TransportMode


class SearchTrains(TripRevision):
    mode: Literal["train", "flight", "bus"] = "train"
    origin: str = Field(min_length=1, max_length=60)
    via: str = Field(default="", max_length=60)
    departure_date: str | None = Field(default=None, max_length=10)
    buffer_minutes: int = Field(default=60, ge=0, le=240)
    outbound_after: str = Field(default="00:00", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    inbound_after: str = Field(default="00:00", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")


class SelectTrains(TripRevision):
    outbound_id: str | None = Field(default=None, min_length=1, max_length=100)
    inbound_id: str | None = Field(default=None, min_length=1, max_length=100)
    remove: bool = False


class BookingPreview(TripRevision):
    visits: dict[str, ScheduledVisit] = Field(max_length=56)
    candidates: list[str]


class ResolvePlace(TripRevision):
    activity_id: str = Field(min_length=1, max_length=200)
    query: str = Field(min_length=1, max_length=100)


class SearchPlaces(TripRevision):
    query: str = Field(min_length=2, max_length=100)
    category: Literal["景点", "餐饮", "购物", "住宿"] | None = None
    restore_booking_id: str | None = Field(default=None, min_length=36, max_length=36)


class SelectLodging(TripRevision):
    selection_id: str | None = Field(default=None, min_length=1, max_length=100)
    nightly_cost_fen: int | None = Field(default=None, ge=0, le=100000000)
    remove: bool = False


class SelectPlace(TripRevision):
    selection_id: str = Field(min_length=1, max_length=100)
    day: int = Field(ge=1, le=7)
    activity_id: str | None = Field(default=None, min_length=1, max_length=200)
    inherit_preparations: bool = False
    restore_booking_id: str | None = Field(default=None, min_length=36, max_length=36)
    time: str = Field(pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    duration_minutes: int = Field(ge=15, le=720)
    description: str | None = Field(default=None, max_length=500)


class TripActivityChange(TripRevision):
    activity_id: str = Field(min_length=1, max_length=200)


class LegTransport(TripActivityChange):
    mode: TransportMode | None


class CandidateChange(TripRevision):
    candidate_id: str = Field(min_length=1, max_length=200)


class CandidateFromPlace(TripRevision):
    selection_id: str = Field(min_length=1, max_length=100)
    duration_minutes: int = Field(ge=15, le=720)
    description: str | None = Field(default=None, max_length=500)


class RouteSelection(TripRevision):
    option_id: str = Field(min_length=1, max_length=100)


class DayRouteComparison(TripRevision):
    day: int = Field(ge=1, le=7)
    activity_ids: list[str] = Field(max_length=8)


class CandidateSlots(CandidateChange):
    day: int = Field(ge=1, le=7)
    duration_minutes: int = Field(ge=15, le=720)


class CandidateInsert(TripRevision):
    option_id: str = Field(min_length=1, max_length=100)
    time: str = Field(pattern=r"^([01]\d|2[0-3]):[0-5]\d$")


class MoveActivity(TripActivityChange):
    target_day: int = Field(ge=1, le=7)
    target_index: int = Field(ge=0, le=7)
    time: str = Field(pattern=r"^([01]\d|2[0-3]):[0-5]\d$")


def _day_activities(days):
    return [[activity for activity in day["activities"] if isinstance(activity, dict)]
            for day in days if isinstance(day, dict) and isinstance(day.get("activities"), list)] if isinstance(days, list) else []


def _activities(days, pool=None):
    visits = [activity for activities in _day_activities(days) for activity in activities]
    if isinstance(pool, list):
        visits.extend(item for item in pool if isinstance(item, dict))
    return visits


def _active_days(data):
    return data["draft"] if data.get("draft") is not None else data.get("days", [])


def _inherit_fixed_starts(before, after, error_type):
    """An older client's omitted flag keeps the value for this visit in this snapshot."""
    flags = {item["id"]: item["fixedStart"] for item in before
             if isinstance(item.get("id"), str) and type(item.get("fixedStart")) is bool}
    for item in after:
        if "fixedStart" in item:
            if type(item["fixedStart"]) is not bool:
                raise error_type(422, "fixed_start_invalid", "预约固定标记必须为布尔值。")
        elif isinstance(item.get("id"), str) and item["id"] in flags:
            item["fixedStart"] = flags[item["id"]]


def _preserve_leg_overrides(previous_days, proposed_days, error_type):
    if not proposed_days:
        return
    old = {item["id"]: item["incomingTransportOverride"] for item in _activities(previous_days)
           if item.get("incomingTransportOverride") is not None}
    before, after = route_contexts(previous_days), route_contexts(proposed_days)
    for item in _activities(proposed_days):
        identifier = item.get("id")
        expected = old.get(identifier) if identifier in after and before.get(identifier) == after[identifier] else None
        if "incomingTransportOverride" not in item:
            # Older clients omit this server-owned field on otherwise unchanged legs.
            if expected is not None:
                item["incomingTransportOverride"] = deepcopy(expected)
            continue
        value = item["incomingTransportOverride"]
        if value is not None:
            try:
                IncomingTransportOverride.model_validate(value)
            except ValueError:
                raise error_type(422, "route_mode_protected", "单段方式或绑定的日程无效。") from None
        if value != expected:
            raise error_type(422, "route_mode_protected", "请通过单段方式操作修改当前接驳。")


def _inherit_trip_fields(before, after, error_type):
    if not isinstance(before, dict) or not isinstance(after, dict):
        return
    for field in ("departureDate", "lodging", "rail"):
        if field in before:
            after.setdefault(field, before[field])
    if after.get("rail") != before.get("rail"):
        raise error_type(422, "rail_protected", "请从往返交通的最新查询结果中选择。")
    if after.get("lodging") != before.get("lodging"):
        raise error_type(422, "lodging_protected", "请通过住宿选择修改住宿地点或房费。")
    if after.get("lodging") is not None:
        try:
            Lodging.model_validate(after["lodging"])
        except ValueError:
            raise error_type(422, "lodging_invalid", "住宿地点、房费或接驳记录格式不正确。") from None


def _route_meta(meta):
    return {**meta, "departureDate": None, "rail": None}


def guard_trip_write(previous, proposed, error_type):
    guard_preparations(previous, proposed, error_type)
    for key in ("bookingGuides", "draftBookingGuides"):
        if key in proposed and proposed[key] != previous.get(key):
            raise error_type(422, "guide_protected", "攻略依据只能来自本地查询。")
    if "bookingGuides" in previous:
        proposed["bookingGuides"] = previous["bookingGuides"]
    messages = proposed.get("messages")
    for message in messages if isinstance(messages, list) else []:
        if isinstance(message, dict) and "bookingGuides" in message and message not in (previous.get("messages") or []):
            raise error_type(422, "guide_protected", "对话中的攻略来源不能自行填写。")
    for old, new in ((previous, proposed), (previous.get("previousTrip"), proposed.get("previousTrip"))):
        if isinstance(old, dict) and isinstance(new, dict):
            _inherit_trip_fields(old.get("trip"), new.get("trip"), error_type)
            _inherit_fixed_starts(_activities(old.get("days"), old.get("candidates")),
                                  _activities(new.get("days"), new.get("candidates")), error_type)
    _inherit_fixed_starts(_activities(_active_days(previous), active_candidates(previous)),
                          _activities(proposed.get("draft"), proposed.get("draftCandidates")), error_type)
    if proposed.get("candidates", []) != previous.get("candidates", []):
        raise error_type(422, "trip_protected", "候选池正式版需要通过应用草稿或恢复操作保存。")
    try:
        validate_candidate_snapshot(proposed.get("days"), proposed.get("candidates", []))
        if has_draft(proposed):
            validate_candidate_snapshot(_active_days(proposed), active_candidates(proposed))
    except (ValueError, TypeError, AttributeError):
        raise error_type(422, "candidate_invalid", "候选字段不完整、包含排期字段或与日程活动 ID 重复。") from None
    active_days = _active_days(previous)
    if previous.get("draft") is not None and proposed.get("draft") is None:
        if (previous.get("draftTrip") or {}).get("rail") != (previous.get("trip") or {}).get("rail"):
            raise error_type(422, "rail_protected", "请通过放弃修改撤销班次选择。")
        if any(item.get("incomingTransportOverride") for days in (active_days, previous.get("days")) for item in _activities(days)):
            raise error_type(422, "route_mode_protected", "请通过放弃草稿操作撤销单段方式修改。")
    _preserve_leg_overrides(previous.get("days"), proposed.get("days"), error_type)
    _preserve_leg_overrides(active_days, proposed.get("draft"), error_type)
    old_snapshot, new_snapshot = previous.get("previousTrip"), proposed.get("previousTrip")
    if isinstance(old_snapshot, dict) and isinstance(new_snapshot, dict):
        _preserve_leg_overrides(old_snapshot.get("days"), new_snapshot.get("days"), error_type)
    scheduled_ids = {item.get("id") for item in _activities(active_days)}
    prior_pool = active_candidates(previous)
    for activity in _activities(proposed.get("draft")):
        if activity.get("id") not in scheduled_ids and any(activity.get("id") == candidate["id"] or activity.get("place") == candidate["place"]
                                                           for candidate in prior_pool):
            raise error_type(422, "candidate_insert_required", "请先检查候选空档，再通过候选插入操作排入日程。")
    prior_candidates = [item for pool in (previous.get("candidates", []), previous.get("draftCandidates") or [],
                                         (previous.get("previousTrip") or {}).get("candidates", [])) for item in pool]
    for candidate in active_candidates(proposed):
        if not any(candidate["id"] == old["id"] and candidate["destination"] == old["destination"] and candidate["place"] == old["place"] for old in prior_candidates):
            raise error_type(422, "candidate_unverified", "请通过真实地点搜索或移入候选创建候选，不能修改候选目的地。")
    # Normal autosaves may edit a draft, but cannot introduce unverified coordinates or replace a formal trip.
    for key in ("trip", "previousTrip"):
        if proposed.get(key) != previous.get(key):
            raise error_type(422, "trip_protected", "正式行程需要通过生成、应用草稿或恢复操作保存。")
    if previous.get("trip") and proposed.get("days") != previous.get("days"):
        raise error_type(422, "trip_protected", "请在草稿中修改，再应用到正式行程。")
    base_meta = previous.get("draftTrip") or previous.get("trip")
    draft_meta = proposed.get("draftTrip")
    if (draft_meta is None and has_draft(proposed) and isinstance(base_meta, dict)
            and any(field in base_meta or field in (previous.get("trip") or {}) for field in ("departureDate", "lodging", "rail"))):
        proposed["draftTrip"] = draft_meta = deepcopy(base_meta)
    _inherit_trip_fields(base_meta, draft_meta, error_type)
    if draft_meta is not None and draft_meta not in (previous.get("draftTrip"), previous.get("trip")):
        if (not has_draft(proposed) or not isinstance(base_meta, dict) or not isinstance(draft_meta, dict)
                or _route_meta(base_meta) != _route_meta(draft_meta)):
            raise error_type(422, "trip_protected", "草稿目的地需要由规划 Agent 确认。")
        try:
            TripMeta.model_validate(draft_meta)
        except ValueError:
            raise error_type(422, "trip_date_invalid", "请填写 YYYY-MM-DD 格式的有效出发日期。") from None
    known = [place for days in (previous.get("days"), previous.get("draft"), (previous.get("previousTrip") or {}).get("days"))
             for activity in _activities(days) if isinstance(place := activity.get("place"), dict) and "id" in place]
    known.extend(item["place"] for item in prior_candidates)
    known_routes = [activity["incomingRoute"] for days in (previous.get("days"), previous.get("draft"), (previous.get("previousTrip") or {}).get("days"))
                    for activity in _activities(days) if activity.get("incomingRoute")]
    for activity in _activities(proposed.get("days")) + _activities(proposed.get("draft")) + active_candidates(proposed):
        place = activity.get("place")
        if place is not None and (not isinstance(place, dict) or not isinstance(place.get("id"), str) or place not in known or activity.get("title") != place.get("name")):
            raise error_type(422, "place_unverified", "地点已变化，请先查询并确认新的地图位置。")
        try:
            if activity.get("cost") is not None:
                ActivityCost.model_validate(activity["cost"])
            route = activity.get("incomingRoute")
            if route is not None:
                IncomingRoute.model_validate(route)
                if route.get("status") == "verified" and route not in known_routes:
                    raise ValueError
        except (ValueError, TypeError):
            raise error_type(422, "trip_evidence", "费用需要为用户填写的人民币金额；交通数据只能来自路线查询。") from None
    for before, after in ((previous.get("days"), proposed.get("days")), (active_days, proposed.get("draft"))):
        old_contexts, new_contexts = route_contexts(before), route_contexts(after)
        old_routes = {item.get("id"): item["incomingRoute"] for item in _activities(before) if item.get("incomingRoute")}
        for activity in _activities(after):
            identifier = activity.get("id")
            context = new_contexts.get(identifier)
            same_leg = context is not None and context == old_contexts.get(identifier)
            old_route = old_routes.get(identifier, {})
            route = activity.get("incomingRoute") or {}
            if same_leg and old_route.get("selection") == "user" and route != old_route:
                raise error_type(422, "route_selection_protected", "当前接驳的用户选用方案需通过比较并选择来更换，修改时间或备注时请保留原方案。")
            if route and not same_leg:
                raise error_type(422, "route_unverified", "日期、相邻活动或地点已变化，请重新查询当前接驳。")
            if route.get("status") == "verified":
                origin, target = context[-2:]
                if route != old_route or not route_matches(route, origin or {}, target or {}):
                    raise error_type(422, "route_unverified", "当前接驳与已核验的路线不符，请重新查询。")
            if activity.get("incomingTransportOverride") and route and route["mode"] != leg_transport_mode(activity, None):
                raise error_type(422, "route_unverified", "路线与本段指定的交通方式不符。")
    guard_booking_write(previous, proposed, error_type)
    detach_replaced_preparations(previous, proposed)
    update_draft_guides(previous, proposed)


def clear_changed_routes(days, previous_days=None):
    before = route_contexts(previous_days) if previous_days is not None else None
    after = route_contexts(days)
    for activities in _day_activities(days):
        for index, activity in enumerate(activities):
            origin = activities[index - 1].get("place") if index else None
            destination = activity.get("place")
            identifier = activity.get("id")
            if not origin or not destination or (before is not None and before.get(identifier) != after.get(identifier)):
                activity.pop("incomingTransportOverride", None)
                activity.pop("incomingRoute", None)
            elif activity.get("incomingRoute") is not None and not route_matches(activity["incomingRoute"], origin, destination):
                activity.pop("incomingRoute", None)


async def refresh_routes(tools, days, destination, transport_mode="walking", lodging=None):
    clear_changed_routes(days)
    check_selected_routes_fresh(days, transport_mode)
    exhausted = False
    attempts = 0
    deadline = asyncio.get_running_loop().time() + ROUTE_BUDGET_SECONDS

    async def resolve(route, origin, target, mode):
        nonlocal attempts, exhausted
        if (route and route.get("status") == "verified" and route_matches(route, origin, target, mode)
                and (route.get("selection") == "user" or route_fresh(route))):
            return route
        if exhausted or asyncio.get_running_loop().time() >= deadline:
            return unknown_route(origin, target, mode, "本次路线核查超时，剩余交通耗时未知。")
        if attempts >= MAX_ROUTE_CHECKS:
            return unknown_route(origin, target, mode, "已达到本次 12 次路线核查上限，此段未核验，交通耗时未知。")
        attempts += 1
        try:
            async with asyncio.timeout_at(deadline):
                return await query_route(tools, origin, target, mode, destination)
        except TimeoutError:
            exhausted = True
            return unknown_route(origin, target, mode, "本次路线核查超时，交通耗时未知。")

    for day in days:
        for previous, activity in zip(day["activities"], day["activities"][1:]):
            activity["incomingRoute"] = await resolve(activity.get("incomingRoute"), previous["place"], activity["place"],
                                                      leg_transport_mode(activity, transport_mode))
    if lodging:
        routes = {}
        for day, key, stop, origin, target in lodging_legs(days, lodging["place"]):
            old = (lodging.get("routes") or {}).get(day, {}).get(key)
            route = await resolve(old, origin, target, transport_mode)
            routes.setdefault(day, {})[key] = route
            if route["status"] != "verified":
                continue
            time = lodging_time(stop, key, route["durationMinutes"])
            if not 0 <= time <= 1440:
                action = "从住宿出发" if key == "departure" else "返回住宿"
                missing = max(-time, time - 1440)
                raise TripTimingError(f"第 {day} 天{action}至少需要 {route['durationMinutes']} 分钟，还差 {missing} 分钟，"
                                      f"会跨日，请调整{stop['title']}的时段。", stop["id"])
        lodging["routes"] = routes
    # An earlier choice may have expired while another leg was being queried.
    check_selected_routes_fresh(days, transport_mode)


def trip_router(agents, store, error_type):
    router = APIRouter(prefix="/api/conversations")
    selections = {}
    slot_options = {}
    route_options = {}
    rail_options = {}
    day_previews = {}
    route_option_seconds = 300

    @router.get("/booking-reminders")
    def home_reminders(now: datetime = Depends(booking_now)):
        return home_booking_reminders(store.documents(), now)

    @router.get("/{identifier}/trip/bookings")
    def read_bookings(identifier: UUID, now: datetime = Depends(booking_now)):
        document = store.get(identifier)
        return {"revision": document.revision, "items": booking_reminders(document.data, now)}

    @router.post("/{identifier}/trip/bookings/preview")
    def preview_bookings(identifier: UUID, payload: BookingPreview):
        document = editable(identifier, payload.expected_revision)
        visits = {key: value.model_dump() for key, value in payload.visits.items()}
        return draft_booking_differences(document.data, visits, set(payload.candidates))

    @router.post("/{identifier}/trip/bookings/{ticket_id}/{action}")
    def update_booking(identifier: UUID, ticket_id: UUID, action: Literal["read", "complete", "reopen", "adopt", "rebook", "end"], payload: TripRevision,
                       now: datetime = Depends(booking_now)):
        saved = store.mutate(identifier, lambda data: mark_booking(data, str(ticket_id), action, now, error_type),
                             expected_revision=payload.expected_revision)
        return {"conversation": saved, "items": booking_reminders(saved.data, now)}

    def editable(identifier, revision):
        document = store.get(identifier)
        if document.revision != revision:
            raise error_type(409, "revision_conflict", "会话已被更新，请重新加载。", current_revision=document.revision)
        if agents._active(document.data):
            raise error_type(409, "trip_busy", "请等待当前任务结束或取消后，再修改行程。")
        return document

    def draft_context(document):
        data = document.data
        meta = data.get("draftTrip") or data.get("trip")
        if not data.get("trip") or not meta or data.get("draft") is None:
            raise error_type(409, "draft_missing", "请先打开真实行程的修改草稿。")
        return meta, deepcopy(data["draft"])

    def candidate_context(document):
        data = document.data
        meta = data.get("draftTrip") or data.get("trip")
        if not data.get("trip") or not meta:
            raise error_type(409, "draft_missing", "请先生成真实正式行程，再使用候选池。")
        days = deepcopy(_active_days(data))
        pool = deepcopy(active_candidates(data))
        try:
            validate_candidate_snapshot(days, pool)
        except (ValueError, TypeError, AttributeError):
            raise error_type(422, "candidate_invalid", "候选池格式不完整或活动 ID 重复，原文件已保留。") from None
        return meta, days, pool

    def find_candidate(pool, candidate_id, meta=None):
        candidate = next((item for item in pool if item["id"] == candidate_id), None)
        if candidate is None:
            raise error_type(422, "candidate_missing", "候选已不在当前候选池中，请重新选择。")
        if meta and candidate["destination"].removesuffix("市") != meta["destination"].removesuffix("市"):
            raise error_type(422, "candidate_destination", "该候选属于其他目的地，不能排入当前行程；候选仍保留。")
        return candidate

    def save_draft(identifier, revision, days, meta, *, inherit_preparations=False, **changes):
        def update(current):
            previous = current.copy()
            current.update(draft=days, draftTrip=retain_lodging_routes(meta, days, current["days"]), **changes)
            detach_replaced_preparations(previous, current, inherit=inherit_preparations)
            update_draft_guides(previous, current)
        return store.mutate(identifier, update, expected_revision=revision)

    def save_candidate_draft(identifier, revision, days, pool, meta, selected_day, validate_days=None):
        try:
            validate_candidate_snapshot(days, pool)
            if validate_days is not None:
                if not _activities(days):
                    raise error_type(422, "trip_empty", "正式行程至少需要保留一个活动，不能移出最后一个活动。")
                validate_days({"days": days, "trip": meta})
        except TripTimingError as error:
            raise error_type(422, "trip_transfer_conflict", str(error)) from None
        except (ValueError, TypeError):
            raise error_type(422, "trip_invalid", "草稿存在重叠、跨午夜或不完整活动，请调整后重试；候选仍保留。") from None
        return save_draft(identifier, revision, days, meta, draftCandidates=pool, selectedDay=selected_day)

    def check_duration(duration):
        if duration % 15:
            raise error_type(422, "trip_time_step", "新设置的停留时长请按 15 分钟填写。")

    def clear_options(identifier):
        for token, option in list(slot_options.items()):
            if option["identifier"] == identifier:
                slot_options.pop(token)

    def expire_options():
        for token, option in list(slot_options.items()):
            if option["expires_at"] <= monotonic() or option["tools"] is not agents.tools:
                slot_options.pop(token, None)

    def find_activity(days, activity_id):
        for day in days:
            for index, activity in enumerate(day["activities"]):
                if activity["id"] == activity_id:
                    return day, index, activity
        raise error_type(422, "activity_missing", "活动已不在当前草稿中，请重新选择。")

    def save_edited_draft(document, days, meta, selected_day):
        clear_changed_routes(days, _active_days(document.data))
        if not _activities(days):
            raise error_type(422, "trip_empty", "正式行程至少需要保留一个活动，不能删除最后一个活动。")
        try:
            validate_result({"days": days, "trip": meta})
        except TripTimingError as error:
            raise error_type(422, "trip_transfer_conflict", str(error)) from None
        except (ValueError, TypeError):
            raise error_type(422, "trip_invalid", "活动位置与时间不一致，或存在重叠、跨午夜及不完整活动；请调整后重试，原草稿已保留。") from None
        return save_draft(document.id, document.revision, days, meta, selectedDay=selected_day)

    def discard_draft(current):
        current.update(draft=None, draftTrip=None, draftCandidates=None)
        current.pop("draftPreparations", None)
        current.pop("draftPreparationPlaces", None)
        current.pop("draftBookingActions", None)
        current.pop("draftBookingGuides", None)

    def replace_formal(current, result, pool, restore_favorites=()):
        old_ids = {activity["id"] for activity in _activities(current["days"]) + current.get("candidates", [])}
        new_ids = {activity["id"] for activity in _activities(result["days"]) + pool}
        favorites = current.get("favorites", [])
        previous = {"days": current["days"], "trip": current["trip"], "candidates": current.get("candidates", []),
                    "removedFavorites": [identifier for identifier in favorites if identifier in old_ids and identifier not in new_ids]}
        kept = [identifier for identifier in favorites if identifier in new_ids]
        for identifier in restore_favorites:
            if identifier not in kept:
                kept.append(identifier)
        if "bookingGuides" in current:
            previous["bookingGuides"] = current.pop("bookingGuides")
        if "preparations" in current:
            previous["preparations"] = current.pop("preparations")
        if has_draft(current):
            apply_booking_changes(current, result["days"], result["trip"])
            guides = current.get("draftBookingGuides", previous.get("bookingGuides"))
            preparations = current.get("draftPreparations", previous.get("preparations"))
        else:
            guides = current["previousTrip"].get("bookingGuides")
            preparations = current["previousTrip"].get("preparations")
        if guides:
            current["bookingGuides"] = guides
        if preparations:
            current["preparations"] = preparations
        discard_draft(current)
        current.update(previousTrip=previous, days=result["days"], trip=result["trip"], favorites=kept, candidates=pool, selectedDay=1)

    def discard_route_option(groups, key):
        group = groups.pop(key, None)
        if group and (work := group.get("work")):
            work.cancel()

    def expire_route_options(groups):
        for key, group in list(groups.items()):
            if group["expires_at"] <= monotonic() or group["tools"] is not agents.tools:
                discard_route_option(groups, key)

    def editable_leg(document, activity_id, *, transit_only=False):
        meta, days, pool = candidate_context(document)
        day, index, target = find_activity(days, activity_id)
        if transit_only and leg_transport_mode(target, meta.get("transportMode")) != "transit":
            raise error_type(409, "route_mode", "请先将这段接驳设为公共交通，再比较方案。")
        if index == 0:
            raise error_type(422, "route_origin_missing", "当天第一个活动没有前序接驳，请选择其他活动。")
        origin = day["activities"][index - 1]
        try:
            Place.model_validate(origin.get("place"))
            Place.model_validate(target.get("place"))
        except (ValueError, TypeError):
            raise error_type(422, "place_unverified", "请先重新定位这段接驳的两个地点。") from None
        return meta, days, pool, day, origin, target

    @router.post("/{identifier}/trip/routes/day-preview")
    async def preview_day(identifier: UUID, payload: DayRouteComparison, request: Request, request_id: UUID | None = None):
        document = editable(identifier, payload.expected_revision)
        expire_route_options(day_previews)
        discard_route_option(day_previews, identifier)
        meta, days, _ = candidate_context(document)
        day = next((item for item in days if item["day"] == payload.day), None)
        if day is None:
            raise error_type(422, "trip_day_missing", "所选日期不在当前行程中。")
        formal = next((item for item in document.data["days"] if item["day"] == payload.day), None)
        tools = agents.tools
        group = {"request_id": request_id, "tools": tools, "revision": document.revision,
                 "expires_at": monotonic() + route_option_seconds}
        day_previews[identifier] = group
        # The complete request body has been consumed. The next ASGI event is the disconnect.
        disconnected = asyncio.create_task(request.receive())

        def check_current():
            if disconnected.done() and not disconnected.cancelled():
                raise error_type(409, "preview_cancelled", "已取消本次路线比较。")
            editable(identifier, payload.expected_revision)
            if tools is not agents.tools:
                raise error_type(409, "route_config_changed", "地图配置已变化，请重新比较。")
            if day_previews.get(identifier) is not group:
                raise error_type(409, "day_preview_expired", "这次比较已结束，请重新比较路线。")

        work = asyncio.create_task(compare_day(day, formal, meta, payload.activity_ids, tools, check_current))
        group["work"] = work
        try:
            try:
                await asyncio.wait((work, disconnected), return_when=asyncio.FIRST_COMPLETED)
                check_current()
                preview = work.result()
            finally:
                work.cancel()
                disconnected.cancel()
                await asyncio.gather(work, disconnected, return_exceptions=True)
            check_current()
            if preview["status"] == "improved":
                group.update(option_id=token_urlsafe(24), day=day, meta=meta, selected=payload.activity_ids,
                             preview=preview, expires_at=monotonic() + route_option_seconds)
                return {"revision": document.revision, **preview, "option_id": group["option_id"]}
            return {"revision": document.revision, **preview}
        except ValueError as error:
            raise error_type(422, "day_route_invalid", str(error)) from None
        finally:
            group.pop("work")
            if day_previews.get(identifier) is group and "option_id" not in group:
                day_previews.pop(identifier)

    @router.post("/{identifier}/trip/routes/day-cancel")
    async def cancel_day_preview(identifier: UUID, payload: TripRevision, request_id: UUID):
        group = day_previews.get(identifier)
        if group and group["request_id"] == request_id and group["revision"] == payload.expected_revision:
            discard_route_option(day_previews, identifier)
        return {}

    @router.post("/{identifier}/trip/routes/day-select")
    async def select_day(identifier: UUID, payload: RouteSelection):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            expire_route_options(day_previews)
            group = day_previews.get(identifier)
            if not group or group["revision"] != document.revision or group.get("option_id") != payload.option_id:
                raise error_type(409, "day_preview_expired", "这次比较已失效，请重新比较路线。")
            meta, days, pool = candidate_context(document)
            day = next((item for item in days if item["day"] == group["day"]["day"]), None)
            try:
                if day != group["day"] or meta != group["meta"]:
                    raise ValueError("当天活动或交通方式已变化，请重新比较。")
                confirm_day(day, meta, group["selected"], group["preview"])
            except ValueError as error:
                day_previews.pop(identifier)
                raise error_type(409, "day_preview_expired", str(error)) from None
            saved = save_candidate_draft(identifier, document.revision, days, pool, meta, document.data.get("selectedDay", day["day"]))
            day_previews.pop(identifier)
            return saved

    @router.post("/{identifier}/trip/routes/options")
    async def compare_routes(identifier: UUID, payload: TripActivityChange):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, days, _, _, origin, target = editable_leg(document, payload.activity_id, transit_only=True)
            expire_route_options(route_options)
            route_options.pop(identifier, None)
            tools = agents.tools
            routes, reason = await query_transit_options(tools, origin["place"], target["place"], meta["destination"])
            editable(identifier, payload.expected_revision)
            if tools is not agents.tools:
                raise error_type(409, "route_option_expired", "工具配置已变化，请重新比较公交方案；原草稿仍保留。")
            options = {token_urlsafe(24): IncomingRoute.model_validate(route).model_dump(exclude_none=True) for route in routes}
            route_options[identifier] = {"revision": document.revision, "activity_id": target["id"],
                                         "context": route_contexts(days)[target["id"]], "tools": tools,
                                         "expires_at": monotonic() + route_option_seconds, "options": options}
            return {"revision": document.revision, "options": [{"option_id": key, "route": route} for key, route in options.items()],
                    **({"reason": reason} if reason else {})}

    @router.post("/{identifier}/trip/routes/select")
    async def select_route(identifier: UUID, payload: RouteSelection):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            expire_route_options(route_options)
            group = route_options.get(identifier)
            if not group or group["revision"] != document.revision or payload.option_id not in group["options"]:
                raise error_type(409, "route_option_expired", "比较结果已失效，请重新比较公交方案；原草稿仍保留。")
            meta, days, pool, day, _, target = editable_leg(document, group["activity_id"], transit_only=True)
            route = group["options"][payload.option_id]
            if route_contexts(days)[target["id"]] != group["context"] or not route_fresh(route):
                raise error_type(409, "route_option_expired", "日期、相邻地点或路线资料已变化，请重新比较；原草稿仍保留。")
            target["incomingRoute"] = {**deepcopy(route), "selection": "user"}
            # Keep a time-conflicting choice as a draft so the user can adjust times before applying.
            saved = save_candidate_draft(identifier, payload.expected_revision, days, pool, meta, day["day"])
            route_options.pop(identifier, None)
            return saved

    @router.post("/{identifier}/trip/routes/transport")
    async def change_leg_transport(identifier: UUID, payload: LegTransport):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, days, pool, day, origin, target = editable_leg(document, payload.activity_id)
            override = None if payload.mode is None else {
                "day": day["day"], "fromActivityId": origin["id"], "mode": payload.mode,
            }
            if target.get("incomingTransportOverride") == override:
                return document
            default = meta.get("transportMode") or "walking"
            if leg_transport_mode(target, default) != (payload.mode or default):
                target.pop("incomingRoute", None)
            if override is None:
                target.pop("incomingTransportOverride", None)
            else:
                target["incomingTransportOverride"] = override
            return save_candidate_draft(identifier, payload.expected_revision, days, pool, meta, day["day"])

    @router.post("/{identifier}/trip/transport")
    async def change_transport(identifier: UUID, payload: TripTransport):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, days, pool = candidate_context(document)
            if (meta.get("transportMode") or "walking") == payload.mode:
                return document
            meta = {**meta, "transportMode": payload.mode}
            for activity in _activities(days):
                route = activity.get("incomingRoute")
                if route is not None and route.get("mode") != leg_transport_mode(activity, payload.mode):
                    activity.pop("incomingRoute")
            clear_changed_routes(days)
            return save_candidate_draft(identifier, payload.expected_revision, days, pool, meta,
                                        document.data.get("selectedDay", 1), validate_days=TripResult.model_validate)

    @router.post("/{identifier}/trip/candidates/park")
    async def park_candidate(identifier: UUID, payload: TripActivityChange):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, days, pool = candidate_context(document)
            day, index, activity = find_activity(days, payload.activity_id)
            if not activity.get("description", "").strip():
                raise error_type(400, "candidate_note_missing", "活动备注不能为空，请填写备注后再移入候选；原草稿已保留。")
            try:
                pool.append(as_candidate(activity, meta["destination"]))
            except (ValueError, TypeError):
                raise error_type(422, "place_unverified", "请先确认该活动的真实地点及完整信息，再移入候选。") from None
            day["activities"].pop(index)
            clear_changed_routes(days, _active_days(document.data))
            return save_candidate_draft(identifier, payload.expected_revision, days, pool, meta, day["day"], validate_days=validate_result)

    @router.post("/{identifier}/trip/candidates/from-place")
    async def candidate_from_place(identifier: UUID, payload: CandidateFromPlace):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, days, pool = candidate_context(document)
            check_duration(payload.duration_minutes)
            place = selected_place(document, meta, payload.selection_id)
            pool.append({"id": str(uuid4()), "destination": meta["destination"], "title": place["name"], "place": place,
                         "duration": f"约 {payload.duration_minutes} 分钟", "description": (payload.description or "").strip() or "用户候选"})
            saved = save_candidate_draft(identifier, payload.expected_revision, days, pool, meta, document.data.get("selectedDay", 1))
            selections.pop(identifier, None)
            return saved

    @router.post("/{identifier}/trip/candidates/delete")
    async def delete_candidate(identifier: UUID, payload: CandidateChange):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, days, pool = candidate_context(document)
            pool.remove(find_candidate(pool, payload.candidate_id))
            return save_candidate_draft(identifier, payload.expected_revision, days, pool, meta, document.data.get("selectedDay", 1))

    @router.post("/{identifier}/trip/candidates/slots")
    async def candidate_slots(identifier: UUID, payload: CandidateSlots):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, days, pool = candidate_context(document)
            candidate = find_candidate(pool, payload.candidate_id, meta)
            if payload.duration_minutes != int(candidate["duration"].split()[1]):
                check_duration(payload.duration_minutes)
            clear_options(identifier)
            day = next((item for item in days if item["day"] == payload.day), None)
            if day is None:
                raise error_type(422, "trip_day_missing", "所选日期不在当前行程中。")
            response = {"revision": document.revision, "options": []}
            if len(day["activities"]) >= 8:
                return {**response, "reason": "当天已安排 8 个活动，请先减少活动。"}
            if any(item.get("place", {}).get("id") == candidate["place"]["id"] for item in day["activities"]):
                return {**response, "reason": "当天已安排同一地点，请选择其他日期。"}
            try:
                clear_changed_routes(days)
                validate_result({"days": days, "trip": meta})
            except (ValueError, TypeError):
                return {**response, "reason": "当前草稿存在时间冲突或不完整地点，请先修正日程再检查空档。"}
            expire_options()
            options = await insertion_options(agents.tools, day["activities"], candidate, payload.duration_minutes, meta)
            editable(identifier, payload.expected_revision)
            # Keep only one query per conversation; stale or superseded choices cannot be reused.
            for option in options:
                token = token_urlsafe(24)
                slot_options[token] = {**option, "identifier": identifier, "revision": document.revision, "candidate": candidate,
                                      "day": payload.day, "duration": payload.duration_minutes, "tools": agents.tools,
                                      "expires_at": monotonic() + 300}
                response["options"].append({key: value for key, value in {**option, "option_id": token}.items()
                                            if key not in ("incoming", "outgoing")})
            if not options:
                response["reason"] = "当天没有能容纳停留时间及已知相邻接驳的空档，请调整日期或时长。"
            return response

    @router.post("/{identifier}/trip/candidates/insert")
    async def insert_candidate(identifier: UUID, payload: CandidateInsert):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, days, pool = candidate_context(document)
            expire_options()
            option = slot_options.get(payload.option_id)
            if not option or option["identifier"] != identifier or option["revision"] != document.revision:
                raise error_type(409, "candidate_option_expired", "插入选项已失效，请重新检查空档；候选仍保留。")
            candidate = find_candidate(pool, option["candidate"]["id"], meta)
            if candidate != option["candidate"] or any(route and route["status"] == "verified" and not route_fresh(route)
                                                       for route in (option["incoming"], option["outgoing"])):
                raise error_type(409, "candidate_option_expired", "候选或路线资料已变化，请重新检查空档；候选仍保留。")
            if minutes(payload.time) % 15 or not minutes(option["earliest_start"]) <= minutes(payload.time) <= minutes(option["latest_start"]):
                raise error_type(422, "candidate_time_invalid", "请选择返回空档内的 15 分钟整刻时间；候选仍保留。")
            day = next((item for item in days if item["day"] == option["day"]), None)
            if day is None or len(day["activities"]) >= 8 or option["position"] > len(day["activities"]):
                raise error_type(409, "candidate_option_expired", "目标日程已变化，请重新检查空档；候选仍保留。")
            activity = {key: deepcopy(value) for key, value in candidate.items() if key != "destination"}
            activity.update(time=payload.time, duration=f"约 {option['duration']} 分钟", x=0, y=0)
            position = option["position"]
            day["activities"].insert(position, activity)
            # Break the old leg before attaching the two routes verified by this slot.
            clear_changed_routes(days, _active_days(document.data))
            if option["incoming"]:
                activity["incomingRoute"] = deepcopy(option["incoming"])
            if option["outgoing"]:
                day["activities"][position + 1]["incomingRoute"] = deepcopy(option["outgoing"])
            pool.remove(candidate)
            saved = save_candidate_draft(identifier, payload.expected_revision, days, pool, meta, day["day"], validate_days=validate_result)
            slot_options.pop(payload.option_id, None)
            return saved

    @router.post("/{identifier}/trip/discard")
    async def discard_trip(identifier: UUID, payload: TripRevision):
        async with agents.configuration_lock:
            editable(identifier, payload.expected_revision)
            return store.mutate(identifier, discard_draft, expected_revision=payload.expected_revision)

    @router.post("/{identifier}/trip/activities/move")
    async def move_activity(identifier: UUID, payload: MoveActivity):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, draft = draft_context(document)
            source, index, activity = find_activity(draft, payload.activity_id)
            target = next((day for day in draft if day["day"] == payload.target_day), None)
            if target is None:
                raise error_type(422, "trip_day_missing", "所选日期不在当前行程中。")
            if payload.time != activity["time"] and int(payload.time[3:]) % 15:
                raise error_type(422, "trip_time_step", "新设置的开始时间请按 15 分钟填写。")
            source["activities"].pop(index)
            if len(target["activities"]) >= 8:
                raise error_type(422, "trip_day_full", "每天最多安排 8 个活动，请先调整目标日期。")
            if payload.target_index > len(target["activities"]):
                raise error_type(422, "trip_position_invalid", "目标位置已变化，请重新选择活动位置。")
            place_id = (activity.get("place") or {}).get("id")
            if place_id and any((item.get("place") or {}).get("id") == place_id for item in target["activities"]):
                raise error_type(422, "place_duplicate", "目标日期已安排这个地点，请选择其他日期。")
            activity["time"] = payload.time
            target["activities"].insert(payload.target_index, activity)
            return save_edited_draft(document, draft, meta, payload.target_day)

    @router.post("/{identifier}/trip/activities/delete-preview")
    async def preview_delete_activity(identifier: UUID, payload: TripActivityChange):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, draft = draft_context(document)
            day, index, activity = find_activity(draft, payload.activity_id)
            neighbors = day["activities"][index:index + 2]
            place = activity.get("place") or {}
            routes = ((meta.get("lodging") or {}).get("routes") or {}).get(str(day["day"]), {})
            affected = sum(bool(item.get("incomingRoute") or item.get("incomingTransportOverride")) for item in neighbors)
            affected += int(index == 0 and "departure" in routes) + int(index == len(day["activities"]) - 1 and "return" in routes)
            return {"revision": document.revision, "activity_id": activity["id"], "title": activity["title"], "day": day["day"],
                    "has_note": bool(activity.get("description", "").strip()), "is_favorite": activity["id"] in document.data.get("favorites", []),
                    "has_map_point": place.get("coordinateSystem") == "wgs84" and isinstance(place.get("latitude"), (float, int))
                                     and isinstance(place.get("longitude"), (float, int)) and -85 <= place["latitude"] <= 85 and -180 <= place["longitude"] <= 180,
                    "affected_routes": affected}

    @router.post("/{identifier}/trip/activities/delete")
    async def delete_activity(identifier: UUID, payload: TripActivityChange):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, draft = draft_context(document)
            day, index, _ = find_activity(draft, payload.activity_id)
            day["activities"].pop(index)
            return save_edited_draft(document, draft, meta, document.data.get("selectedDay", 1))

    def expire_selections():
        for key, selection in list(selections.items()):
            if selection["expires_at"] <= monotonic() or selection["tools"] is not agents.tools:
                selections.pop(key)

    def selected_place(document, meta, token, *, lodging=False):
        expire_selections()
        selection = selections.get(document.id)
        if (not selection or selection["revision"] != document.revision or selection["destination"] != meta["destination"]
                or selection["lodging"] != lodging or token not in selection["places"]):
            raise error_type(409, "place_selection_expired", "地点搜索结果已失效，请重新搜索并选择；草稿已保留。")
        return deepcopy(selection["places"][token])

    def restore_ticket(data, ticket_id):
        if not ticket_id:
            return None
        ticket = next((item for item in merged_bookings(data) if item["id"] == ticket_id and not item.get("endedAt")), None)
        if not ticket or any(item["id"] == ticket["activityId"] for item in _activities(_active_days(data), active_candidates(data))):
            raise error_type(409, "booking_restore_invalid", "只能补回已移除的活动，候选活动可从候选池排回。")
        return ticket

    def same_lodging(stay, place):
        return bool(stay and stay["place"]["id"] == place["id"])

    @router.post("/{identifier}/trip/places/search")
    async def search_places(identifier: UUID, payload: SearchPlaces):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, days, _ = candidate_context(document)
            query = payload.query.strip()
            if len(query) < 2:
                raise error_type(422, "place_query", "请输入至少两个字的地点名称或地址。")
            expire_selections()
            ticket = restore_ticket(document.data, payload.restore_booking_id)
            provider = ticket["visit"]["placeId"].partition(":")[0] if ticket else None
            lodging = payload.category == "住宿"
            preferred = None
            if lodging:
                if len(days) < 2 or ticket:
                    raise error_type(422, "lodging_invalid", "请在多日行程中单独选择住宿。")
                providers = Counter(stop["place"]["provider"] for _, _, stop in lodging_stops(days))
                preferred = max(providers, key=providers.get, default=None)
                if not any(word in query for word in ("酒店", "宾馆", "旅馆", "旅店", "民宿", "客栈", "公寓", "青旅", "住宿", "饭店", "山庄", "度假村", "旅舍")):
                    query += " 酒店"
            elif payload.category:
                query = f"{query} {payload.category}"
            try:
                places = await TripResearch(agents.tools, meta["destination"]).search(query, provider, preferred=preferred)
            except ToolError as error:
                raise error_type(502, error.code, error.message) from None
            # An autosave can finish while the external search is in flight.
            editable(identifier, payload.expected_revision)
            found = {token_urlsafe(24): place for place in places}
            selections[identifier] = {"revision": document.revision, "destination": meta["destination"], "lodging": lodging,
                                     "tools": agents.tools, "expires_at": monotonic() + 300, "places": found}
            return {"results": [{"selection_id": token, "name": place["name"], "address": place["address"],
                                 "provider": place["provider"],
                                 **({"place_id": place["id"], "is_current": same_lodging(meta.get("lodging"), place)} if lodging else {})}
                                for token, place in found.items()],
                    "revision": document.revision}

    @router.post("/{identifier}/trip/lodging")
    async def select_lodging(identifier: UUID, payload: SelectLodging):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, days, pool = candidate_context(document)
            if len(days) < 2:
                raise error_type(422, "lodging_invalid", "多日行程才能安排住宿。")
            meta = meta.copy()
            lodging = (meta.get("lodging") or {}).copy()
            if payload.remove:
                if payload.selection_id or payload.nightly_cost_fen is not None:
                    raise error_type(422, "lodging_invalid", "移除住宿时不能同时选择新地点或填写房费。")
                meta.pop("lodging", None)
            else:
                if payload.selection_id:
                    place = selected_place(document, meta, payload.selection_id, lodging=True)
                    if not same_lodging(lodging, place):
                        lodging = {"place": place}
                    elif lodging["place"] != place:
                        lodging["place"] = place
                        lodging.pop("routes", None)
                if not lodging or not payload.selection_id and "nightly_cost_fen" not in payload.model_fields_set:
                    raise error_type(422, "lodging_invalid", "请先搜索并选择住宿地点，再填写每晚房费。")
                if payload.nightly_cost_fen is not None:
                    lodging["nightlyCost"] = ActivityCost(amountFen=payload.nightly_cost_fen).model_dump()
                elif "nightly_cost_fen" in payload.model_fields_set:
                    lodging.pop("nightlyCost", None)
                meta["lodging"] = lodging
            if meta == (document.data.get("draftTrip") or document.data["trip"]):
                return document
            saved = save_candidate_draft(identifier, document.revision, days, pool, meta, document.data.get("selectedDay", 1))
            selections.pop(identifier, None)
            return saved

    @router.post("/{identifier}/trip/trains/search")
    async def search_trains(identifier: UUID, payload: SearchTrains):
        document = editable(identifier, payload.expected_revision)
        meta, days, _ = candidate_context(document)
        if not payload.origin.strip() or not days:
            raise error_type(422, "rail_invalid", "请核对出发地和行程。")
        if payload.mode != "train" and payload.via.strip():
            raise error_type(422, "rail_invalid", "航班和大巴只支持直达，请清空中转站。")
        start = meta.get("departureDate") or payload.departure_date
        if not start:
            raise error_type(422, "rail_undated", "请先确定出发日期，日期待定时不能查询具体班次。")
        if payload.departure_date and payload.departure_date != start:
            raise error_type(422, "rail_date_changed", "请先在行程中修改出发日期。")
        try:
            TripMeta.calendar_date(start)
            if date.fromisoformat(start).toordinal() + len(days) - 1 > date.max.toordinal():
                raise ValueError
        except ValueError:
            raise error_type(422, "rail_date_invalid", "请核对往返日期。") from None
        for key, previous in list(rail_options.items()):
            if previous["expires"] <= monotonic():
                rail_options.pop(key, None)
        group = {"revision": document.revision, "origin": payload.origin.strip(), "date": start,
                 "buffer": payload.buffer_minutes, "expires": monotonic() + route_option_seconds}
        rail_options[identifier] = group
        if payload.mode == "train":
            try:
                trains = await asyncio.wait_for(rail.search(group["origin"], meta["destination"], start, days,
                                                            payload.via.strip(), payload.buffer_minutes,
                                                            payload.outbound_after, payload.inbound_after), timeout=22)
            except (httpx.HTTPError, TimeoutError, ValueError, OverflowError):
                raise error_type(502, "rail_unavailable", "暂时无法核实 12306 车次，请稍后重试或前往官网查询。") from None
            results = {direction: (status, paths, []) for direction, (status, paths) in trains.items()}
        else:
            group["tools"] = agents.tools
            # An unreadable saved address falls back to localhost for settings repair only.
            tools = None if agents.tools_settings_error else agents.tools
            try:
                results = await intercity.search(tools, payload.mode, group["origin"], meta["destination"],
                                                 start, days, payload.buffer_minutes, payload.outbound_after,
                                                 payload.inbound_after)
            except (ValueError, OverflowError):
                raise error_type(422, "rail_date_invalid", "请核对往返日期和预留时间。") from None
        editable(identifier, document.revision)
        if rail_options.get(identifier) is not group or group.get("tools", agents.tools) is not agents.tools:
            raise error_type(409, "rail_expired", "已有更新的查询或工具服务已更换，请重新查询。")
        queried = datetime.now(rail.BEIJING).isoformat(timespec="seconds")
        group.update(queried=queried, expires=monotonic() + route_option_seconds)
        response = {"revision": document.revision, "queriedAt": queried}
        existing = meta.get("rail")
        for direction, (status, paths, references) in results.items():
            group[direction] = {token_urlsafe(24): legs for legs in paths} if status == "ready" else {}
            response[direction] = {"status": status, "options": [
                {"option_id": token, "legs": legs} for token, legs in group[direction].items()]}
            if references:
                response[direction]["references"] = references
            # Preserve a saved leg separately from fresh inventory, e.g. buying the return later.
            if existing and existing["origin"] == group["origin"] and existing[direction]:
                offset = 0 if direction == "outbound" else len(days) - 1
                depart = date.fromisoformat(existing[direction][0]["depart"][:10])
                if depart.toordinal() == date.fromisoformat(start).toordinal() + offset:
                    response[direction]["keep_id"] = group["keep_" + direction] = token_urlsafe(24)
        return response

    @router.post("/{identifier}/trip/trains/select")
    async def select_trains(identifier: UUID, payload: SelectTrains):
        document = editable(identifier, payload.expected_revision)
        meta, days, pool = candidate_context(document)
        meta = deepcopy(meta)
        if payload.remove:
            if payload.outbound_id or payload.inbound_id or not meta.pop("rail", None):
                raise error_type(422, "rail_invalid", "请核对要移除的往返交通。")
        else:
            if not (payload.outbound_id or payload.inbound_id):
                raise error_type(422, "rail_empty", "请至少选择一个方向的班次。")
            group = rail_options.get(identifier)
            expired = error_type(409, "rail_expired", "班次选择已失效，请重新查询余票。")
            if (not group or group["revision"] != document.revision or group["expires"] <= monotonic()
                    or group.get("tools", agents.tools) is not agents.tools):
                raise expired
            trips, times = {}, {}
            for direction, token in (("outbound", payload.outbound_id), ("inbound", payload.inbound_id)):
                if token and token == group.get("keep_" + direction):
                    trips[direction] = meta["rail"][direction]
                    times[direction] = meta["rail"]["queriedAt"][direction]
                    continue
                legs = group.get(direction, {}).get(token)
                if token and (not legs or datetime.fromisoformat(legs[0]["depart"]) <= datetime.now(rail.BEIJING).replace(tzinfo=None)):
                    raise expired
                if token and "tools" in group and not intercity.fresh(legs[0].get("checkedAt")):
                    raise expired
                if token:
                    times[direction] = group["queried"]
                trips[direction] = legs or []
            meta["departureDate"] = group["date"]
            meta["rail"] = dict(origin=group["origin"], queriedAt=times, bufferMinutes=group["buffer"], **trips)
        saved = save_candidate_draft(identifier, document.revision, days, pool, meta, document.data.get("selectedDay", 1))
        rail_options.pop(identifier, None)
        return saved

    @router.post("/{identifier}/trip/places/select")
    async def select_place(identifier: UUID, payload: SelectPlace):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            meta, draft = draft_context(document)
            place = selected_place(document, meta, payload.selection_id)
            day = next((item for item in draft if item.get("day") == payload.day), None)
            if day is None:
                raise error_type(422, "trip_day_missing", "所选日期不在当前行程中。")
            activity = next((item for item in day["activities"] if item.get("id") == payload.activity_id), None) if payload.activity_id else None
            if payload.activity_id and activity is None:
                raise error_type(422, "activity_missing", "待替换活动不在所选日期，请重新选择。")
            if activity is None and len(day["activities"]) >= 8:
                raise error_type(422, "trip_day_full", "每天最多安排 8 个活动，请先调整当天安排。")
            if any(item is not activity and (item.get("place") or {}).get("id") == place["id"] for item in day["activities"]):
                raise error_type(422, "place_duplicate", "当天已安排这个地点，请选择其他地点。")
            ticket = restore_ticket(document.data, payload.restore_booking_id)
            if ticket and (activity or ticket["visit"]["placeId"] != place["id"]):
                raise error_type(409, "booking_restore_invalid", "请为已移除的活动选择原预约场馆。")
            original = ticket["visit"] if ticket else activity
            duration = f"约 {payload.duration_minutes} 分钟"
            if ((not original or payload.time != original["time"]) and int(payload.time[3:]) % 15
                    or (not activity or duration != activity["duration"]) and payload.duration_minutes % 15):
                raise error_type(422, "trip_time_step", "新设置的开始时间和停留时长请按 15 分钟填写。")
            if int(payload.time[:2]) * 60 + int(payload.time[3:]) + payload.duration_minutes > 1440:
                raise error_type(422, "trip_time_invalid", "活动结束时间不能跨越当天，请调整时间或时长。")
            if activity is None:
                activity = {"id": ticket["activityId"] if ticket else str(uuid4()), "description": "用户安排"}
                day["activities"].append(activity)
            previous_place = activity.get("place")
            activity.update(title=place["name"], place=place, time=payload.time, duration=duration, x=0, y=0)
            if payload.description and payload.description.strip():
                activity["description"] = payload.description.strip()
            if not previous_place or previous_place["id"] != place["id"]:
                activity.pop("cost", None)
            day["activities"].sort(key=lambda item: item["time"])
            clear_changed_routes(draft, _active_days(document.data))
            try:
                validate_result({"days": draft, "trip": meta})
            except TripTimingError as error:
                raise error_type(422, "trip_transfer_conflict", str(error)) from None
            except (ValueError, TypeError):
                raise error_type(422, "trip_invalid", "草稿存在重叠时间或不完整活动，请调整后重试；原草稿已保留。") from None
            saved = save_draft(identifier, payload.expected_revision, draft, meta, inherit_preparations=payload.inherit_preparations)
            selections.pop(identifier, None)
            return saved

    @router.post("/{identifier}/resolve-place")
    async def resolve_place(identifier: UUID, payload: ResolvePlace):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            data = document.data
            meta = data.get("draftTrip") or data.get("trip")
            draft = deepcopy(data.get("draft"))
            activity = next((item for item in _activities(draft) if item.get("id") == payload.activity_id), None)
            if not meta or activity is None:
                raise error_type(409, "draft_missing", "请先打开真实行程的修改草稿。")
            query = payload.query.strip()
            if not query:
                raise error_type(422, "place_query", "请输入完整地点名称。")
            try:
                places = await TripResearch(agents.tools, meta["destination"]).search(query)
            except ToolError as error:
                raise error_type(502, error.code, error.message) from None
            matches = [place for place in places if place["name"].strip() == query]
            if len(matches) != 1:
                raise error_type(422, "place_ambiguous", "未找到唯一同名地点。请填写完整名称，或通过对话补充地址后调整；草稿仍保留。")
            previous_place = activity.get("place")
            activity.update(title=matches[0]["name"], place=matches[0], x=0, y=0)
            if not previous_place or previous_place["id"] != matches[0]["id"]:
                activity.pop("cost", None)
            clear_changed_routes(draft, data["draft"])
            return save_draft(identifier, payload.expected_revision, draft, meta)

    @router.post("/{identifier}/trip/apply")
    async def apply_trip(identifier: UUID, payload: TripRevision):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            data = document.data
            if not has_draft(data) or not data.get("trip"):
                raise error_type(409, "draft_missing", "没有可应用的真实行程草稿。")
            from supertravel_server.trips import validate_result
            try:
                days = deepcopy(_active_days(data))
                pool = deepcopy(active_candidates(data))
                validate_candidate_snapshot(days, pool)
                meta = deepcopy(data.get("draftTrip") or data["trip"])
                formal = data["trip"]
                reuse_routes = False
                result = {"days": days, "trip": meta}
                if (_route_meta(formal) == _route_meta(meta)
                        and (data.get("draftBookingActions") or "draftPreparations" in data or meta != formal)
                        and days == data["days"] and pool == data.get("candidates", [])):
                    rail_changed = meta.get("rail") and meta["rail"] != formal.get("rail")
                    reuse_routes = not (rail_changed and meta.get("lodging"))
                if reuse_routes:
                    validate_result(result)
                    check_selected_routes_fresh(days, meta.get("transportMode") or "walking")
                else:
                    clear_changed_routes(days)
                    TripResult.model_validate(result)
                    meta = result["trip"] = retain_lodging_routes(meta, days, data["days"])
                    await refresh_routes(agents.tools, days, meta["destination"], meta.get("transportMode") or "walking", meta.get("lodging"))
                    result = validate_result(result)
                if issue := rail.conflict(days, meta):
                    raise error_type(422, "rail_conflict", issue[0], activity_id=issue[1])
            except RouteSelectionExpired as error:
                raise error_type(409, "route_selection_expired", str(error), activity_id=error.activity_id) from None
            except TripTimingError as error:
                raise error_type(422, "trip_transfer_conflict", str(error), activity_id=error.activity_id) from None
            except (ValueError, TypeError):
                raise error_type(422, "trip_invalid", "草稿尚未完整：请确认每个地点的位置、有效时间和每日安排后再应用。") from None
            return store.mutate(identifier, lambda current: replace_formal(current, result, pool), expected_revision=payload.expected_revision)

    @router.post("/{identifier}/trip/restore")
    async def restore_trip(identifier: UUID, payload: TripRevision):
        async with agents.configuration_lock:
            document = editable(identifier, payload.expected_revision)
            if has_draft(document.data):
                raise error_type(409, "draft_exists", "请先应用或放弃当前草稿，再恢复上一版。")
            previous = document.data.get("previousTrip")
            if not previous:
                raise error_type(409, "previous_trip_missing", "还没有可恢复的上一版行程。")
            from supertravel_server.trips import validate_result
            try:
                result = validate_result({"days": previous["days"], "trip": previous["trip"]})
                pool = deepcopy(previous.get("candidates", []))
                validate_candidate_snapshot(result["days"], pool)
                restored_ids = {activity["id"] for activity in _activities(result["days"]) + pool}
                removed_favorites = previous.get("removedFavorites", [])
                if not isinstance(removed_favorites, list) or any(not isinstance(item, str) or item not in restored_ids for item in removed_favorites):
                    raise ValueError("invalid restored favorite references")
            except (KeyError, ValueError, TypeError):
                raise error_type(422, "trip_invalid", "上一版行程格式不完整，原文件保持不变。") from None
            return store.mutate(identifier, lambda current: replace_formal(current, result, pool, removed_favorites), expected_revision=payload.expected_revision)

    return router
