from copy import deepcopy
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock
from uuid import UUID, uuid4

from fastapi.testclient import TestClient
import pytest

from supertravel_server.app import create_app
from supertravel_server.bookings import booking_now, booking_reminders
from .test_booking_actions import stage, ticket
from .test_trip_api import AUTH, app, chat_trip, create, save
from .test_trip_mutations import document, post


def instant(text):
    return datetime.fromisoformat(text)


def seed(client, tickets, departure="2027-02-01"):
    def dates(data):
        data["trip"]["departureDate"] = departure
        data["days"][1]["activities"][0]["time"] = "09:00"
    initial = document(client, change=dates)
    draft = stage(client, initial, tickets).json()
    return draft, post(client, draft, "apply").json()


def read(client, doc):
    return client.get(f"/api/conversations/{doc['id']}/trip/bookings", headers=AUTH).json()


def mark(client, doc, item, action):
    return post(client, doc, f"bookings/{item['id']}/{action}")


@pytest.mark.parametrize(("first", "answer", "departure", "due"), [
    ("2027年1月16日出发，17号出发也行", "玩一天", None, None),
    ("2027年1月16日出发去杭州", "玩一天，还是明天出发吧", None, None),
    ("2027年1月16日上午8点从上海出发去杭州", "玩一天", "2027-01-16", "2027-01-15 09:00"),
    ("2027年1月16日出发去杭州，帮我安排好一日三餐", "玩一天，出发日期不变", "2027-01-16", "2027-01-15 09:00"),
    ("2027年1月16日出发去杭州", "玩一天，还是2027年1月20日出发吧", "2027-01-20", "2027-01-19 09:00"),
])
def test_departure_after_clarification_matches_formal_export_and_ticket(app, first, answer, departure, due):
    from .test_agents import FakeModel, route
    from .test_exports import export
    from .test_pdf_exports import compact, plain_text, read_pdf
    from .test_trips import Maps, execute_trip, trip_route

    app.state.agents.tools = Maps()
    app.dependency_overrides[booking_now] = lambda: instant("2027-01-01T00:00:00Z")
    model = FakeModel([route("clarification", "想玩几天？"), trip_route()], execute_trip)
    with TestClient(app) as client:
        doc = chat_trip(client, create(client, real=False), model, first, answer)
        activity = doc["data"]["days"][0]["activities"][0]
        draft = stage(client, doc, [ticket(activity["id"], amount=1)]).json()
        applied = post(client, draft, "apply").json()
        assert applied["data"]["trip"].get("departureDate") == departure
        item, = read(client, applied)["items"]
        assert item["state"] == ("upcoming" if departure else "needs_date") and item["dueTime"] == due
        result = export(client, applied, format="pdf").json()
        for text in (result["markdown"], plain_text(read_pdf(result))):
            assert f"出发日期：{departure or '待定'}" in compact(text)


def test_home_reads_each_formal_trip_once_and_isolates_damaged_files(app, monkeypatch):
    now = instant("2027-01-26T12:00:00Z")
    app.dependency_overrides[booking_now] = lambda: now
    shared = ticket("d", "特展票", time="20:00")
    conflict = ticket("a", "另购的儿童票", enabled=False)
    later = ticket("b", "参观前一小时提醒", amount=1, unit="hours")
    with TestClient(app) as client:
        _, first = seed(client, [shared, conflict, later])
        _, second = seed(client, [{**shared, "reminder": {**shared["reminder"], "time": "19:00"}}])
        store = app.state.store
        first = mark(client, first, conflict, "complete").json()["conversation"]
        store.mutate(UUID(first["id"]), lambda data: data["days"][0]["activities"][0].update(time="10:15"))
        _, undated = seed(client, [shared, ticket("a", enabled=False)], departure=None)
        draft_only = document(client)
        stage(client, draft_only, [shared]).raise_for_status()
        document(client)  # old schema 1 without booking fields
        _, malformed = seed(client, [shared])
        store.mutate(UUID(malformed["id"]), lambda data: data.update(days=[{}]))
        (store.conversations / f"{uuid4()}.json").write_bytes(b"{")
        files = {path: path.read_bytes() for path in store.conversations.glob("*.json")}
        get = Mock(wraps=store.get)
        monkeypatch.setattr(store, "get", get)
        res = client.get("/api/conversations/booking-reminders", headers=AUTH)
        assert res.status_code == 200 and res.json()["unavailable"] == 2
        groups = res.json()["groups"]
        assert [(row["conversationId"], row["id"], row["state"]) for row in groups["attention"]] == [
            (first["id"], conflict["id"], "completed"), (second["id"], shared["id"], "due"), (first["id"], shared["id"], "due")]
        assert groups["attention"][0]["conflict"] and groups["attention"][-1]["dueTime"] == "2027-01-26 20:00"
        assert [row["id"] for row in groups["upcoming"]] == [later["id"]]
        assert [row["conversationId"] for row in groups["undated"]] == [undated["id"]]
        assert not groups["today"]
        assert sorted(str(call.args[0]) for call in get.call_args_list) == sorted(path.stem for path in files)
        assert all(path.read_bytes() == before for path, before in files.items())


