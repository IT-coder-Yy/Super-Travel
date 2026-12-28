"""Exercise the checklist through the revisioned store and the existing reminder feed."""
from copy import deepcopy
from datetime import datetime
from unittest.mock import AsyncMock
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from supertravel_server import trip_api
from supertravel_server.app import create_app
from supertravel_server.bookings import booking_now
from .test_booking_actions import ticket
from .test_candidates import insert, slots
from .test_trip_api import AUTH, app, create, save
from .test_trip_mutations import document, move, post, read
from .test_trip_routes import RouteMaps


def task(name="带证件", **fields):
    return {"id": str(uuid4()), "name": name, "completed": False, **fields}


def stage(client, doc, items, **fields):
    data = doc["data"]
    return save(client, doc, {**data, "draft": data.get("draft") or data["days"], "draftPreparations": items, **fields})


def reminders(client):
    groups = client.get("/api/conversations/booking-reminders", headers=AUTH).raise_for_status().json()["groups"]
    return {row["id"]: (group, row) for group, rows in groups.items() for row in rows}


def test_versioned_checklist_alongside_tickets_and_legacy_saves(app, tmp_path, monkeypatch):
    refresh = AsyncMock()
    monkeypatch.setattr(trip_api, "refresh_routes", refresh)
    with TestClient(app) as client:
        old = document(client, draft=False)
        path = app.state.store.conversations / f"{old['id']}.json"
        original = path.read_bytes()
        assert "preparations" not in read(app, old)["data"] and path.read_bytes() == original
        items = [task(), task("买水", day=2), task("带相机", activityId="b")]
        booking = ticket("b")
        draft = stage(client, old, items, draftBookingActions=[booking]).raise_for_status().json()
        assert draft["data"]["draftPreparations"] == items and "preparations" not in draft["data"]
        assert stage(client, old, items).status_code == 409
        legacy = deepcopy(draft["data"])
        del legacy["draftPreparations"]
        carried = save(client, draft, legacy).raise_for_status().json()
        assert carried["data"] == draft["data"]
        applied = post(client, carried, "apply").raise_for_status().json()
        assert applied["data"]["preparations"] == items and "draftPreparations" not in applied["data"]
        finished = post(client, applied, f"bookings/{booking['id']}/complete").json()["conversation"]

    with TestClient(create_app(tmp_path, "trip-api-fixture")) as restarted:
        assert read(restarted.app, old) == finished
        edited = [{**items[0], "completed": True}, {**items[1], "name": "买雨衣", "activityId": "a"}]
        edited[1].pop("day")
        draft = stage(restarted, finished, edited).raise_for_status().json()
        discarded = post(restarted, draft, "discard").raise_for_status().json()
        assert "draftPreparations" not in discarded["data"] and discarded["data"]["preparations"] == items
        draft = stage(restarted, discarded, edited).json()
        new = post(restarted, draft, "apply").raise_for_status().json()
        legacy = deepcopy(new["data"])
        del legacy["preparations"], legacy["previousTrip"]["preparations"]
        carried = save(restarted, new, legacy).raise_for_status().json()
        assert carried["data"] == new["data"]
        restored = post(restarted, carried, "restore").raise_for_status().json()
        assert restored["data"]["preparations"] == items
        assert restored["data"]["previousTrip"]["preparations"] == edited
        assert restored["data"]["bookingActions"] == finished["data"]["bookingActions"]
        empty = post(restarted, stage(restarted, restored, []).json(), "apply").raise_for_status().json()
        assert not empty["data"].get("preparations")
        assert post(restarted, empty, "restore").json()["data"]["preparations"] == items
        refresh.assert_not_awaited()


def test_home_reuses_beijing_reminders_and_follows_day_activity_and_departure(app):
    app.dependency_overrides[booking_now] = lambda: datetime.fromisoformat("2028-02-28T12:00:00Z")
    app.state.agents.tools = RouteMaps()
    with TestClient(app) as client:
        old = document(client)
        rule = {"enabled": True, "amount": 1, "unit": "days", "time": "20:00"}
        whole = task(reminder=rule)
        day = task("带雨衣", day=2, reminder=rule)
        stop = task("带相机", activityId="b", reminder={"enabled": True, "amount": 2, "unit": "hours"})
        items = [whole, day, stop, task("已收拾", completed=True, reminder=rule)]
        draft = stage(client, old, items).json()
        assert not reminders(client)
        saved = post(client, draft, "apply").raise_for_status().json()
        assert len(reminders(client)) == 3
        assert all(group == "undated" and row["dueTime"] is None for group, row in reminders(client).values())
        dated = stage(client, saved, items, draftTrip={**saved["data"]["trip"], "departureDate": "2028-02-29"}).json()
        assert reminders(client)[whole["id"]][0] == "undated"
        applied = post(client, dated, "apply").raise_for_status().json()
        alerts = reminders(client)
        assert alerts[whole["id"]][0] == "attention" and alerts[whole["id"]][1]["dueTime"] == "2028-02-28 20:00"
        assert alerts[day["id"]][1]["dueTime"] == "2028-02-29 20:00"
        assert alerts[stop["id"]][1]["dueTime"] == "2028-02-29 09:00"
        editing = save(client, applied, {**applied["data"], "draft": applied["data"]["days"]}).json()
        moved = move(client, editing).raise_for_status().json()
        assert reminders(client) == {key: (group, {**row, "revision": moved["revision"]})
                                     for key, (group, row) in alerts.items()}
        updated = post(client, moved, "apply").raise_for_status().json()
        alerts = reminders(client)
        assert alerts[stop["id"]][1]["scope"].startswith("第 2 天")
        assert alerts[stop["id"]][1]["dueTime"] == "2028-03-01 10:00"
        shifted = {**updated["data"]["trip"], "departureDate": "2028-03-01"}
        final = post(client, stage(client, updated, items, draftTrip=shifted).json(), "apply").json()
        assert reminders(client)[day["id"]][1]["dueTime"] == "2028-03-01 20:00"
        app.dependency_overrides[booking_now] = lambda: datetime.fromisoformat("2028-03-02T01:00:00Z")
        assert reminders(client)[stop["id"]][1]["dueTime"] == "2028-03-02 10:00"
        app.dependency_overrides[booking_now] = lambda: datetime.fromisoformat("2028-03-02T16:00:00Z")
        assert not reminders(client)
        assert read(app, final)["data"]["preparations"] == items


