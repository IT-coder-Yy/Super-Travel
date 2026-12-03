import asyncio
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from itertools import pairwise
import json
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from supertravel_server import day_routes, trip_api
from supertravel_server.app import create_app
from supertravel_server.candidates import as_candidate
from supertravel_server.shared_tools import SharedTools
from .test_exports import export
from .test_pdf_exports import compact, plain_text, read_pdf
from .test_trip_api import AUTH, app, create, trip_result
from .test_trip_mutations import activity, post


META = trip_result()["trip"]
SELECTED = ["b", "c"]
TIMES = {"ab": 25, "bc": 20, "cd": 25, "ac": 10, "cb": 15, "bd": 20}


def day_at(positions=(0, 3, 1, 4)):
    stops = []
    for i, x in enumerate(positions):
        stop = activity(chr(ord("a") + i), f"{9 + i:02d}:00")
        stop.update(duration="约 30 分钟")
        stop["place"].update(longitude=120 + x / 100, sourceLocation={
            "latitude": 30.2, "longitude": 121 + x / 100, "coordinateSystem": "bd09ll"})
        stops.append(stop)
    return {"day": 1, "title": "测试日", "subtitle": "固定离线地点", "activities": stops}


def verified(origin, target, duration, mode="walking"):
    return {"fromPlaceId": origin["id"], "toPlaceId": target["id"], "mode": mode, "status": "verified",
            "durationMinutes": duration, "distanceMeters": 500, "provider": origin["provider"],
            "queriedAt": datetime.now(timezone.utc).isoformat()}


def prime(day, count=7):
    for a, b in list(pairwise(day["activities"]))[:count]:
        b["incomingRoute"] = verified(a["place"], b["place"], TIMES.get(a["id"] + b["id"], 10))


def compare(day, selected=SELECTED, formal=None):
    return asyncio.run(day_routes.compare_day(day, formal, META, selected, None, lambda: None))


def routes(monkeypatch, durations=TIMES):
    calls = []
    async def query(tools, origin, target, mode, city):
        key = origin["id"][-1] + target["id"][-1]
        calls.append(key)
        duration = durations.get(key, 10)
        return verified(origin, target, duration, mode) if duration else {"status": "unknown", "reason": "测试路线未知"}
    monkeypatch.setattr(day_routes, "query_route", query)
    return calls


def saved_day(client, day):
    identifier = UUID(create(client, real=False)["id"])
    return client.app.state.store.mutate(identifier, lambda data: data.update(
        days=[day], draft=[deepcopy(day)], trip=META, favorites=["b"])).model_dump(mode="json")


def test_preview_uses_original_evidence_and_provider_coordinates_without_writing(app):
    day = day_at()
    prime(day)
    day["activities"][1].update(description="", cost={"amountFen": 0, "currency": "CNY", "source": "user"})
    requests = []
    def relay(request):
        requests.append((request.method, request.url.path))
        if request.method == "GET":
            return httpx.Response(200, json={"providers": [], "tools": [{"name": "baidu_map_directions", "inputSchema": {}}]})
        args = json.loads(request.content)["arguments"]
        assert args["model"] == "walking"
        durations = {("30.200000,121.000000", "30.200000,121.010000"): 10,
                     ("30.200000,121.010000", "30.200000,121.030000"): 15,
                     ("30.200000,121.030000", "30.200000,121.040000"): 20}
        duration = durations[args["origin"], args["destination"]]
        return httpx.Response(200, json={"providers": [], "result": {"structuredContent": {
            "status": 0, "result": {"routes": [{"duration": duration * 60, "distance": 500}]}}}})
    app.state.agents.tools = SharedTools("http://127.0.0.1", transport=httpx.MockTransport(relay))
    with TestClient(app) as client:
        doc = saved_day(client, day)
        path = app.state.store._path(UUID(doc["id"]))
        raw = path.read_bytes()
        response = post(client, doc, "routes/day-preview", day=1, activity_ids=SELECTED)
        assert response.status_code == 200, response.text
        preview = response.json()
        assert (preview["status"], preview["original"]["minutes"], preview["candidate"]["minutes"], preview["saved_minutes"]) == ("improved", 70, 45, 25)
        assert [(s["id"], s["start"], s["end"]) for s in preview["candidate"]["stops"]] == [
            ("a", "09:00", "09:30"), ("c", "10:00", "10:30"), ("b", "11:00", "11:30"), ("d", "12:00", "12:30")]
        assert preview["checks"] == 3 and requests == [("GET", "/v1/tools")] + [("POST", "/v1/call")] * 3
        assert preview["revision"] == doc["revision"] and path.read_bytes() == raw


