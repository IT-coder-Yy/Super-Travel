"""Exercise the checklist through the revisioned store and the existing reminder feed."""
import json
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
from .test_place_selection import SearchTools, draft_document, select, token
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


def test_replacing_a_place_preserves_tasks_for_reassignment_and_history(app):
    app.dependency_overrides[booking_now] = lambda: datetime.fromisoformat("2028-02-28T12:00:00Z")
    app.state.agents.tools = SearchTools()
    with TestClient(app) as client:
        old = document(client, change=lambda data: data["trip"].update(departureDate="2028-02-29"))
        item = task("取原地点专属票", activityId="b", reminder={"enabled": True, "amount": 1, "unit": "hours"})
        items = [item, task("带水", activityId="b", completed=True), task(activityId="d"), task(day=1)]
        initial = stage(client, old, items, draftBookingActions=[ticket("b")]).raise_for_status().json()
        saved = post(client, initial, "apply").raise_for_status().json()
        assert reminders(client)[item["id"]][1]["dueTime"] == "2028-02-29 10:00"
        editing = save(client, saved, {**saved["data"], "draft": saved["data"]["days"]}).raise_for_status().json()
        changed = select(client, editing, token(client, editing), activity_id="b", time="11:30").raise_for_status().json()
        data = changed["data"]
        assert data["preparations"] == items and data["bookingActions"] == saved["data"]["bookingActions"]
        assert data["draft"][0]["activities"][1]["id"] == "b" and data["favorites"] == saved["data"]["favorites"]
        pending = deepcopy(items)
        for entry in pending[:2]:
            del entry["activityId"]
            entry["replacedPlace"] = "固定地点b"
        assert data["draftPreparations"] == pending
        assert reminders(client)[item["id"]][1]["dueTime"] == "2028-02-29 10:00"
        applied = post(client, changed, "apply").raise_for_status().json()
        assert item["id"] not in reminders(client) and applied["data"]["preparations"] == pending
        restored = post(client, applied, "restore").raise_for_status().json()
        assert restored["data"]["preparations"] == items
        assert reminders(client)[item["id"]][1]["scope"] == "第 1 天 · 固定地点b"


def test_same_place_keeps_pending_tasks_and_discard_restores_original_link(app):
    app.state.agents.tools = SearchTools()
    app.state.agents.tools.rows[0].update(uid="fixturepoi")
    with TestClient(app) as client:
        item = task(activityId="fixture-stop")
        stored = stage(client, create(client), [item]).raise_for_status().json()
        saved = post(client, stored, "apply").raise_for_status().json()
        updated = [{**item, "completed": True}]
        draft = stage(client, saved, updated).raise_for_status().json()
        same = select(client, draft, token(client, draft), activity_id="fixture-stop").raise_for_status().json()
        assert same["data"]["draftPreparations"] == updated
        # Both results are named 同名公园, only the second has a different provider ID.
        changed = select(client, same, token(client, same, 1), activity_id="fixture-stop").raise_for_status().json()
        detached = changed["data"]["draftPreparations"][0]
        assert detached["completed"] and detached["replacedPlace"] == "同名公园" and "activityId" not in detached
        discarded = post(client, changed, "discard").raise_for_status().json()["data"]
        assert "draftPreparations" not in discarded and discarded["preparations"] == [item]


@pytest.mark.parametrize("place_id", ["fixturepoi", "different"])
def test_relocation_checks_place_identity_instead_of_title(app, place_id):
    app.state.agents.tools = SearchTools()
    app.state.agents.tools.rows[0].update(uid=place_id, name="新的地点名称")
    with TestClient(app) as client:
        old = create(client)
        item = task(activityId="fixture-stop")
        days = deepcopy(old["data"]["days"])
        days[0]["activities"][0].update(title="新的地点名称", place=None)
        edited = stage(client, old, [item], draft=days).raise_for_status().json()
        assert edited["data"]["draftPreparations"] == [item]
        located = client.post(f"/api/conversations/{old['id']}/resolve-place", headers=AUTH, json={
            "expected_revision": edited["revision"], "activity_id": item["activityId"], "query": "新的地点名称",
        }).raise_for_status().json()
        current = located["data"]["draftPreparations"][0]
        if place_id == "fixturepoi":
            assert current == item
        else:
            assert current["replacedPlace"] == "固定测试公园" and "activityId" not in current


