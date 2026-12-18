from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

from fastapi.testclient import TestClient
import pytest

from supertravel_server.agent_service import SendMessage
from supertravel_server.app import create_app
from supertravel_server.mcp_client import ToolError
from .test_place_selection import search, select, token
from .test_trip_api import AUTH, app, chat_trip, create, save
from .test_trip_mutations import move, post, read
from .test_trip_routes import RouteMaps
from .test_trip_transport import setup_document


class HotelMaps(RouteMaps):
    async def call_tool(self, name, arguments):
        if name == "baidu_map_directions":
            return await super().call_tool(name, arguments)
        self.calls.append((name, arguments))
        if name == "amap_maps_text_search":
            if self.error:
                raise self.error
            return {"structuredContent": {"pois": [{"id": "h", "name": "湖畔酒店", "location": "120.16,30.26"}]}}
        return {"structuredContent": {"results": [
            {"uid": "hotel", "name": "湖畔酒店", "address": "测试路 1 号", "city": "杭州市", "location": {"lat": 30.26, "lng": 120.16}},
            {"uid": "other", "name": "测试民宿", "city": "杭州市", "location": {"lat": 30.27, "lng": 120.17}},
        ]}}


def choose(client, doc, index=0, **fields):
    items = search(client, doc, query="湖畔酒店", category="住宿").json()["results"]
    response = post(client, doc, "lodging", selection_id=items[index]["selection_id"], **fields)
    assert response.status_code == 200, response.text
    return response.json()


def test_lodging_draft_apply_cost_only_restart_remove_and_restore(app, tmp_path):
    tools = app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        original = setup_document(client)
        chosen = choose(client, original, nightly_cost_fen=39950)
        assert tools.calls == [("baidu_map_search_places", {"query": "湖畔酒店", "region": "杭州"})]
        assert chosen["data"]["draftTrip"]["lodging"]["nightlyCost"] == {"amountFen": 39950, "currency": "CNY", "source": "user"}
        for key in ("trip", "days", "draft", "draftCandidates", "favorites", "previousTrip"):
            assert chosen["data"][key] == original["data"][key]
        saved = post(client, chosen, "apply").json()
        lodging = saved["data"]["trip"]["lodging"]
        assert lodging["place"]["id"] == "baidu:hotel" and set(lodging["routes"]) == {"1", "2"}
        assert lodging["routes"]["1"]["return"]["fromPlaceId"] == "baidu:c"
        assert lodging["routes"]["2"]["departure"]["toPlaceId"] == "baidu:d"
        assert [args["destination"] for _, args in tools.calls[1:]] == ["30.260000,120.160000", "30.250000,120.150000"]
        assert "lodging" not in saved["data"]["previousTrip"]["trip"]
        free = post(client, saved, "lodging", nightly_cost_fen=0).json()
        assert post(client, free, "lodging", nightly_cost_fen=0).json() == free
        assert post(client, saved, "lodging", remove=True).status_code == 409
        priced = post(client, free, "apply").json()
        assert priced["data"]["trip"]["lodging"]["nightlyCost"]["amountFen"] == 0
        assert len(tools.calls) == 3
        blank = post(client, priced, "lodging", nightly_cost_fen=None).json()
        assert "nightlyCost" not in blank["data"]["draftTrip"]["lodging"]
        legacy = deepcopy(blank["data"])
        for meta in (legacy["trip"], legacy["previousTrip"]["trip"], legacy["draftTrip"]):
            del meta["lodging"]
        kept = save(client, blank, legacy).json()
        assert kept["data"] == blank["data"]
    with TestClient(create_app(tmp_path, "trip-api-fixture")) as client:
        assert client.get("/api/conversations/" + kept["id"], headers=AUTH).json() == kept
        discarded = post(client, kept, "discard").json()
        removed = post(client, post(client, discarded, "lodging", remove=True).json(), "apply").json()
        assert "lodging" not in removed["data"]["trip"]
        restored = post(client, removed, "restore").json()
        assert restored["data"]["trip"]["lodging"] == priced["data"]["trip"]["lodging"]


