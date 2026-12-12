import asyncio
from copy import deepcopy
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

from fastapi.testclient import TestClient

from supertravel_server import trip_api
from .test_candidate_agents import saved_conversation
from .test_route_options import OptionsTools, select
from .test_trip_api import AUTH, app, create, save
from .test_trip_mutations import document, post
from .test_trip_transport import setup_document


def ticket(activity, name="门票", amount=7, unit="days", **rule):
    return {"id": str(uuid4()), "activityId": activity, "name": name,
            "reminder": {"enabled": True, "amount": amount, "unit": unit, **rule}}


def stage(client, doc, items):
    data = doc["data"]
    return save(client, doc, {**data, "draft": deepcopy(data.get("draft") or data["days"]), "draftBookingActions": items})


def test_multi_ticket_drafts_legacy_saves_retry_and_restore(app, monkeypatch):
    routes = AsyncMock()
    monkeypatch.setattr(trip_api, "refresh_routes", routes)
    with TestClient(app) as client:
        old = document(client, change=lambda data: data["days"][0]["activities"][0].update(fixedStart=True))
        path = app.state.store.conversations / (old["id"] + ".json")
        before = path.read_bytes()
        assert client.get(f"/api/conversations/{old['id']}", headers=AUTH).json() == old
        assert "bookingActions" not in old["data"] and path.read_bytes() == before
        tickets = [ticket("a", "入馆票", time="20:00"), ticket("a", "特展票", 5), ticket("b", "公园票", 3, "hours", enabled=False)]
        saved = stage(client, old, tickets).json()
        pending = saved["data"]["draftBookingActions"]
        assert [entry["visit"]["placeId"] for entry in pending] == ["baidu:a", "baidu:a", "baidu:b"]
        assert all(entry["visit"]["departureDate"] is None for entry in pending)
        assert not saved["data"].get("bookingActions")
        assert stage(client, old, tickets).status_code == 409
        retry = stage(client, saved, tickets).json()
        assert retry["data"]["draftBookingActions"] == pending
        legacy = deepcopy(retry["data"])
        del legacy["draftBookingActions"]
        carried = save(client, retry, legacy).json()
        assert carried["data"]["draftBookingActions"] == pending
        discarded = post(client, carried, "discard").json()
        assert not discarded["data"].get("draftBookingActions") and not discarded["data"].get("bookingActions")
        applied = post(client, stage(client, discarded, tickets).json(), "apply").json()
        assert applied["data"]["bookingActions"] == pending
        assert "bookingActions" not in applied["data"]["previousTrip"]
        assert not applied["data"].get("draftBookingActions")

        edit = {**tickets[0], "reminder": {**tickets[0]["reminder"], "enabled": False}}
        edited = stage(client, applied, [edit]).json()
        legacy = deepcopy(edited["data"])
        del legacy["bookingActions"], legacy["draftBookingActions"]
        carried = save(client, edited, legacy).json()
        assert carried["data"] == edited["data"]
        finished = post(client, carried, "apply").json()
        expected = [{**pending[0], **edit}, *pending[1:]]
        assert finished["data"]["bookingActions"] == expected
        assert post(client, finished, "restore").json()["data"]["bookingActions"] == expected
        routes.assert_not_awaited()


def test_invalid_rules_ids_and_untrusted_visits_do_not_write(app):
    with TestClient(app) as client:
        old = document(client)
        item = ticket("a")
        invalid_rules = [{"amount": n} for n in (0, -1, 1.5, True, "7", 2**53)]
        invalid_rules += [{"unit": "weeks"}, {"enabled": 1}, {"time": "24:00"}, {"unit": "hours", "time": "20:00"}]
        for patch in invalid_rules:
            assert stage(client, old, [{**item, "reminder": {**item["reminder"], **patch}}]).status_code == 422
        for patch in ({"id": ""}, {"name": "  "}, {"activityId": "gone"}, {"completedAt": "now"}):
            assert stage(client, old, [{**item, **patch}]).status_code == 422
        assert stage(client, old, [item, item]).status_code == 422
        example = create(client, real=False)
        assert stage(client, example, [item]).status_code == 422
        assert client.get(f"/api/conversations/{old['id']}", headers=AUTH).json() == old
        saved = stage(client, old, [item]).json()
        stored = saved["data"]["draftBookingActions"][0]
        assert stage(client, saved, [{**stored, "activityId": "b"}]).status_code == 422
        assert stage(client, saved, [{**stored, "visit": {**stored["visit"], "time": "23:00"}}]).status_code == 422
        assert stage(client, saved, []).status_code == 422
        assert save(client, saved, {**saved["data"], "bookingActions": [stored]}).status_code == 422
        assert client.get(f"/api/conversations/{saved['id']}", headers=AUTH).json() == saved
        discarded = {**saved["data"], "draft": None, "draftTrip": None, "draftCandidates": None}
        del discarded["draftBookingActions"]
        assert save(client, saved, discarded).status_code == 422
        explicit = save(client, saved, {**discarded, "draftBookingActions": []}).json()
        assert not explicit["data"].get("draftBookingActions") and not explicit["data"].get("bookingActions")