def test_candidate_reminder_resumes_at_its_new_time_and_pauses_on_restore(app):
    app.dependency_overrides[booking_now] = lambda: datetime.fromisoformat("2028-02-28T12:00:00Z")
    app.state.agents.tools = RouteMaps()
    with TestClient(app) as client:
        old = document(client, change=lambda data: data["trip"].update(departureDate="2028-02-29"))
        item = task(activityId="b", reminder={"enabled": True, "amount": 1, "unit": "hours"})
        parked = post(client, old, "candidates/park", activity_id="b").raise_for_status().json()
        saved = post(client, stage(client, parked, [item]).json(), "apply").raise_for_status().json()
        options = slots(client, saved).raise_for_status().json()["options"]
        draft = insert(client, saved, next(slot for slot in options if slot["position"] == 1), "10:30").raise_for_status().json()
        assert not reminders(client)
        active = post(client, draft, "apply").raise_for_status().json()
        assert reminders(client)[item["id"]][1]["dueTime"] == "2028-02-29 09:30"
        restored = post(client, active, "restore").raise_for_status().json()
        assert restored["data"]["preparations"] == [item] and not reminders(client)


def test_parked_deleted_and_reassigned_tasks_do_not_create_false_reminders(app):
    app.state.agents.tools = RouteMaps()
    with TestClient(app) as client:
        old = document(client)
        item = task("准备相机", activityId="b", reminder={"enabled": True, "amount": 1, "unit": "hours"})
        parked = post(client, old, "candidates/park", activity_id="b").raise_for_status().json()
        applied = post(client, stage(client, parked, [item]).json(), "apply").raise_for_status().json()
        assert not reminders(client)
        deleted = post(client, applied, "candidates/delete", candidate_id="b").raise_for_status().json()
        kept = post(client, deleted, "apply").raise_for_status().json()
        assert kept["data"]["preparations"] == [item] and not reminders(client)
        assert stage(client, kept, [{**item, "activityId": "unknown"}]).status_code == 422
        reassigned = stage(client, kept, [{**item, "activityId": "d"}]).raise_for_status().json()
        post(client, reassigned, "apply").raise_for_status()
        assert reminders(client)[item["id"]][1]["scope"].startswith("第 2 天")


def test_normalized_draft_can_be_retried_but_cannot_rewrite_its_history(app):
    with TestClient(app) as client:
        old = document(client, draft=False)
        item = task("带雨衣", day=2)
        raw = {**item, "id": f" {item['id']} ", "name": " 带雨衣 ", "reminder": None}
        saved = stage(client, old, [raw]).raise_for_status().json()
        assert saved["data"]["draftPreparations"] == [item]
        repeated = stage(client, saved, [raw]).raise_for_status().json()
        applied = post(client, repeated, "apply").raise_for_status().json()
        empty = post(client, stage(client, applied, []).json(), "apply").raise_for_status().json()
        prior = deepcopy(empty["data"])
        assert prior["previousTrip"]["preparations"] == [item]
        prior["previousTrip"]["preparations"][0]["completed"] = True
        assert save(client, empty, prior).status_code == 422
        assert read(app, empty) == empty


@pytest.mark.parametrize("change", [
    {"name": "  "}, {"name": "x" * 2001}, {"id": "wrong"}, {"day": 0}, {"day": 3}, {"day": True},
    {"activityId": "unknown"}, {"day": 1, "activityId": "a"}, {"extra": 123}, {"completed": 0},
    {"reminder": {"enabled": True, "amount": 1, "unit": "hours"}},
    {"day": 1, "reminder": {"enabled": True, "amount": 1, "unit": "days", "time": "25:00"}},
])
def test_invalid_entries_are_rejected_without_writes(app, change):
    with TestClient(app) as client:
        old = document(client)
        failed = stage(client, old, [{**task(), **change}])
        assert failed.status_code == 422 and failed.json()["detail"]["code"] == "preparations_invalid"
        assert read(app, old) == old


def test_no_direct_writes_duplicates_or_orphan_drafts(app):
    with TestClient(app) as client:
        item = task()
        chat = create(client, real=False)
        assert stage(client, chat, [item]).status_code == 422
        old = document(client, draft=False)
        assert save(client, old, {**old["data"], "preparations": [item]}).status_code == 422
        assert save(client, old, {**old["data"], "draftPreparations": [item]}).status_code == 422
        assert stage(client, old, [item, item]).status_code == 422
        assert read(app, old) == old
