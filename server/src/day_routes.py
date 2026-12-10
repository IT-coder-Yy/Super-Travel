"""Compare one day's routes and verify the chosen order before a draft write."""
import asyncio
from itertools import groupby, pairwise
from math import cos, radians, sin
import re
from time import monotonic

from supertravel_server.candidates import clock, minutes
from supertravel_server.trip_routes import (MAX_ROUTE_CHECKS, MODES, ROUTE_BUDGET_SECONDS, ROUTE_CHECK_SECONDS,
                                           query_route, route_fresh, route_matches)
from supertravel_server.trips import IncomingRoute, Place


def _distance(origin, target):
    # The haversine term orders spherical distances without converting them to metres.
    lat, other = radians(origin["latitude"]), radians(target["latitude"])
    return sin((other - lat) / 2) ** 2 + cos(lat) * cos(other) * sin(radians(target["longitude"] - origin["longitude"]) / 2) ** 2


def _candidate(day, selected):
    stops = day.get("activities")
    if not isinstance(stops, list) or not 3 <= len(stops) <= 8:
        raise ValueError("当天需要有 3～8 个活动。")
    if not all(isinstance(item, dict) for item in stops):
        raise ValueError("当天的活动记录不完整。")
    ids = [item.get("id") for item in stops]
    if not all(isinstance(key, str) and key for key in ids) or len(set(ids)) != len(ids):
        raise ValueError("当天活动的 ID 缺失或重复。")
    if any(item.get("incomingTransportOverride") is not None for item in stops):
        raise ValueError("当天有单独指定交通方式的路段。")
    if any(isinstance(route := item.get("incomingRoute"), dict) and route.get("selection") == "user" for item in stops):
        raise ValueError("当天有手选公交方案。")
    places, providers = set(), set()
    last_end = 0
    for item in stops:
        try:
            place = Place.model_validate(item.get("place"))
        except ValueError:
            raise ValueError("请先核对当天活动的地图地点和原始坐标。") from None
        if not place.sourceLocation:
            raise ValueError(f"「{place.name}」缺少地图原始坐标，请先重新定位。")
        if place.name != item.get("title") or place.id in places:
            raise ValueError("当天地点名称已变化或重复，请先核对地点。")
        places.add(place.id)
        providers.add(place.provider)
        time = item.get("time", "")
        stay = re.fullmatch(r"约 (\d{1,3}) 分钟", str(item.get("duration", "")))
        if not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", str(time)) or not stay:
            raise ValueError(f"请先核对「{place.name}」的开始时间和停留时长。")
        start, length = minutes(time), int(stay[1])
        if not 15 <= length <= 720 or start < last_end or start + length > 1440:
            raise ValueError(f"「{place.name}」的原时段无效、重叠或跨午夜。")
        last_end = start + length
    if len(providers) != 1:
        raise ValueError("当天活动需要来自同一地图供应商。")
    movable = {item["id"] for item in stops[1:-1] if not item.get("fixedStart")}
    if len(set(selected)) != len(selected) or not set(selected) <= movable:
        raise ValueError("勾选中有重复、固定或不属于当天的活动。")
    if not any(a["id"] in selected and b["id"] in selected for a, b in pairwise(stops)):
        raise ValueError("至少勾选相邻两项才能换序。")
    order, changed = [], []
    for can_move, group in groupby(stops, key=lambda item: item["id"] in selected):
        pending = list(group)
        start = len(order)
        if not can_move:
            order.extend(pending)
            continue
        while pending:
            nearest = min(range(len(pending)), key=lambda i: _distance(order[-1]["place"], pending[i]["place"]))
            order.append(pending.pop(nearest))
        if order[start:] != stops[start:len(order)]:
            changed.append((start, len(order)))
    return order, changed


def _verified(route, origin, target, mode):
    if not route_matches(route, origin, target, mode) or route.get("status") != "verified" or route.get("provider") != origin["provider"] or not route_fresh(route):
        return False
    try:
        IncomingRoute.model_validate(route)
    except ValueError:
        return False
    return True


def _schedule(original, order, changed, legs):
    starts = [minutes(item["time"]) for item in original]
    stays = [int(item["duration"].split()[1]) for item in order]

    def arrival(i):
        return starts[i - 1] + stays[i - 1] + legs[i - 1]["durationMinutes"]

    for first, end in changed:
        # Test all original slots, including the connection to the right-hand fixed stop.
        if (all(starts[i] % 15 == 0 or starts[i] == minutes(order[i]["time"]) for i in range(first, end))
                and all(arrival(i) <= starts[i] for i in range(first, end + 1))):
            continue
        for i in range(first, end):
            earliest = arrival(i)
            quarter = (earliest + 14) // 15 * 15
            old = minutes(order[i]["time"])
            starts[i] = old if earliest <= old < quarter else quarter
    for i in range(1, len(order)):
        if arrival(i) > starts[i]:
            return starts, f"从「{order[i - 1]['title']}」赶不上「{order[i]['title']}」的 {clock(starts[i])} 开始时间。"
    return starts, ""


