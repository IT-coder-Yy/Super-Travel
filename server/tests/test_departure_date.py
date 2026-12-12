import asyncio
import json
from copy import deepcopy
from unittest.mock import AsyncMock
from uuid import UUID

from fastapi.testclient import TestClient
import pytest

from supertravel_server import trip_api
from supertravel_server.trip_routes import unknown_route
from .test_candidate_agents import saved_conversation
from .test_route_options import OptionsTools, select
from .test_trip_api import AUTH, app, save
from .test_trip_mutations import document, post
from .test_trip_transport import setup_document


def draft_with_date(doc, value):
    data = deepcopy(doc["data"])
    data["draft"] = deepcopy(data["days"])
    data["draftTrip"] = {**data["trip"], "departureDate": value}
    return data


def test_legacy_file_date_validation_and_offline_apply(app, monkeypatch):
    query = AsyncMock(side_effect=lambda tools, origin, target, mode, city: unknown_route(origin, target, mode))
    monkeypatch.setattr(trip_api, "query_route", query)
    def legacy_snapshots(data):
        stop = data["days"][0]["activities"][1]
        stop.pop("incomingRoute")
        stop["fixedStart"] = True
        data["previousTrip"] = {"days": deepcopy(data["days"]), "trip": deepcopy(data["trip"]), "candidates": []}

    with TestClient(app) as client:
        doc = document(client, change=legacy_snapshots)
        path = app.state.store.conversations / (doc["id"] + ".json")
        before = path.read_bytes()
        assert client.get(f"/api/conversations/{doc['id']}", headers=AUTH).json() == doc
        for invalid in ("2027-02-29", "0000-01-01", "2028-2-29", "20280229", " 2028-02-29", "", 20280229):
            assert save(client, doc, draft_with_date(doc, invalid)).status_code == 422
        forged = draft_with_date(doc, "2028-02-29")
        forged["draftTrip"]["generatedAt"] = "2000-01-01T00:00:00Z"
        assert save(client, doc, forged).status_code == 422
        assert path.read_bytes() == before

        saved = save(client, doc, draft_with_date(doc, "2028-02-29")).json()
        applied = post(client, saved, "apply").json()
        assert applied["data"]["trip"] == {**doc["data"]["trip"], "departureDate": "2028-02-29"}
        assert applied["data"]["days"] == doc["data"]["days"]
        assert applied["data"]["previousTrip"]["trip"] == doc["data"]["trip"]
        query.assert_not_awaited()

        mixed = draft_with_date(applied, "2028-03-05")
        mixed["draft"][0]["activities"][0]["time"] = "08:30"
        saved = save(client, applied, mixed).json()
        assert post(client, saved, "apply").status_code == 200
        assert query.await_count == 1


@pytest.mark.parametrize("snapshot", ["trip", "draftTrip", "previousTrip"])
def test_bad_date_in_saved_snapshot_can_be_recovered(app, snapshot):
    with TestClient(app) as client:
        original = document(client)
        applied = post(client, save(client, original, draft_with_date(original, "2028-02-29")).json(), "apply").json()
        saved = save(client, applied, draft_with_date(applied, "2028-03-01")).json()
        data = saved["data"]
        meta = data[snapshot]["trip"] if snapshot == "previousTrip" else data[snapshot]
        meta["departureDate"] = "2027-02-29"
        store = app.state.store
        path = store.conversations / (saved["id"] + ".json")
        damaged = json.dumps(saved).encode()
        path.write_bytes(damaged)
        url = f"/api/conversations/{saved['id']}"
        assert client.get(url, headers=AUTH).status_code == 503
        option, = client.get("/api/conversations/recovery", headers=AUTH).json()
        assert option["id"] == saved["id"] and option["token"]
        restored = client.post(url + "/recover", headers=AUTH, json={"token": option["token"]})
        assert restored.json()["data"] == applied["data"]
        assert next((store.root / "recovered-originals").glob("*.json")).read_bytes() == damaged


def test_legacy_put_keeps_each_snapshot_date_and_explicit_clear(app):
    with TestClient(app) as client:
        doc = document(client, change=lambda data: data["trip"].update(departureDate="2028-02-28"))
        applied = post(client, save(client, doc, draft_with_date(doc, "2028-02-29")).json(), "apply").json()
        saved = save(client, applied, draft_with_date(applied, "2028-03-01")).json()
        legacy = deepcopy(saved["data"])
        for meta in (legacy["trip"], legacy["draftTrip"], legacy["previousTrip"]["trip"]):
            del meta["departureDate"]
        carried = save(client, saved, legacy).json()
        assert carried["data"] == saved["data"]
        del legacy["draftTrip"]
        carried = save(client, carried, legacy).json()
        assert carried["data"] == saved["data"]
        legacy["trip"]["departureDate"] = "2028-04-01"
        assert save(client, carried, legacy).status_code == 422
        cleared = save(client, carried, draft_with_date(carried, None)).json()
        assert post(client, carried, "apply").status_code == 409
        discarded = post(client, cleared, "discard").json()
        assert discarded["data"]["trip"]["departureDate"] == "2028-02-29"
        cleared = save(client, discarded, draft_with_date(discarded, None)).json()
        applied = post(client, cleared, "apply").json()
        assert applied["data"]["trip"].get("departureDate") is None
        assert post(client, applied, "restore").json()["data"]["trip"]["departureDate"] == "2028-02-29"


def test_date_only_still_rejects_expired_user_route(app):
    tools = app.state.agents.tools = OptionsTools()
    with TestClient(app) as client:
        doc = post(client, select(client, setup_document(client, mode="transit")), "apply").json()
        def expire(data):
            data["days"][0]["activities"][1]["incomingRoute"]["queriedAt"] = "2000-01-01T00:00:00Z"
        doc = app.state.store.mutate(UUID(doc["id"]), expire).model_dump(mode="json")
        saved = save(client, doc, draft_with_date(doc, "2028-02-29")).json()
        calls_before = len(tools.calls)
        failure = post(client, saved, "apply")
        assert failure.status_code == 409 and failure.json()["detail"]["code"] == "route_selection_expired"
        assert client.get(f"/api/conversations/{doc['id']}", headers=AUTH).json() == saved
        assert len(tools.calls) == calls_before


@pytest.mark.parametrize(("destination", "expected"), [("杭州市", "2028-03-01"), ("成都", None)])
def test_chat_keeps_the_active_draft_date_only_in_the_same_city(app, destination, expected):
    identifier, trip, _ = saved_conversation(app, kind="draft")
    def set_dates(data):
        data["trip"]["departureDate"] = "2028-02-29"
        data["draftTrip"]["departureDate"] = "2028-03-01"
    app.state.store.mutate(identifier, set_dates)
    result = {**trip, "trip": {**trip["trip"], "destination": destination}}
    asyncio.run(app.state.agents.session(identifier).on_state({"run_id": "fixture", "status": "completed", "trip_result": result}))
    doc = app.state.store.get(identifier).model_dump(mode="json")
    data = doc["data"]
    assert data["trip"]["departureDate"] == "2028-02-29"
    assert data["draftTrip"].get("departureDate") == expected
    legacy = deepcopy(data)
    del legacy["draftTrip"]
    with TestClient(app) as client:
        assert save(client, doc, legacy).json()["data"]["draftTrip"] == data["draftTrip"]