@pytest.mark.parametrize("duration,status,saved", [(40, "equal", 0), (45, "slower", -5)])
def test_equal_and_slower_use_verified_minutes(monkeypatch, duration, status, saved):
    day = day_at()
    prime(day)
    routes(monkeypatch, {**TIMES, "cb": duration})
    preview = compare(day)
    assert (preview["status"], preview["saved_minutes"]) == (status, saved)


@pytest.mark.parametrize("missing,checks", [("ab", 1), ("cb", 5)])
def test_stop_at_first_missing_directed_leg(monkeypatch, missing, checks):
    calls = routes(monkeypatch, {**TIMES, missing: None})
    preview = compare(day_at())
    assert preview["status"] == "unknown" and preview["checks"] == len(calls) == checks
    assert calls[-1] == missing and "测试路线未知" in preview["message"] and "saved_minutes" not in preview


@pytest.mark.parametrize("change", ["expired", "future", "naive", "provider", "mode", "direction", "duration", "distance"])
def test_invalid_evidence_is_queried_again(monkeypatch, change):
    day = day_at()
    prime(day)
    now = datetime.now(timezone.utc)
    edits = {"expired": {"queriedAt": (now - timedelta(hours=25)).isoformat()}, "future": {"queriedAt": (now + timedelta(seconds=20)).isoformat()},
             "naive": {"queriedAt": now.replace(tzinfo=None).isoformat()}, "provider": {"provider": "amap"}, "mode": {"mode": "driving"},
             "direction": {"fromPlaceId": "baidu:b"}, "duration": {"durationMinutes": 0}, "distance": {"distanceMeters": -1}}
    day["activities"][1]["incomingRoute"].update(edits[change])
    calls = routes(monkeypatch)
    assert compare(day)["status"] == "improved" and calls == ["ab", "ac", "cb", "bd"]


@pytest.mark.parametrize("change,expected", [("same", []), ("raw", ["ac", "cb"]), ("visit", ["ac", "cb"]), ("day", ["ac", "cb", "bd"])])
def test_reuse_requires_same_date_directed_visit_ids_and_full_places(monkeypatch, change, expected):
    day = day_at()
    prime(day)
    formal = deepcopy(day)
    a, b, c, d = formal["activities"]
    formal["activities"] = [a, c, b, d]
    prime(formal)
    if change == "raw":
        c["place"]["sourceLocation"]["longitude"] += .001
    if change == "visit":
        c["id"] = "other-visit"
    if change == "day":
        formal["day"] = 2
    calls = routes(monkeypatch)
    assert compare(day, formal=formal)["status"] == "improved" and calls == expected


def test_time_fallback_keeps_own_nonquarter_start_and_fixed_anchor(monkeypatch):
    day = day_at()
    a, b, c, d = day["activities"]
    b.update(time="10:33", duration="约 60 分钟")
    c.update(time="11:40", duration="约 32 分钟")
    d.update(time="12:34")
    routes(monkeypatch)
    preview = compare(day)
    assert preview["status"] == "improved"
    assert [s["start"] for s in preview["candidate"]["stops"]] == ["09:00", "09:45", "10:33", "12:34"]


def test_two_groups_cannot_cross_or_delay_an_appointment(monkeypatch):
    day = day_at((0, 3, 1, 4, 7, 5, 8))
    day["activities"][3].update(fixedStart=True, time="12:03")
    durations = {a["id"] + b["id"]: 70 for a, b in pairwise(day["activities"])}
    routes(monkeypatch, {**durations, "cb": 190})
    preview = compare(day, ["b", "c", "e", "f"])
    assert preview["original"]["minutes"] > preview["candidate"]["minutes"]
    assert preview["status"] == "conflict" and "12:03" in preview["message"] and "saved_minutes" not in preview
    assert [s["id"] for s in preview["candidate"]["stops"]] == list("acbdfeg")