def test_home_rolls_over_at_beijing_midnight_and_keeps_read_tickets(app):
    now = instant("2027-02-01T07:59:59-08:00")
    app.dependency_overrides[booking_now] = lambda: now
    item = ticket("d")
    with TestClient(app) as client:
        _, today = seed(client, [item])
        _, tomorrow = seed(client, [item], departure="2027-02-02")
        tomorrow = mark(client, tomorrow, item, "read").json()["conversation"]
        def home():
            return client.get("/api/conversations/booking-reminders", headers=AUTH).json()["groups"]

        before = home()
        assert [row["conversationId"] for row in before["today"]] == [today["id"]]
        assert [(row["conversationId"], row["state"]) for row in before["attention"]] == [(tomorrow["id"], "read")]
        now += timedelta(seconds=1)
        after = home()
        assert not after["attention"] and after["today"] == before["attention"]
        assert read(client, today)["items"][0]["state"] == "due"
        assert home() == after
        mark(client, tomorrow, item, "complete").raise_for_status()
        assert not any(home().values())


def test_beijing_boundary_read_and_restart(app, tmp_path):
    now = instant("2027-01-26T11:59:59Z")
    app.dependency_overrides[booking_now] = lambda: now
    evening, morning, hours = ticket("d", "晚间开票", time="20:00"), ticket("d", "普通门票"), ticket("d", "小时", 3, "hours")
    with TestClient(app) as client:
        draft = document(client, change=lambda data: data["trip"].update(departureDate="2027-02-01"))
        pending = stage(client, draft, [evening]).json()
        assert read(client, pending)["items"] == []
        assert mark(client, pending, evening, "complete").status_code == 404
        _, doc = seed(client, [evening, morning, hours])
        path = app.state.store.conversations / (doc["id"] + ".json")
        before = path.read_bytes()
        rows = {row["id"]: row for row in read(client, doc)["items"]}
        assert (rows[evening["id"]]["state"], rows[evening["id"]]["dueTime"]) == ("upcoming", "2027-01-26 20:00")
        assert (rows[morning["id"]]["state"], rows[morning["id"]]["dueTime"]) == ("due", "2027-01-26 09:00")
        assert rows[hours["id"]]["dueTime"] == "2027-02-02 06:00"
        assert mark(client, doc, evening, "read").status_code == 409
        assert path.read_bytes() == before
        now += timedelta(seconds=1)
        assert read(client, doc)["revision"] == doc["revision"]
        assert {row["id"] for row in read(client, doc)["items"] if row["state"] == "due"} == {morning["id"], evening["id"]}
        acknowledged = mark(client, doc, evening, "read").json()["conversation"]
        assert mark(client, doc, evening, "complete").status_code == 409
    reopened = create_app(tmp_path, "trip-api-fixture")
    reopened.dependency_overrides[booking_now] = lambda: now.astimezone(timezone(timedelta(hours=-8)))
    with TestClient(reopened) as client:
        first = read(client, acknowledged)
        assert first == read(client, acknowledged) and first["revision"] == acknowledged["revision"]
        assert [row["state"] for row in first["items"]] == ["due", "read", "upcoming"]
        completed = mark(client, acknowledged, evening, "complete").json()
        assert [row["state"] for row in completed["items"]] == ["due", "upcoming", "completed"]
        assert completed["conversation"]["data"]["bookingActions"][0]["completedAt"] == "2027-01-26T12:00:00+00:00"
        assert mark(client, acknowledged, evening, "reopen").status_code == 409
        undone = mark(client, completed["conversation"], evening, "reopen").json()
        assert undone["items"] == first["items"]
        assert undone["conversation"]["data"] == acknowledged["data"]
        assert mark(client, undone["conversation"], evening, "reopen").status_code == 409