def _itinerary(order, starts, legs):
    rows = []
    for i, (item, start) in enumerate(zip(order, starts)):
        end = start + int(item["duration"].split()[1])
        rows.append({"id": item["id"], "start": clock(start) if start < 1440 else None,
                     "end": clock(end) if end <= 1440 else None, "incoming": legs[i - 1] if i else None})
    return {"stops": rows, "minutes": sum(route["durationMinutes"] for route in legs)}


async def compare_day(day, formal_day, meta, selected, tools, check_current):
    deadline = monotonic() + ROUTE_BUDGET_SECONDS
    checks = 0

    def result(status, message):
        return {"status": status, "message": message, "checks": checks}

    candidate, changed = _candidate(day, selected)
    mode = meta.get("transportMode") or "walking"
    if mode not in MODES or not isinstance(meta.get("destination"), str) or not meta["destination"].strip():
        raise ValueError("请先核对本次行程的交通方式和目的地。")
    if not changed:
        return result("same_order", "本次未找到不同顺序。")
    original = day["activities"]
    edges = {(a["id"], b["id"]): (a, b) for order in (original, candidate) for a, b in pairwise(order)}
    evidence = {}
    for snapshot in (formal_day, day):
        if not snapshot or snapshot["day"] != day["day"]:
            continue
        for a, b in pairwise(snapshot["activities"]):
            key = (a["id"], b["id"])
            route = b.get("incomingRoute")
            if (key in edges and isinstance(route, dict) and not b.get("incomingTransportOverride") and not route.get("selection")
                    and (a.get("place"), b.get("place")) == (edges[key][0]["place"], edges[key][1]["place"])
                    and _verified(route, a["place"], b["place"], mode)):
                evidence[key] = route
    missing = [key for key in edges if key not in evidence]
    if len(missing) > MAX_ROUTE_CHECKS:
        return result("budget", f"预算不足，还需核查 {len(missing)} 段，本次上限为 {MAX_ROUTE_CHECKS} 段。")
    for key in missing:
        await asyncio.sleep(0)  # Observe a disconnect before dispatching the next leg, even with an immediate cache response.
        check_current()
        a, b = edges[key]
        label = f"「{a['title']}」到「{b['title']}」"
        started = monotonic()
        remaining = deadline - started
        if remaining <= 0:
            return result("budget", f"整轮核查时间已用完，{label}尚未核验。")
        checks += 1
        try:
            async with asyncio.timeout(min(remaining, ROUTE_CHECK_SECONDS)):
                route = await query_route(tools, a["place"], b["place"], mode, meta["destination"])
            if monotonic() >= min(deadline, started + ROUTE_CHECK_SECONDS):
                raise TimeoutError
        except TimeoutError:
            return result("budget", f"{label}核查超时，无法比较。")
        if not _verified(route, a["place"], b["place"], mode):
            return result("unknown", f"{label}无法核验。{(route or {}).get('reason') or '没有有效的接驳分钟数。'}")
        evidence[key] = route
    if monotonic() >= deadline:
        return result("budget", "整轮核查时间已用完，无法比较。")
    return {"checks": checks, **_assess(original, candidate, changed, mode, evidence)}


def _assess(original, candidate, changed, mode, evidence):
    legs = []
    for order in (original, candidate):
        routes = []
        for a, b in pairwise(order):
            route = evidence.get((a["id"], b["id"]))
            if not _verified(route, a["place"], b["place"], mode):
                return {"status": "unknown", "message": f"「{a['title']}」到「{b['title']}」的路线已过期或无法核验，请重新比较。"}
            routes.append(route)
        legs.append(routes)
    starts, conflict = _schedule(original, candidate, changed, legs[1])
    before = _itinerary(original, [minutes(item["time"]) for item in original], legs[0])
    after = _itinerary(candidate, starts, legs[1])
    saved = before["minutes"] - after["minutes"]
    if conflict:
        return {"status": "conflict", "message": conflict, "original": before, "candidate": after}
    if saved > 0:
        status, message = "improved", f"候选节省 {saved} 分钟接驳。"
    elif saved < 0:
        status, message = "slower", f"候选多用 {-saved} 分钟接驳。"
    else:
        status, message = "equal", "两种顺序的总接驳时间相同，节省 0 分钟。"
    return {"status": status, "message": message, "original": before, "candidate": after, "saved_minutes": saved}


def confirm_day(day, meta, selected, preview):
    """Recheck both orders from server-held evidence, then edit the draft copy by visit ID."""
    candidate, changed = _candidate(day, selected)
    evidence = {(a["id"], b["id"]): b["incoming"] for key in ("original", "candidate")
                for a, b in pairwise(preview[key]["stops"])}
    checked = _assess(day["activities"], candidate, changed, meta.get("transportMode") or "walking", evidence)
    if checked["status"] != "improved":
        raise ValueError(checked["message"])
    if any(checked[key] != preview[key] for key in ("original", "candidate", "saved_minutes")):
        raise ValueError("路线或时段已变化，请重新比较。")
    for visit, stop in zip(candidate, checked["candidate"]["stops"], strict=True):
        visit["time"] = stop["start"]
        if stop["incoming"] is None:
            visit.pop("incomingRoute", None)
        else:
            visit["incomingRoute"] = stop["incoming"]
    day["activities"] = candidate