@pytest.mark.parametrize("cached,expected", [(0, 0), (1, 0), (2, 12)])
def test_eight_stop_budget_is_shared_by_both_orders(monkeypatch, cached, expected):
    day = day_at((0, 6, 5, 4, 3, 2, 1, 7))
    prime(day, cached)
    calls = routes(monkeypatch, {})
    preview = compare(day, list("bcdefg"))
    assert len(calls) == len(set(calls)) == preview["checks"] == expected
    assert preview["status"] == ("budget" if not expected else "improved")


def test_timeout_counts_failed_leg_and_stops_dispatch(monkeypatch):
    day = day_at()
    now = [0]
    calls = routes(monkeypatch)
    query = day_routes.query_route
    async def advancing(*args):
        now[0] += 10
        return await query(*args)
    monkeypatch.setattr(day_routes, "monotonic", lambda: now[0])
    monkeypatch.setattr(day_routes, "query_route", advancing)
    limits = []
    timeout = asyncio.timeout
    def record_timeout(limit):
        limits.append(limit)
        return timeout(limit)
    monkeypatch.setattr(day_routes.asyncio, "timeout", record_timeout)
    expired = compare(day)
    assert expired["status"] == "budget" and expired["checks"] == len(calls) == 3 and limits == [12, 12, 10]
    async def hanging(*args):
        await asyncio.Event().wait()
    monkeypatch.setattr(day_routes, "query_route", hanging)
    monkeypatch.setattr(day_routes, "ROUTE_CHECK_SECONDS", .01)
    partial = compare(day)
    assert partial["status"] == "budget" and partial["checks"] == 1 and "saved_minutes" not in partial


def test_cached_evidence_expiring_during_other_queries_has_no_total(monkeypatch):
    day = day_at()
    prime(day)
    calls = routes(monkeypatch)
    fresh = day_routes.route_fresh
    monkeypatch.setattr(day_routes, "route_fresh", lambda route: fresh(route) and not (calls and route["toPlaceId"] == "baidu:b" and route["fromPlaceId"] == "baidu:a"))
    preview = compare(day)
    assert preview["status"] == "unknown" and "过期" in preview["message"] and "saved_minutes" not in preview


def test_eligibility_and_tied_candidate_skip_all_queries(monkeypatch):
    calls = routes(monkeypatch)
    day = day_at((0, 1, 1, 3))
    assert compare(day)["status"] == "same_order"
    for ids in (["a", "b"], ["b", "d"], ["b", "b"], ["b", "another-day"], ["b"]):
        with pytest.raises(ValueError):
            compare(day, ids)
    for edit in ({"fixedStart": True}, {"incomingTransportOverride": {"mode": "walking"}},
                 {"incomingRoute": {"selection": "user", "queriedAt": "2020-01-01T00:00:00Z"}}):
        locked = deepcopy(day)
        locked["activities"][1].update(edit)
        with pytest.raises(ValueError):
            compare(locked)
    assert calls == []


def test_backend_rejects_ineligible_days_and_busy_or_stale_sessions(app, monkeypatch):
    calls = routes(monkeypatch)
    with TestClient(app) as client:
        day = day_at()
        del day["activities"][1]["place"]["sourceLocation"]
        doc = saved_day(client, day)
        assert post(client, doc, "routes/day-preview", day=1, activity_ids=SELECTED).status_code == 422
        assert post(client, doc, "routes/day-preview", day=2, activity_ids=SELECTED).status_code == 422
        busy = app.state.store.mutate(UUID(doc["id"]), lambda data: data.update(agentPending=True)).model_dump(mode="json")
        for snapshot, code in ((doc, "revision_conflict"), (busy, "trip_busy")):
            response = post(client, snapshot, "routes/day-preview", day=1, activity_ids=SELECTED)
            assert response.status_code == 409 and response.json()["detail"]["code"] == code
    assert calls == []


@pytest.mark.parametrize("change,code", [("revision", "revision_conflict"), ("tools", "route_config_changed")])
def test_racing_changes_stop_queries_and_do_not_return_stale_preview(app, monkeypatch, change, code):
    with TestClient(app) as client:
        doc = saved_day(client, day_at())
        calls = []
        async def query(tools, origin, target, mode, city):
            calls.append(target["id"])
            if change == "revision":
                app.state.store.mutate(UUID(doc["id"]), lambda data: data.update(selectedDay=0))
            else:
                app.state.agents.tools = object()
            return verified(origin, target, 10)
        monkeypatch.setattr(day_routes, "query_route", query)
        response = post(client, doc, "routes/day-preview", day=1, activity_ids=SELECTED)
        assert response.status_code == 409 and response.json()["detail"]["code"] == code and len(calls) == 1