def test_selection_requires_a_multi_day_trip_and_current_lodging_lookup(app):
    tools = app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        single = create(client)
        assert search(client, single, category="住宿").status_code == 422
        assert post(client, single, "lodging", selection_id="bogus").status_code == 422 and not tools.calls
        doc = setup_document(client)
        assert post(client, doc, "lodging", selection_id=token(client, doc)).status_code == 409
        key = search(client, doc, query="西湖", category="住宿").json()["results"][0]["selection_id"]
        assert tools.calls[-1][1]["query"] == "西湖 酒店"
        assert select(client, doc, key).status_code == 409
        for rate in (-1, True, "10", 1.5, 100000001):
            assert post(client, doc, "lodging", selection_id=key, nightly_cost_fen=rate).status_code == 422
        assert read(app, doc) == doc
        newer = save(client, doc, doc["data"]).json()
        assert post(client, newer, "lodging", selection_id=key).status_code == 409
        chosen = choose(client, newer, nightly_cost_fen=1)
        results = search(client, chosen, category="住宿").json()["results"]
        assert [item["is_current"] for item in results] == [True, False]
        assert [item["place_id"] for item in results] == ["baidu:hotel", "baidu:other"]
        assert post(client, chosen, "lodging", selection_id=results[0]["selection_id"]).json() == chosen
        for patch in ({"place": chosen["data"]["days"][0]["activities"][0]["place"]},
                      {"nightlyCost": {"amountFen": True, "currency": "CNY", "source": "user"}}, {"routes": {}}):
            forged = deepcopy(chosen["data"])
            forged["draftTrip"]["lodging"].update(patch)
            assert save(client, chosen, forged).status_code == 422
        switched = choose(client, chosen, 1)
        assert set(switched["data"]["draftTrip"]["lodging"]) == {"place"}


def test_rate_change_rechecks_expired_transfer_before_applying(app):
    tools = app.state.agents.tools = HotelMaps()
    route = tools.route_result["structuredContent"]["result"]["routes"][0]
    with TestClient(app) as client:
        doc = setup_document(client)
        doc["data"]["draft"][0]["activities"][-1]["time"] = "22:45"
        route["duration"] = 600
        saved = post(client, choose(client, save(client, doc, doc["data"]).json()), "apply").json()

        def expire(data):
            data["trip"]["lodging"]["routes"]["1"]["return"]["queriedAt"] = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat()
        old = app.state.store.mutate(UUID(saved["id"]), expire).model_dump(mode="json")
        draft = post(client, old, "lodging", nightly_cost_fen=22000).json()
        tools.calls.clear()
        route["duration"] = 1800
        failure = post(client, draft, "apply")
        assert failure.status_code == 422 and failure.json()["detail"]["code"] == "trip_transfer_conflict"
        assert "还差 15 分钟" in failure.json()["detail"]["message"]
        assert len(tools.calls) == 1 and read(app, draft) == draft


def test_recheck_only_moved_boundaries_and_changed_mode(app):
    tools = app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        saved = post(client, choose(client, setup_document(client)), "apply").json()
        draft = post(client, saved, "lodging", nightly_cost_fen=1000).json()
        moved = move(client, draft, activity_id="c", target_day=2, target_index=1, time="15:00").json()
        assert set(moved["data"]["draftTrip"]["lodging"]["routes"]) == {"2"}
        assert moved["data"]["trip"] == saved["data"]["trip"]
        applied = post(client, moved, "apply").json()
        assert len(tools.calls) == 5  # new d → c and b → hotel, unchanged hotel → d
        assert applied["data"]["trip"]["lodging"]["routes"]["1"]["return"]["fromPlaceId"] == "baidu:b"
        switched = post(client, applied, "transport", mode="driving").json()
        assert not switched["data"]["draftTrip"]["lodging"]["routes"]
        tools.error = ToolError("tool_quota", False, "sensitive")
        result = post(client, switched, "apply").json()
        route = result["data"]["trip"]["lodging"]["routes"]["2"]["departure"]
        assert route["mode"] == "driving" and route["status"] == "unknown" and "durationMinutes" not in route
        assert "sensitive" not in str(result)


