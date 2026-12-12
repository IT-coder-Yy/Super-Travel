from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from threading import Barrier
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from supertravel_server.bookings import booking_now, visits_by_activity
from supertravel_server.candidates import active_candidates
from .test_booking_actions import stage, ticket
from .test_booking_reminders import instant, mark, read, seed
from .test_candidates import fake_routes, insert, park, slots
from .test_place_selection import SearchTools, search, select, token
from .test_trip_api import AUTH, app, save
from .test_trip_mutations import document, move, post
from .test_trips import Maps


def ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def preview(client, doc):
    data = doc["data"]
    visits = visits_by_activity(data["draft"], data.get("draftTrip") or data["trip"])
    return ok(post(client, doc, "bookings/preview", visits=visits, candidates=[c["id"] for c in active_candidates(data)]))


def by_id(client, doc):
    return {item["id"]: item for item in read(client, doc)["items"]}


@pytest.mark.parametrize("race", ["complete", "coordinate", "reminder"])
def test_two_windows_can_write_the_same_ticket_only_once(app, race):
    item = ticket("d")
    rules = ({"enabled": True, "amount": 3, "unit": "hours"}, item["reminder"])
    with TestClient(app) as client:
        _, doc = seed(client, [item])

        def date_draft(current, date):
            data = current["data"]
            return ok(save(client, current, {**data, "draft": data["days"],
                                              "draftTrip": {**data["trip"], "departureDate": date}}))

        if race == "coordinate":
            changed = ok(post(client, date_draft(doc, "2027-02-02"), "apply"))
            doc = date_draft(changed, "2027-02-01")
            assert by_id(client, doc)[item["id"]]["change"]
        barrier = Barrier(2, timeout=10)

        def write(window):
            barrier.wait()
            if race == "reminder":
                return stage(client, doc, [{**item, "reminder": rules[window]}])
            if race == "coordinate" and window == 1:
                return post(client, doc, "apply")
            return mark(client, doc, item, "adopt" if race == "coordinate" else "complete")

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(write, (0, 1)))
        assert sorted(res.status_code for res in results) == [200, 409]
        winner = next(i for i, res in enumerate(results) if res.status_code == 200)
        assert results[1 - winner].json()["detail"]["code"] == "revision_conflict"
        response = results[winner].json()
        persisted = ok(client.get(f"/api/conversations/{doc['id']}", headers=AUTH))
        assert persisted == response.get("conversation", response)
        assert persisted["revision"] == doc["revision"] + 1
        data = persisted["data"]
        if race == "coordinate":
            assert data["bookingActions"][0]["visit"]["departureDate"] == data["trip"]["departureDate"]
            assert data["trip"]["departureDate"] == ("2027-02-02" if winner == 0 else "2027-02-01")
        elif race == "reminder":
            assert [t["reminder"] for t in data["draftBookingActions"]] == [rules[winner]]
        else:
            assert data["bookingActions"][0]["completedAt"]


def test_cross_day_preview_discard_failed_apply_and_separate_decisions(app, monkeypatch):
    app.dependency_overrides[booking_now] = lambda: instant("2027-01-25T03:30:00Z")
    general, special, other = ticket("b", "入馆"), ticket("b", "特展"), ticket("a", enabled=False)
    with TestClient(app) as client:
        _, doc = seed(client, [general, special, other])
        paid = ok(mark(client, doc, special, "complete"))["conversation"]
        completed_at = paid["data"]["bookingActions"][1]["completedAt"]
        draft = ok(move(client, ok(stage(client, paid, []))))
        changes = preview(client, draft)
        assert [(c["name"], c["booked"]) for c in changes] == [("入馆", False), ("特展", True)]
        assert all((c["visit"]["day"], c["change"]["current"]["day"]) == (1, 2) for c in changes)
        assert not any(r["change"] for r in read(client, draft)["items"])
        discarded = ok(post(client, draft, "discard"))
        assert read(client, discarded)["items"] == read(client, paid)["items"]
        draft = ok(move(client, ok(stage(client, discarded, []))))
        with monkeypatch.context() as failure:
            failure.setattr(app.state.store, "_atomic_replace", Mock(side_effect=OSError("offline fixture")))
            assert post(client, draft, "apply").status_code == 503
        assert preview(client, draft) == changes and all(r["change"] is None for r in read(client, draft)["items"])
        applied = ok(post(client, draft, "apply"))
        rows = by_id(client, applied)
        assert rows[general["id"]]["state"] == "due" and rows[general["id"]]["dueTime"] == "2027-01-25 11:00"
        assert rows[special["id"]]["state"] == "completed" and rows[other["id"]]["change"] is None
        assert mark(client, applied, special, "adopt").status_code == 409
        assert mark(client, applied, general, "rebook").status_code == 409
        assert mark(client, applied, general, "end").status_code == 409
        pending = ok(stage(client, applied, [{**general, "name": "改名草稿"}]))
        adopted = ok(mark(client, pending, general, "adopt"))["conversation"]
        assert mark(client, pending, special, "rebook").status_code == 409
        assert adopted["data"]["draftBookingActions"][0]["visit"]["day"] == 2
        assert not any(c["id"] == general["id"] for c in preview(client, adopted))
        back = ok(post(client, adopted, "discard"))
        rows = by_id(client, back)
        assert rows[general["id"]]["change"] is None and rows[general["id"]]["dueTime"] == "2027-01-26 12:00"
        assert rows[special["id"]]["change"] and rows[special["id"]]["visit"]["day"] == 1
        restored = ok(post(client, back, "restore"))
        rows = by_id(client, restored)
        assert rows[general["id"]]["change"]["current"]["day"] == 1 and rows[special["id"]]["change"] is None
        forward = ok(post(client, restored, "restore"))
        rename = ok(stage(client, forward, [{**special, "name": "已改签的特展"}]))
        rebooked = ok(mark(client, rename, special, "rebook"))["conversation"]
        final = ok(post(client, rebooked, "apply"))
        assert not any(r["change"] for r in read(client, final)["items"])
        updated = final["data"]["bookingActions"][1]
        assert updated["name"] == "已改签的特展" and updated["completedAt"] == completed_at and updated["visit"]["day"] == 2