@pytest.mark.parametrize("between", [False, True])
def test_disconnect_cancels_work_without_writing_or_starting_later_legs(app, monkeypatch, between):
    with TestClient(app) as client:
        doc = saved_day(client, day_at())
        path = app.state.store._path(UUID(doc["id"]))
        raw = path.read_bytes()
        async def scenario():
            messages = asyncio.Queue()
            calls, cancelled = [], []
            async def query(tools, origin, target, mode, city):
                calls.append(target["id"])
                messages.put_nowait({"type": "http.disconnect"})
                if between:
                    return verified(origin, target, 10)
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.append(True)
            monkeypatch.setattr(day_routes, "query_route", query)
            payload = json.dumps({"expected_revision": doc["revision"], "activity_ids": SELECTED, "day": 1}).encode()
            messages.put_nowait({"type": "http.request", "body": payload})
            scope = {"type": "http", "method": "POST", "path": f"/api/conversations/{doc['id']}/trip/routes/day-preview",
                     "headers": [(b"authorization", AUTH["Authorization"].encode()), (b"content-type", b"application/json")],
                     "scheme": "http", "query_string": b"", "http_version": "1.1"}
            async def send(event):
                pass
            await asyncio.wait_for(app(scope, messages.get, send), 2)
            assert calls == ["baidu:b"] and bool(cancelled) != between
        asyncio.run(scenario())
        assert path.read_bytes() == raw


def preview_option(client, doc, selected=SELECTED, request_id=None):
    query = f"?request_id={request_id}" if request_id else ""
    return post(client, doc, "routes/day-preview" + query, day=1, activity_ids=selected)


def select_option(client, doc, option, **extra):
    return post(client, doc, "routes/day-select", option_id=option, **extra)


def assert_formal_exports(client, doc, optimized):
    markdown = export(client, doc).json()
    pdf = export(client, doc, format="pdf").json()
    assert markdown["revision"] == pdf["revision"] == doc["revision"]
    second, third = ("c", "b") if optimized else ("b", "c")
    for text in (compact(markdown["markdown"].replace(r"\:", ":")), compact(plain_text(read_pdf(pdf)))):
        assert text.index("10:00·固定地点" + second) < text.index("11:00·固定地点" + third)
        assert ("草稿备注" in text) == optimized and "候选草稿备注" not in text
        assert "本段指定公共交通" in text and "用户选用方案" in text