def test_lodging_search_uses_the_provider_of_the_actual_overnight_stops(app):
    tools = app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        doc = setup_document(client)
        def mixed(data):
            for day in data["draft"]:
                place = day["activities"][-1]["place"]
                place.update(provider="amap", id=place["id"].replace("baidu:", "amap:"))
                place["sourceLocation"]["coordinateSystem"] = "gcj02"
        doc = app.state.store.mutate(UUID(doc["id"]), mixed).model_dump(mode="json")
        chosen = choose(client, doc)
        assert tools.calls == [("amap_maps_text_search", {"keywords": "湖畔酒店", "city": "杭州"})]
        assert chosen["data"]["draftTrip"]["lodging"]["place"]["id"] == "amap:h"
        tools.error = ToolError("tool_rate_limit", False, "高德限流")
        fallback = choose(client, chosen)
        assert [name for name, _ in tools.calls[1:]] == ["amap_maps_text_search", "baidu_map_search_places"]
        assert fallback["data"]["draftTrip"]["lodging"]["place"]["id"] == "baidu:hotel"


def test_lodging_search_falls_back_when_overnight_provider_is_unavailable(app):
    tools = app.state.agents.tools = HotelMaps()
    tools.names = ["amap_maps_text_search"]
    with TestClient(app) as client:
        chosen = choose(client, setup_document(client))
        assert chosen["data"]["draftTrip"]["lodging"]["place"]["provider"] == "amap"
        assert tools.calls == [("amap_maps_text_search", {"keywords": "湖畔酒店", "city": "杭州"})]


def test_same_place_and_empty_day_need_no_lodging_route(app):
    tools = app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        doc = choose(client, setup_document(client))
        same = select(client, doc, token(client, doc), day=2, activity_id="d", time="10:00").json()
        moved = move(client, same, activity_id="d", target_day=1, target_index=3, time="16:00").json()
        saved = post(client, moved, "apply").json()
        assert saved["data"]["trip"]["lodging"]["routes"] == {}
        assert len(tools.calls) == 3  # two searches and the new c → d activity leg


def test_relocated_stop_invalidates_the_old_route_even_with_same_poi_id(app):
    tools = app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        saved = post(client, choose(client, setup_document(client)), "apply").json()
        draft = post(client, saved, "lodging", nightly_cost_fen=1000).json()
        assert post(client, draft, "activities/delete-preview", activity_id="d").json()["affected_routes"] == 1
        def relocate(data):
            data["draft"][1]["activities"][0]["place"]["sourceLocation"]["latitude"] = 30.3
        changed = app.state.store.mutate(UUID(saved["id"]), relocate).model_dump(mode="json")
        assert post(client, changed, "apply").status_code == 200
        assert len(tools.calls) == 4 and tools.calls[-1][1]["destination"] == "30.300000,120.150000"


@pytest.mark.parametrize(("day", "time", "activity"), [(0, "23:00", "c"), (1, "00:00", "d")])
def test_overnight_transfer_conflict_keeps_draft_and_formal(app, day, time, activity):
    app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        original = setup_document(client)
        original["data"]["draft"][day]["activities"][-1]["time"] = time
        chosen = choose(client, save(client, original, original["data"]).json())
        failure = post(client, chosen, "apply")
        assert failure.status_code == 422 and failure.json()["detail"]["activity_id"] == activity
        assert "还差 13 分钟" in failure.json()["detail"]["message"]
        assert "跨日" in failure.json()["detail"]["message"] and read(app, chosen) == chosen


def test_lodging_and_other_transfers_share_one_limit(app):
    tools = app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        saved = post(client, choose(client, setup_document(client, full=True)), "apply").json()
        routes = saved["data"]["trip"]["lodging"]["routes"]
        assert sum(name == "baidu_map_directions" for name, _ in tools.calls) == 12
        assert len(routes) == 7 and set(routes["4"]) == {"departure", "return"}
        assert all(route["status"] == "unknown" and "12 次" in route["reason"] for pair in routes.values() for route in pair.values())