def test_relocating_a_new_draft_activity_after_restart_pauses_its_reminder(app, tmp_path):
    tools = app.state.agents.tools = SearchTools()
    tools.rows[0].update(name="西侧公园")
    tools.rows[1].update(name="东侧公园")
    with TestClient(app) as client:
        old = draft_document(client)
        added = select(client, old, token(client, old, 1)).raise_for_status().json()
        stop = added["data"]["draft"][0]["activities"][-1]
        item = task("取东侧公园专属票", activityId=stop["id"], reminder={"enabled": True, "amount": 1, "unit": "hours"})
        staged = stage(client, added, [item]).raise_for_status().json()
        data = deepcopy(staged["data"])
        renamed = data["draft"][0]["activities"][-1]
        renamed["title"] = "西侧公园"
        del renamed["place"]
        save(client, staged, data).raise_for_status()

    with TestClient(create_app(tmp_path, "trip-api-fixture")) as restarted:
        restarted.app.state.agents.tools = tools
        saved = read(restarted.app, old)
        located = restarted.post(f"/api/conversations/{old['id']}/resolve-place", headers=AUTH, json={
            "expected_revision": saved["revision"], "activity_id": stop["id"], "query": "西侧公园",
        }).raise_for_status().json()
        assert located["data"]["days"] == old["data"]["days"]
        applied = post(restarted, located, "apply").raise_for_status().json()
        assert item["id"] not in reminders(restarted)
        del item["activityId"]
        assert applied["data"]["preparations"] == [{**item, "replacedPlace": "东侧公园"}]


@pytest.mark.parametrize("places", [
    None, [], {"d": None}, {"d": {"id": "baidu:d"}}, {"d": {"name": "原地点"}},
    {"d": {"id": "bad", "name": "原地点"}}, {"d": {"id": "baidu:d", "name": " "}},
    {" ": {"id": "baidu:d", "name": "原地点"}},
    {" d": {"id": "baidu:d", "name": "原地点"}},
    {"d": {"id": " baidu:d", "name": "原地点"}},
    {"d": {"id": "baidu:d\u3000", "name": "原地点"}},
    {"d": {"id": "baidu:d", "name": "原地点"}, "d\t": {"id": "baidu:b", "name": "其他地点"}},
])
def test_corrupt_draft_preparation_places_can_be_recovered(app, places):
    with TestClient(app) as client:
        old = document(client)
        old["data"]["draft"][1]["activities"][0].update(title="新地点", place=None)
        staged = stage(client, old, [task(activityId="d")]).raise_for_status().json()
        saved = save(client, staged, staged["data"]).raise_for_status().json()
        saved["data"]["draftPreparationPlaces"] = places
        store = app.state.store
        damaged = json.dumps(saved).encode()
        (store.conversations / f"{saved['id']}.json").write_bytes(damaged)

        assert client.get(f"/api/conversations/{saved['id']}", headers=AUTH).status_code == 503
        assert save(client, saved, staged["data"]).status_code == 503
        option, = client.get("/api/conversations/recovery", headers=AUTH).json()
        restored = client.post(f"/api/conversations/{saved['id']}/recover", headers=AUTH, json={"token": option["token"]})
        assert restored.json()["data"] == staged["data"]
        assert next((store.root / "recovered-originals").glob("*.json")).read_bytes() == damaged