@pytest.mark.parametrize("action", ["apply", "discard"])
def test_confirm_changes_only_day_draft_then_apply_or_discard(app, monkeypatch, tmp_path, action):
    calls = routes(monkeypatch)
    def no_new_routes(*args):
        pytest.fail("fresh confirmed routes must be reused on apply")
    monkeypatch.setattr(trip_api, "query_route", no_new_routes)
    first = day_at()
    prime(first)
    first["activities"][0]["cost"] = {"amountFen": 0, "currency": "CNY", "source": "user"}
    with TestClient(app) as client:
        doc = saved_day(client, first)
        def setup(data):
            second = day_at()
            second["day"] = 2
            second["activities"] = second["activities"][:2]
            a, b = second["activities"]
            a["id"], b["id"] = "another-a", "another-b"
            b["description"] = "第二天同一地点的独立备注"
            b["incomingTransportOverride"] = {"day": 2, "fromActivityId": a["id"], "mode": "transit"}
            b["incomingRoute"] = {**verified(a["place"], b["place"], 10, "transit"), "selection": "user"}
            data["days"].append(second)
            data["draft"].append(deepcopy(second))
            _, b, _, d = data["draft"][0]["activities"]
            b.update(description="草稿备注", cost={"amountFen": 1234, "currency": "CNY", "source": "user"})
            d.update(fixedStart=True, time="12:07")
            pool = as_candidate(activity("pending", "09:00"), "杭州")
            data.update(candidates=[pool], draftCandidates=[{**pool, "description": "候选草稿备注"}],
                        draftTrip=deepcopy(META), favorites=["b", "another-b", "pending"])
        doc = app.state.store.mutate(UUID(doc["id"]), setup).model_dump(mode="json")
        preview = preview_option(client, doc).json()
        assert preview["saved_minutes"] == 25 and len(calls) == 3
        result = select_option(client, doc, preview["option_id"])
        assert result.status_code == 200, result.text
        saved = result.json()
        assert saved["revision"] == doc["revision"] + 1
        expected = deepcopy(doc["data"])
        visits = {item["id"]: item for item in expected["draft"][0]["activities"]}
        ordered = []
        for stop in preview["candidate"]["stops"]:
            item = visits[stop["id"]]
            item["time"] = stop["start"]
            if stop["incoming"]:
                item["incomingRoute"] = stop["incoming"]
            ordered.append(item)
        expected["draft"][0]["activities"] = ordered
        assert saved["data"] == expected
        assert select_option(client, saved, preview["option_id"]).status_code == 409
    with TestClient(create_app(tmp_path, "trip-api-fixture")) as client:
        assert client.get(f"/api/conversations/{saved['id']}", headers=AUTH).json() == saved
        assert_formal_exports(client, saved, optimized=False)
        completed = post(client, saved, action)
        assert completed.status_code == 200, completed.text
        final = completed.json()
        assert final["data"]["draft"] is final["data"]["draftCandidates"] is None
        assert final["data"]["favorites"] == doc["data"]["favorites"]
        if action == "apply":
            assert final["data"]["days"] == expected["draft"] and final["data"]["candidates"] == expected["draftCandidates"]
            for key in ("days", "trip", "candidates"):
                assert final["data"]["previousTrip"][key] == doc["data"][key]
            assert_formal_exports(client, final, optimized=True)
            restored = post(client, final, "restore").json()
            assert restored["data"]["days"] == doc["data"]["days"] and restored["data"]["candidates"] == doc["data"]["candidates"]
            assert restored["data"]["favorites"] == doc["data"]["favorites"]
            assert_formal_exports(client, restored, optimized=False)
        else:
            assert final["data"]["days"] == doc["data"]["days"] and final["data"]["candidates"] == doc["data"]["candidates"]
        assert len(calls) == 3


@pytest.mark.parametrize("change", ["five_minutes", "config", "original_evidence", "candidate_evidence", "place", "fixed", "revision", "restart"])
def test_confirm_refuses_expired_or_changed_inputs_without_writing(app, monkeypatch, tmp_path, change):
    calls = routes(monkeypatch)
    day = day_at()
    prime(day)
    with TestClient(app) as client:
        doc = saved_day(client, day)
        token = preview_option(client, doc).json()["option_id"]
        path = app.state.store._path(UUID(doc["id"]))
        if change == "five_minutes":
            old = trip_api.monotonic()
            monkeypatch.setattr(trip_api, "monotonic", lambda: old + 301)
        elif change == "config":
            app.state.agents.tools = object()
        elif change.endswith("_evidence"):
            pair = ("baidu:a", "baidu:b") if change == "original_evidence" else ("baidu:c", "baidu:b")
            fresh = day_routes.route_fresh
            monkeypatch.setattr(day_routes, "route_fresh", lambda r: (r["fromPlaceId"], r["toPlaceId"]) != pair and fresh(r))
        elif change in ("place", "fixed"):
            disk = json.loads(path.read_bytes())
            visit = disk["data"]["draft"][0]["activities"][1]
            if change == "place":
                visit["place"]["sourceLocation"]["longitude"] += .001
            else:
                visit["fixedStart"] = True
            path.write_text(json.dumps(disk, ensure_ascii=False), encoding="utf-8")
        elif change == "revision":
            newer = app.state.store.mutate(UUID(doc["id"]), lambda data: data.update(selectedDay=0)).model_dump(mode="json")
            assert select_option(client, doc, token).json()["detail"]["code"] == "revision_conflict"
            doc = newer
        raw = path.read_bytes()
        if change == "restart":
            with TestClient(create_app(tmp_path, "trip-api-fixture")) as restarted:
                rejected = select_option(restarted, doc, token)
        else:
            rejected = select_option(client, doc, token)
        assert rejected.status_code == 409 and rejected.json()["detail"]["code"] == "day_preview_expired"
        assert path.read_bytes() == raw and len(calls) == 3