@pytest.mark.parametrize(("city", "count", "keep"), [("杭州市", 2, True), ("杭州", 1, False), ("成都", 2, False)])
def test_chat_respects_current_lodging_only_in_same_city_multi_day_trip(app, city, count, keep):
    app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        doc = choose(client, setup_document(client))
        result = {"days": doc["data"]["days"][:count], "trip": {**doc["data"]["trip"], "destination": city}}
        client.portal.call(app.state.agents.session(UUID(doc["id"])).on_state,
                           {"run_id": "chat", "status": "completed", "trip_result": result})
        data = read(app, doc)["data"]
        assert data["draftTrip"].get("lodging") == (doc["data"]["draftTrip"]["lodging"] if keep else None)
        assert data["trip"] == doc["data"]["trip"]


@pytest.mark.parametrize("lodging_routes, expected", [("fresh", 1), ("expired", 3), ("missing", 3)])
def test_chat_counts_the_same_pending_transfers_as_apply(app, lodging_routes, expected):
    from .test_trip_identity import submission
    from .test_trips import FakeModel, reply, trip_route

    tools = app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        saved = post(client, choose(client, setup_document(client)), "apply").json()
        def expire(data):
            old = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat()
            data["days"][0]["activities"][1]["incomingRoute"]["queriedAt"] = old
            stay = data["trip"]["lodging"]
            if lodging_routes == "missing":
                stay.pop("routes")
            elif lodging_routes == "expired":
                for routes in stay["routes"].values():
                    for leg in routes.values():
                        leg["queriedAt"] = old
        doc = app.state.store.mutate(UUID(saved["id"]), expire).model_dump(mode="json")
        plan = submission(doc["data"], identifiers=True)
        plan["days"][1]["activities"][0]["time"] = "10:30"
        model = FakeModel([trip_route(days=2)], lambda _: reply(name="submit_trip", arguments=plan))
        tools.calls.clear()
        draft = chat_trip(client, doc, model, "把第二天第一站改到10:30")
        message = draft["data"]["messages"][-1]["content"]
        assert message == draft["data"]["agent"]["content"] == app.state.agents.session(UUID(doc["id"])).snapshot()["content"]
        assert f"还有 {expected} 段接驳耗时待确认" in message and not tools.calls
        assert post(client, draft, "apply").status_code == 200
        assert len(tools.calls) == expected


def test_chat_omits_lodging_coordinates_and_routes(app):
    agents = app.state.agents
    agents.tools = HotelMaps()
    with TestClient(app) as client:
        draft = choose(client, setup_document(client), nightly_cost_fen=123)
        saved = post(client, draft, "apply").json()
        identifier = UUID(saved["id"])
        session = agents.session(identifier)
        session.chat = AsyncMock(return_value={})
        client.portal.call(agents._turn, identifier, SendMessage(message_id=uuid4(), content="调整时间"), session, [], None)
        lodging = session.chat.await_args.kwargs["trip_context"]["trip"]["lodging"]
        assert set(lodging) == {"place", "nightlyCost"} and set(lodging["place"]) == {"name", "address"}
        assert read(app, saved) == saved


def test_corrupt_lodging_rate_restores_the_previous_draft(app):
    app.state.agents.tools = HotelMaps()
    with TestClient(app) as client:
        draft = choose(client, setup_document(client), nightly_cost_fen=123)
        saved = post(client, draft, "apply").json()
        saved["data"]["trip"]["lodging"]["nightlyCost"]["amountFen"] = -1
        (app.state.store.conversations / (saved["id"] + ".json")).write_bytes(json.dumps(saved).encode())
        option, = client.get("/api/conversations/recovery", headers=AUTH).json()
        assert option["id"] == saved["id"] and option["token"]
        restored = client.post(f"/api/conversations/{saved['id']}/recover", headers=AUTH, json={"token": option["token"]})
        assert restored.json()["data"] == draft["data"]