@pytest.mark.parametrize("field", ["id", "activityId"])
def test_preparation_ids_are_trimmed_on_edit_but_not_accepted_in_a_damaged_backup(app, field):
    with TestClient(app) as client:
        item = task(activityId="d")
        raw = {**item, field: f" {item[field]} "}
        saved = stage(client, document(client), [raw]).raise_for_status().json()
        assert saved["data"]["draftPreparations"] == [item]

        store = app.state.store
        saved["data"]["draftPreparations"] = [raw]
        filename = f"{saved['id']}.json"
        (store.backups / filename).write_bytes(json.dumps(saved).encode())
        (store.conversations / filename).write_bytes(b"{")
        option, = client.get("/api/conversations/recovery", headers=AUTH).json()
        assert option["token"] is None


@pytest.mark.parametrize("snapshot", ["formal", "draft", "previous"])
@pytest.mark.parametrize("field", ["activity", "candidate", "time"])
def test_damaged_preparation_targets_and_clocks_cannot_replace_a_good_backup(app, snapshot, field):
    app.state.agents.tools = RouteMaps()
    with TestClient(app) as client:
        item = task(activityId="b", reminder={"enabled": True, "amount": 1, "unit": "days", "time": " 09:00"})
        saved = stage(client, document(client), [item]).raise_for_status().json()
        assert saved["data"]["draftPreparations"][0]["reminder"]["time"] == "09:00"
        if field == "candidate":
            saved = post(client, saved, "candidates/park", activity_id="b").raise_for_status().json()
        if snapshot != "draft":
            saved = post(client, saved, "apply").raise_for_status().json()
        if snapshot == "previous":
            saved = post(client, saved, "restore").raise_for_status().json()

        store = app.state.store
        filename = f"{saved['id']}.json"
        path, backup = store.conversations / filename, store.backups / filename
        healthy = path.read_bytes()
        damaged = json.loads(healthy)
        data = damaged["data"]["previousTrip"] if snapshot == "previous" else damaged["data"]
        if field == "time":
            data["draftPreparations" if snapshot == "draft" else "preparations"][0]["reminder"]["time"] = " 09:00"
        elif field == "candidate":
            data["draftCandidates" if snapshot == "draft" else "candidates"][0]["id"] = "b\t"
        else:
            data["draft" if snapshot == "draft" else "days"][0]["activities"][1]["id"] = "\u3000b"
        raw = json.dumps(damaged).encode()
        backup.write_bytes(healthy)
        path.write_bytes(raw)
        assert client.get(f"/api/conversations/{saved['id']}", headers=AUTH).status_code == 503
        assert save(client, saved, saved["data"]).status_code == 503
        assert path.read_bytes() == raw and backup.read_bytes() == healthy
        option, = client.get("/api/conversations/recovery", headers=AUTH).json()
        restored = client.post(f"/api/conversations/{saved['id']}/recover", headers=AUTH, json={"token": option["token"]})
        assert restored.raise_for_status().json()["data"] == saved["data"]
        assert next((store.root / "recovered-originals").glob("*.json")).read_bytes() == raw
        path.write_bytes(b"{")
        backup.write_bytes(raw)
        option, = client.get("/api/conversations/recovery", headers=AUTH).json()
        assert option["token"] is None


def test_implicit_draft_checklist_guards_only_its_own_links(app):
    with TestClient(app) as client:
        staged = stage(client, document(client), [task(activityId="d")]).raise_for_status().json()
        saved = post(client, staged, "apply").raise_for_status().json()
        data = deepcopy(saved["data"])
        data["draft"] = deepcopy(data["days"])
        data["draft"][1]["activities"][0]["id"] = " d"
        assert save(client, saved, data).status_code == 422
        data["draftPreparations"] = deepcopy(data["preparations"])
        data["draftPreparations"][0]["activityId"] = " d"
        assert save(client, saved, data).status_code == 422
        assert read(app, saved) == saved
        # A draft can detach the task. Its unrelated IDs must not invalidate the formal checklist.
        detached = save(client, saved, {**data, "draftPreparations": []}).raise_for_status().json()
        assert read(app, detached) == detached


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
    {"activityId": "unknown"}, {"day": 1, "activityId": "a"}, {"replacedPlace": "伪造地点"}, {"extra": 123}, {"completed": 0},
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