def test_candidate_reinsert_delete_and_rebuild_keep_the_original_activity_id(app, monkeypatch):
    fake_routes(monkeypatch)
    tools = app.state.agents.tools = SearchTools()
    tools.rows[0].update(uid="b", name="固定地点b")
    item = ticket("b", enabled=False)
    with TestClient(app) as client:
        _, doc = seed(client, [item])
        parked = ok(post(client, park(client, doc), "apply"))
        assert read(client, parked)["items"][0]["change"] == {"kind": "candidate", "current": None}
        options = ok(slots(client, parked))["options"]
        option = next(slot for slot in options if slot["earliest_start"] <= "11:00" <= slot["latest_start"])
        put_back = ok(post(client, ok(insert(client, parked, option, "11:00")), "apply"))
        assert read(client, put_back)["items"][0]["change"] is None
        deleted = ok(post(client, ok(stage(client, put_back, [])), "activities/delete", activity_id="b"))
        assert preview(client, deleted)[0]["change"]["kind"] == "removed"
        gone = ok(post(client, deleted, "apply"))
        assert read(client, gone)["items"][0]["change"]["kind"] == "removed"
        restored = ok(post(client, gone, "restore"))
        assert read(client, restored)["items"][0]["change"] is None
        gone = ok(post(client, restored, "restore"))
        draft = ok(stage(client, gone, []))
        assert select(client, draft, token(client, draft, 1), restore_booking_id=item["id"]).status_code == 409
        back = ok(select(client, draft, token(client, draft), restore_booking_id=item["id"]))
        assert any(a["id"] == "b" for a in back["data"]["draft"][0]["activities"])
        assert preview(client, back) == []
        assert read(client, back)["items"][0]["change"]["kind"] == "removed"
        assert read(client, ok(post(client, back, "apply")))["items"][0]["change"] is None


@pytest.mark.parametrize("provider", ["baidu", "amap"])
def test_restore_original_provider_and_legacy_minutes(app, provider):
    tools = app.state.agents.tools = Maps({"structuredContent": {
        "results": [{"uid": "b", "name": "同名馆", "location": {"lng": 120.1, "lat": 30.2}}],
        "pois": [{"id": "b", "name": "同名馆", "location": "120.1,30.2"}]}})

    def original(data):
        stop = data["days"][0]["activities"][1]
        stop.pop("incomingRoute")
        stop["place"].update(id=provider + ":b", provider=provider)
        stop["time"] = "11:05"
        data["days"][0]["activities"] = [stop]

    with TestClient(app) as client:
        item = ticket("b")
        booked = ok(post(client, ok(stage(client, document(client, change=original), [item])), "apply"))
        restore = {"restore_booking_id": item["id"]}
        assert search(client, booked, **restore).status_code == 409
        draft = ok(post(client, ok(stage(client, booked, [])), "activities/delete", activity_id="b"))
        choice = token(client, draft)
        assert select(client, draft, choice, time="11:05").status_code == 422
        assert select(client, draft, choice, time="11:05", restore_booking_id=ticket("b")["id"]).status_code == 409
        if provider == "amap":
            assert select(client, draft, choice, **restore).status_code == 409
            tools.names.remove("amap_maps_text_search")
            assert search(client, draft, **restore).status_code == 502
            tools.names.append("amap_maps_text_search")
            choice = ok(search(client, draft, **restore))["results"][0]["selection_id"]
            assert [name for name, _ in tools.calls] == ["baidu_map_search_places", "amap_maps_text_search"]
        assert select(client, draft, choice, **restore, time="11:06").status_code == 422
        assert select(client, draft, choice, **restore, time="11:05", duration_minutes=61).status_code == 422
        back = ok(select(client, draft, choice, **restore, time="11:05"))
        assert preview(client, back) == []
        assert read(client, ok(post(client, back, "apply")))["items"][0]["change"] is None