def test_only_latest_improvement_can_be_confirmed_and_failed_disk_write_is_retryable(app, monkeypatch):
    calls = routes(monkeypatch)
    day = day_at()
    prime(day)
    with TestClient(app) as client:
        doc = saved_day(client, day)
        other = saved_day(client, day)
        old_id, new_id = uuid4(), uuid4()
        old = preview_option(client, doc, request_id=old_id).json()["option_id"]
        token = preview_option(client, doc, request_id=new_id).json()["option_id"]
        assert token != old and select_option(client, doc, old).status_code == 409
        post(client, doc, f"routes/day-cancel?request_id={old_id}")
        assert select_option(client, other, token).status_code == 409
        assert select_option(client, doc, token, activities=[], saved_minutes=100).status_code == 422
        count = len(calls)
        path = app.state.store._path(UUID(doc["id"]))
        raw = path.read_bytes()
        write = app.state.store._atomic_replace
        def fail(target, content):
            if target == path:
                raise OSError("fixture disk failure")
            return write(target, content)
        with monkeypatch.context() as patch:
            patch.setattr(app.state.store, "_atomic_replace", fail)
            response = select_option(client, doc, token)
            assert response.status_code == 503 and response.json()["detail"]["code"] == "save_failed"
            assert path.read_bytes() == raw
        assert select_option(client, doc, token).json()["revision"] == doc["revision"] + 1 and len(calls) == count


@pytest.mark.parametrize("duration,status", [(40, "equal"), (45, "slower"), (190, "conflict"), (None, "unknown")])
def test_non_improving_or_unverified_preview_retires_previous_option(app, monkeypatch, duration, status):
    routes(monkeypatch)
    day = day_at()
    prime(day)
    with TestClient(app) as client:
        doc = saved_day(client, day)
        old = preview_option(client, doc).json()["option_id"]
        routes(monkeypatch, {**TIMES, "cb": duration})
        latest = preview_option(client, doc).json()
        assert latest["status"] == status and "option_id" not in latest
        assert select_option(client, doc, old).status_code == 409


@pytest.mark.parametrize("cancel", [False, True])
def test_late_preview_cannot_issue_option_and_concurrent_confirm_writes_once(app, monkeypatch, cancel):
    day = day_at()
    prime(day)
    with TestClient(app) as client:
        doc = saved_day(client, day)
        async def scenario():
            entered = asyncio.Event()
            monkeypatch.setattr(day_routes, "ROUTE_CHECK_SECONDS", 2)
            async def catalog(request):
                assert request.url.path == "/v1/tools"
                if not entered.is_set():
                    entered.set()
                    await asyncio.Future()
                # Both windows have the same leg budget. A fresh catalog still takes time to return.
                await asyncio.sleep(0.25)
                return httpx.Response(200, json={"providers": [], "tools": []})
            app.state.agents.tools = SharedTools("http://127.0.0.1", transport=httpx.MockTransport(catalog))
            async def delayed(tools, a, b, mode, city):
                await tools.list_tools()
                return verified(a, b, TIMES[a["id"][-1] + b["id"][-1]])
            monkeypatch.setattr(day_routes, "query_route", delayed)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", headers=AUTH) as api:
                base = f"/api/conversations/{doc['id']}/trip/routes/"
                body = {"expected_revision": doc["revision"], "day": 1, "activity_ids": SELECTED}
                identity = uuid4()
                slow = asyncio.create_task(api.post(base + f"day-preview?request_id={identity}", json=body))
                await asyncio.wait_for(entered.wait(), 2)
                if cancel:
                    await api.post(base + f"day-cancel?request_id={identity}", json={"expected_revision": doc["revision"]})
                else:
                    latest = (await api.post(base + "day-preview", json=body)).json()
                    assert latest["status"] == "improved", latest
                stale = await asyncio.wait_for(slow, 1)
                assert stale.status_code == 409 and "option_id" not in stale.json()
                if not cancel:
                    choice = {"expected_revision": doc["revision"], "option_id": latest["option_id"]}
                    writes = await asyncio.gather(*(api.post(base + "day-select", json=choice) for _ in range(2)))
                    assert sorted(r.status_code for r in writes) == [200, 409]
        asyncio.run(scenario())
        assert app.state.store.get(UUID(doc["id"])).revision == doc["revision"] + int(not cancel)