def test_first_date_only_fills_matching_visits_and_restore_keeps_originals(app, monkeypatch):
    monkeypatch.setattr(trip_api, "refresh_routes", AsyncMock())
    def repeat_venue(data):
        first = data["days"][0]["activities"][0]
        data["days"][1]["activities"][0].update(place=deepcopy(first["place"]), title=first["title"])

    with TestClient(app) as client:
        old = document(client, change=repeat_venue)
        items = [ticket("a"), ticket("d")]
        applied = post(client, stage(client, old, items).json(), "apply").json()
        data = applied["data"]
        days = deepcopy(data["days"])
        days[0]["activities"][0]["time"] = "08:30"
        saved = save(client, applied, {**data, "draft": days, "draftTrip": {**data["trip"], "departureDate": "2028-02-28"}}).json()
        dated = post(client, saved, "apply").json()
        visits = [item["visit"] for item in dated["data"]["bookingActions"]]
        assert visits[0]["placeId"] == visits[1]["placeId"]
        assert visits[0]["time"] == "09:00" and visits[0]["departureDate"] is None
        assert visits[1]["day"] == 2 and visits[1]["departureDate"] == "2028-02-28"
        restored = post(client, dated, "restore").json()
        assert restored["data"]["bookingActions"] == dated["data"]["bookingActions"]
        assert restored["data"]["trip"].get("departureDate") is None


def test_chat_replan_keeps_ticket_draft_and_original_visit(app):
    identifier, trip, _ = saved_conversation(app, kind="draft")
    doc = app.state.store.get(identifier).model_dump(mode="json")
    item = ticket(doc["data"]["draft"][0]["activities"][0]["id"])
    with TestClient(app) as client:
        saved = stage(client, doc, [item]).json()
    result = deepcopy(trip)
    result["days"][0]["activities"][0]["id"] = "another-visit"
    asyncio.run(app.state.agents.session(identifier).on_state({"run_id": "fixture", "status": "completed", "trip_result": result}))
    data = app.state.store.get(identifier).data
    assert data["draftBookingActions"] == saved["data"]["draftBookingActions"] and not data.get("bookingActions")


def test_ticket_only_apply_keeps_expired_transit_choice_and_draft(app):
    tools = app.state.agents.tools = OptionsTools()
    with TestClient(app) as client:
        original = post(client, select(client, setup_document(client, mode="transit")), "apply").json()
        def expire(data):
            data["days"][0]["activities"][1]["incomingRoute"]["queriedAt"] = "2000-01-01T00:00:00Z"
        doc = app.state.store.mutate(UUID(original["id"]), expire).model_dump(mode="json")
        saved = stage(client, doc, [ticket("b")]).json()
        count = len(tools.calls)
        result = post(client, saved, "apply")
        assert result.status_code == 409 and result.json()["detail"]["code"] == "route_selection_expired"
        assert len(tools.calls) == count
        assert client.get(f"/api/conversations/{doc['id']}", headers=AUTH).json() == saved


def test_failed_apply_preserves_draft_and_other_windows_revision(app, monkeypatch):
    def fail_write(*_):
        raise OSError("offline fixture")

    with TestClient(app) as client:
        old = document(client)
        saved = stage(client, old, [ticket("a")]).json()
        with monkeypatch.context() as failure:
            failure.setattr(app.state.store, "_atomic_replace", fail_write)
            assert post(client, saved, "apply").status_code == 503
        assert app.state.store.get(UUID(old["id"])).model_dump(mode="json") == saved
        assert post(client, saved, "apply").status_code == 200
        assert post(client, saved, "discard").status_code == 409