def test_replacement_cannot_inherit_a_ticket_and_explicit_end_survives_restore(app):
    app.state.agents.tools = SearchTools()
    old, new = ticket("b", "原馆票"), ticket("b", "新馆票")
    with TestClient(app) as client:
        _, doc = seed(client, [old])
        paid = ok(mark(client, doc, old, "complete"))["conversation"]
        draft = ok(stage(client, paid, []))
        swapped = ok(select(client, draft, token(client, draft), activity_id="b"))
        formal = ok(post(client, ok(stage(client, swapped, [new])), "apply"))
        rows = by_id(client, formal)
        assert rows[old["id"]]["change"]["kind"] == "replaced" and rows[old["id"]]["booked"]
        assert rows[new["id"]]["change"] is None and not rows[new["id"]]["booked"]
        assert mark(client, formal, old, "rebook").status_code == 409
        ended = ok(mark(client, formal, old, "end"))["conversation"]
        assert mark(client, ended, old, "complete").status_code == 409
        legacy = deepcopy(ended["data"])
        del legacy["bookingActions"][0]["endedAt"]
        saved = ok(save(client, ended, legacy))
        restored = ok(post(client, saved, "restore"))
        row = by_id(client, restored)[old["id"]]
        assert row["state"] == "ended" and row["change"] is None and row["booked"] and row["visit"]["placeId"] == "baidu:b"
        assert by_id(client, restored)[new["id"]]["change"]["kind"] == "replaced"


def test_dates_compare_actual_visit_and_notes_cost_or_unapplied_preview_do_not_change_reminders(app):
    item = ticket("d")
    with TestClient(app) as client:
        _, doc = seed(client, [item])
        orig = doc["data"]["bookingActions"][0]["visit"]
        schedule = visits_by_activity(doc["data"]["days"], doc["data"]["trip"])
        path = app.state.store.conversations / (doc["id"] + ".json")
        before = path.read_bytes()
        def projected(**changes):
            return ok(post(client, doc, "bookings/preview", visits={**schedule, "d": {**schedule["d"], **changes}}, candidates=[]))
        assert projected(day=1, departureDate="2027-02-02") == []
        assert projected(placeName="仅变更显示名") == []
        assert projected(placeId=None)[0]["change"]["kind"] == "unlocated"
        assert projected(departureDate=None)[0]["visit"] == orig
        assert path.read_bytes() == before
        data = doc["data"]
        draft = deepcopy(data["days"])
        draft[1]["activities"][0].update(description="只有备注和费用修改", cost={"amountFen": 1000, "currency": "CNY", "source": "user"})
        pending = ok(save(client, doc, {**data, "draft": draft, "draftTrip": data["trip"]}))
        assert preview(client, pending) == []
        unchanged = ok(post(client, pending, "apply"))
        assert read(client, unchanged)["items"][0]["change"] is None
        for new_date in (None, "2027-02-06"):
            data = unchanged["data"]
            pending = ok(save(client, unchanged, {**data, "draft": data["days"], "draftTrip": {**data["trip"], "departureDate": new_date}}))
            assert preview(client, pending)[0]["change"]["current"]["departureDate"] == new_date
            unchanged = ok(post(client, pending, "apply"))
            row = read(client, unchanged)["items"][0]
            assert row["change"] and row["visit"] == orig
            if new_date is None:
                assert row["state"] == "needs_date" and mark(client, unchanged, item, "adopt").status_code == 409
        adopted = ok(mark(client, unchanged, item, "adopt"))["conversation"]
        row = read(client, adopted)["items"][0]
        assert row["visit"]["departureDate"] == "2027-02-06" and row["dueTime"] == "2027-01-31 09:00"