def test_completion_survives_drafts_legacy_writes_and_restore(app):
    app.dependency_overrides[booking_now] = lambda: instant("2027-01-01T00:00:00Z")
    first, second = ticket("a"), ticket("d", enabled=False)
    with TestClient(app) as client:
        _, doc = seed(client, [first, second], departure=None)
        assert [row["state"] for row in read(client, doc)["items"]] == ["needs_date", "off"]
        staged = stage(client, doc, [{**first, "name": "改名草稿"}]).json()
        completed = mark(client, staged, first, "complete").json()["conversation"]
        assert completed["data"]["draftBookingActions"] == staged["data"]["draftBookingActions"]
        applied = post(client, completed, "apply").json()
        original = applied["data"]["bookingActions"][0]
        assert original["name"] == "改名草稿" and original["completedAt"]
        legacy = deepcopy(applied["data"])
        legacy["bookingActions"][0].pop("completedAt")
        carried = save(client, applied, legacy).json()
        assert carried["data"]["bookingActions"][0] == original
        legacy["bookingActions"][0]["completedAt"] = None
        assert save(client, carried, legacy).status_code == 422
        assert stage(client, carried, [original]).status_code == 422
        restored = post(client, carried, "restore").json()
        assert [row["state"] for row in read(client, restored)["items"]] == ["off", "completed"]
        assert restored["data"]["bookingActions"][0]["completedAt"] == original["completedAt"]
        assert mark(client, restored, second, "complete").status_code == 200


def test_read_follows_due_point_and_clearing_date_pauses(app):
    app.dependency_overrides[booking_now] = lambda: instant("2027-01-30T15:00:00Z")
    item = ticket("d", time="20:00")
    with TestClient(app) as client:
        _, doc = seed(client, [item])
        ack = mark(client, doc, item, "read").json()["conversation"]
        legacy = deepcopy(ack["data"])
        del legacy["bookingActions"][0]["readDueMinute"]
        ack = save(client, ack, legacy).json()
        assert read(client, ack)["items"][0]["state"] == "read"
        pending = stage(client, ack, [{**item, "name": "新名字"}]).json()
        same = post(client, pending, "apply").json()
        assert read(client, same)["items"][0]["state"] == "read"
        changed = {**item, "reminder": {**item["reminder"], "amount": 5}}
        pending = stage(client, same, [changed]).json()
        assert read(client, pending)["items"][0]["state"] == "read"
        applied = post(client, pending, "apply").json()
        assert read(client, applied)["items"][0]["state"] == "due"
        data = applied["data"]
        draft = save(client, applied, {**data, "draft": data["days"], "draftTrip": {**data["trip"], "departureDate": None}}).json()
        paused = post(client, draft, "apply").json()
        assert read(client, paused)["items"][0]["state"] == "needs_date"
        assert mark(client, paused, item, "read").status_code == 409


def test_hours_cross_year_early_completion_and_supported_date_limits(app):
    now = instant("2026-12-31T13:59:59Z")
    app.dependency_overrides[booking_now] = lambda: now
    item = ticket("a", amount=11, unit="hours")
    early = ticket("a", amount=1, unit="hours")
    with TestClient(app) as client:
        _, doc = seed(client, [item, early], departure="2027-01-01")
        assert read(client, doc)["items"][0]["dueTime"] == "2026-12-31 22:00"
        saved = mark(client, doc, early, "complete").json()["conversation"]
        now += timedelta(seconds=1)
        assert [row["state"] for row in read(client, saved)["items"]] == ["due", "completed"]
        extreme = deepcopy(saved["data"])
        extreme["bookingActions"][0]["reminder"].update(amount=2**53-1, unit="days")
        assert booking_reminders(extreme, now)[0]["dueTime"] == "早于公历 1 年"
        extreme["bookingActions"][0]["visit"].update(departureDate="9999-12-31", day=7)
        extreme["bookingActions"][0]["reminder"]["amount"] = 1
        assert booking_reminders(extreme, now)[0]["dueTime"] == "晚于公历 9999 年"
