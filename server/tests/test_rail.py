"""Synthetic railway rows exercise the regular endpoints without live queries."""
from copy import deepcopy
from datetime import date, datetime, timedelta
import json
from uuid import UUID

from fastapi.testclient import TestClient
import httpx
import pytest

from supertravel_server import rail, trip_api
from supertravel_server.app import create_app
from .test_booking_actions import stage, ticket
from .test_candidate_agents import run_service
from .test_lodging import HotelMaps, choose
from .test_route_options import OptionsTools, select as select_transit
from .test_trip_api import AUTH, app, chat_trip, save
from .test_trip_identity import submission
from .test_trip_mutations import document, post, read
from .test_trip_transport import setup_document
from .test_trips import FakeModel, reply, trip_route


START = "2099-01-01"
END = "2099-01-02"
STATIONS = ("@nj|南京|NJH|nj|nj|1|10|南京|||@njn|南京南|NKH|njn|njn|2|10|南京|||"
            "@hz|杭州|HZH|hz|hz|3|20|杭州|||@hzd|杭州东|HGH|hzd|hzd|4|20|杭州|||"
            "@sh|上海|SHH|sh|sh|5|30|上海|||@shhq|上海虹桥|AOH|shhq|shhq|6|30|上海|||")


def row(number="G101", start="06:00", end="07:30", length="01:30", origin="NKH", destination="HGH",
        seats="有", fare="O011600021", sale="Y"):
    fields = [""] * 40
    fields[3] = number
    fields[6:12] = origin, destination, start, end, length, sale
    fields[30], fields[39] = seats, fare
    return "|".join(fields)


@pytest.fixture
def railway(monkeypatch):
    rows = {("NJH", "HZH"): [row()], ("HZH", "NJH"): [row("G102", "13:35", "15:05", origin="HGH", destination="NKH", seats="4")]}
    calls = []

    def handle(request):
        assert request.method == "GET" and request.url.host == "kyfw.12306.cn"
        assert "authorization" not in request.headers
        if request.url.path == "/otn/leftTicket/init":
            return httpx.Response(200, text=f"var CLeftTicketUrl = 'leftTicket/queryG'; var fullDateArr = ['{START}','{END}'];")
        if request.url.path.endswith("station_name.js"):
            return httpx.Response(200, text=f"var station_names ='{STATIONS}';")
        assert request.url.path == "/otn/leftTicket/queryG"
        data = request.url.params
        assert set(data) == {"leftTicketDTO.train_date", "leftTicketDTO.from_station", "leftTicketDTO.to_station", "purpose_codes"}
        stations = (data["leftTicketDTO.from_station"], data["leftTicketDTO.to_station"])
        calls.append((*stations, data["leftTicketDTO.train_date"]))
        result = rows[stations]
        if result is None:
            return httpx.Response(503, text="unavailable")
        return httpx.Response(200, json={"status": True, "data": {"result": result}})

    monkeypatch.setattr(rail, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(handle)))
    return rows, calls


def lookup(client, doc, **query):
    payload = {"origin": "南京市", "departure_date": START, **query}
    return post(client, doc, "trains/search", **payload).raise_for_status().json()


def select(client, doc, results):
    return post(client, doc, "trains/select", **{
        key + "_id": results[key]["options"][0]["option_id"] for key in ("outbound", "inbound") if results[key]["options"]
    }).raise_for_status().json()


def test_search_is_read_only_then_apply_export_restart_and_restore(app, railway, tmp_path):
    rows, calls = railway
    rows[("NJH", "HZH")].extend([row("G103", "06:20", "07:50"), row("G104", "06:50", "08:20"),
                                  row("G105", "04:50", "06:20"), row("G106", seats="无")])
    with TestClient(app) as client:
        doc = document(client, draft=False)
        url = "/api/conversations/" + doc["id"]
        result = lookup(client, doc)
        assert calls == [("NJH", "HZH", START), ("HZH", "NJH", END)]
        assert client.get(url, headers=AUTH).json() == doc
        options = result["outbound"]["options"]
        assert len(options) == 3 and options[0]["legs"][0]["number"] == "G103"
        assert options[0]["legs"][0]["fareFen"] == 11600
        assert result["inbound"]["options"][0]["legs"][0]["remaining"] == "4"
        draft = select(client, doc, result)
        assert draft["data"]["days"] == draft["data"]["draft"] == doc["data"]["days"]
        assert "rail" not in draft["data"]["trip"]
        assert "G103" not in post(client, draft, "export").json()["markdown"]
        plan = draft["data"]["draftTrip"]["rail"]
        assert rail.limits(plan) == ("2099-01-01 08:50", "2099-01-02 12:35")
        formal = post(client, draft, "apply").raise_for_status().json()
        assert formal["data"]["trip"]["rail"] == plan
        assert "option_id" not in json.dumps(formal)
        output = post(client, formal, "export", format="pdf").raise_for_status().json()
        for text in ("往返车次", "G103", "G102", "南京南", "¥116.00", "12306", "未代购"):
            assert text in output["markdown"] and text in output["previewText"]
    with TestClient(create_app(tmp_path, "trip-api-fixture")) as client:
        assert client.get(url, headers=AUTH).json() == formal
        restored = post(client, formal, "restore").raise_for_status().json()
        assert "rail" not in restored["data"]["trip"]
        assert restored["data"]["previousTrip"]["trip"]["rail"] == plan


@pytest.mark.parametrize("rows,status", [([], "empty"), ([row(seats="无")], "sold_out"), ([row(sale="N")], "unverified"),
                                        ([row(length="03:12")], "unverified"), (["bad", None, row(origin="AOH")], "unverified"),
                                        ([row(seats="候补")], "sold_out"), (None, "unavailable")])
def test_partial_failure_does_not_invent_availability_or_block_return(app, railway, rows, status):
    railway[0][("NJH", "HZH")] = rows
    with TestClient(app) as client:
        doc = document(client)
        results = lookup(client, doc)
        assert results["outbound"] == {"status": status, "options": []}
        assert results["inbound"]["status"] == "ready"
        draft = select(client, doc, results)
        assert draft["data"]["draftTrip"]["rail"]["outbound"] == []


@pytest.mark.parametrize("seats,status", [("待核实", "unverified"), ("无", "sold_out"), ("有", "ready")])
def test_availability_only_counts_trains_inside_the_selected_window(app, railway, seats, status):
    rows, _ = railway
    rows[("NJH", "HZH")] = [row("G110", "12:00", "13:30"), row("G111", "13:15", "14:45", seats=seats)]
    rows[("HZH", "NJH")] = [row("G112", "12:00", "13:30", origin="HGH", destination="NKH", seats="待核实"),
                            row("G113", "13:00", "14:30", origin="HGH", destination="NKH", seats="无")]
    with TestClient(app) as client:
        result = lookup(client, document(client), outbound_after="13:00", inbound_after="13:00")
        assert result["outbound"]["status"] == status
        assert [item["legs"][0]["number"] for item in result["outbound"]["options"]] == (["G111"] if status == "ready" else [])
        assert result["inbound"] == {"status": "sold_out", "options": []}


@pytest.mark.parametrize("start,end,origin,status", [("12:00", "13:30", "NKH", "sold_out"),
                                                     ("14:00", "15:30", "NKH", "sold_out"),
                                                     ("14:00", "15:30", "ZZZ", "unverified")])
def test_exact_station_ignores_other_terminals_but_not_unknown_codes(app, railway, start, end, origin, status):
    railway[0][("NJH", "HZH")] = [row("G110", start, end, origin=origin),
                                   row("G111", "13:15", "14:45", origin="NJH", seats="无")]
    railway[0][("HZH", "NJH")].append(row("G112", origin="HGH", destination="NJH", seats="无"))
    with TestClient(app) as client:
        result = lookup(client, document(client), origin="南京站", outbound_after="13:00")
        assert result["outbound"] == {"status": status, "options": []}
        assert result["inbound"] == {"status": "sold_out", "options": []}


@pytest.mark.parametrize("origin,status", [("南京站", "empty"), ("南京市", "filtered")])
def test_earlier_trains_only_count_for_the_requested_station_in_both_directions(app, railway, origin, status):
    # Both directions only serve 南京南 before the requested time.
    with TestClient(app) as client:
        result = lookup(client, document(client), origin=origin, outbound_after="14:00", inbound_after="14:00")
        assert result["outbound"] == result["inbound"] == {"status": status, "options": []}


@pytest.mark.parametrize("start", ["", "--:--", None])
def test_other_station_with_missing_departure_cannot_mask_exact_station_status(app, railway, start):
    rows, _ = railway
    for key, origin, destination in [(("NJH", "HZH"), "NKH", "HGH"), (("HZH", "NJH"), "HGH", "NKH")]:
        train = row(start=start or "", origin=origin, destination=destination)
        rows[key] = [train if start is not None else "|".join(train.split("|")[:8])]
    with TestClient(app) as client:
        doc = document(client)
        city = lookup(client, doc, origin="南京市")
        assert city["outbound"] == city["inbound"] == {"status": "unverified", "options": []}
        exact = lookup(client, doc, origin="南京站")
        assert exact["outbound"] == exact["inbound"] == {"status": "empty", "options": []}
        rows[("NJH", "HZH")].append(row("G113", origin="NJH", seats="无"))
        rows[("HZH", "NJH")].append(row("G114", origin="HGH", destination="NJH", seats="无"))
        sold = lookup(client, doc, origin="南京站")
        assert sold["outbound"] == sold["inbound"] == {"status": "sold_out", "options": []}


@pytest.mark.parametrize("blank", [" ", "\u3000", "\ufeff"])
def test_blank_station_names_leave_the_timetable_code_unverified(blank):
    names, stations = rail._stations(STATIONS.replace("|南京南|", f"|{blank}|"))
    assert blank not in names and "NKH" not in stations
    query = rail._TrainQuery(date.fromisoformat(START), "NJH", "HZH", stations, datetime(2098, 1, 1))
    assert rail._read_train(row(), query)[0] == "unknown_station"


@pytest.mark.parametrize("field,blank", [("origin", " "), ("fromStation", "\u3000"), ("toStation", "\t"), ("seat", "\ufeff")])
def test_blank_rail_fields_preserve_the_valid_backup_for_recovery(app, railway, field, blank):
    with TestClient(app) as client:
        doc = document(client, draft=False)
        draft = select(client, doc, lookup(client, doc))
        saved = post(client, draft, "apply").raise_for_status().json()
        plan = saved["data"]["trip"]["rail"]
        target = plan if field == "origin" else plan["outbound"][0]
        target[field] = blank
        path = app.state.store.conversations / (saved["id"] + ".json")
        damaged = json.dumps(saved).encode()
        path.write_bytes(damaged)
        url = f"/api/conversations/{saved['id']}"
        assert client.get(url, headers=AUTH).status_code == 503
        assert save(client, saved, saved["data"]).status_code == 503
        assert path.read_bytes() == damaged
        option, = client.get("/api/conversations/recovery", headers=AUTH).json()
        assert option["id"] == saved["id"] and option["token"]
        restored = client.post(url + "/recover", headers=AUTH, json={"token": option["token"]})
        assert restored.raise_for_status().json()["data"] == draft["data"]
        assert next((app.state.store.root / "recovered-originals").glob("*.json")).read_bytes() == damaged


def test_later_return_preserves_only_the_same_origin_outbound_and_its_original_timestamp(app, railway, monkeypatch):
    class Later(datetime):
        @classmethod
        def now(cls, tz=None):
            return super().now(tz) + timedelta(days=1)

    with TestClient(app) as client:
        doc = document(client)
        first = lookup(client, doc)
        draft = post(client, doc, "trains/select", outbound_id=first["outbound"]["options"][0]["option_id"]).json()
        formal = post(client, draft, "apply").raise_for_status().json()
        old = formal["data"]["trip"]["rail"]
        assert not old["inbound"] and old["queriedAt"] == {"outbound": first["queriedAt"]}
        monkeypatch.setattr(trip_api, "datetime", Later)
        railway[0][("NJH", "HZH")] = [row(seats="无")]
        assert "keep_id" not in lookup(client, formal, origin="南京站")["outbound"]
        second = lookup(client, formal)
        assert second["outbound"]["status"] == "sold_out" and not second["outbound"]["options"]
        keep = second["outbound"]["keep_id"]
        assert post(client, formal, "trains/select", inbound_id=keep).status_code == 409
        changed = post(client, formal, "trains/select", outbound_id=keep,
                       inbound_id=second["inbound"]["options"][0]["option_id"]).raise_for_status().json()
        current = post(client, changed, "apply").raise_for_status().json()
        plan = current["data"]["trip"]["rail"]
        assert plan["outbound"] == old["outbound"] and plan["inbound"][0]["number"] == "G102"
        assert plan["queriedAt"] == {"outbound": first["queriedAt"], "inbound": second["queriedAt"]}
        exported = post(client, current, "export").raise_for_status().json()["markdown"]
        assert first["queriedAt"] in exported and second["queriedAt"] in exported


def test_only_valid_queries_and_matching_fresh_options_are_accepted(app, railway, monkeypatch):
    with TestClient(app) as client:
        doc, other = document(client), document(client)
        for value in (None, "2099-02-29", "9999-12-31"):
            assert post(client, doc, "trains/search", origin="南京", departure_date=value).status_code == 422
        assert lookup(client, doc, origin="不匹配")["outbound"]["status"] == "unknown_station"
        assert lookup(client, doc, departure_date="2099-02-03")["inbound"]["status"] == "outside_window"
        assert lookup(client, doc, departure_date="2001-01-01")["outbound"]["status"] == "past"
        assert not railway[1]
        result = lookup(client, doc)
        token = result["outbound"]["options"][0]["option_id"]
        for current, field in ((other, "outbound_id"), (doc, "inbound_id")):
            assert post(client, current, "trains/select", **{field: token}).status_code == 409
        assert post(client, doc, "trains/select", outbound_id=token, fareFen=0).status_code == 422
        assert post(client, doc, "trains/select").status_code == 422
        assert lookup(client, doc, outbound_after="15:00")["outbound"]["status"] == "filtered"
        assert post(client, doc, "trains/select", outbound_id=token).status_code == 409
        new = lookup(client, doc)["inbound"]["options"][0]["option_id"]
        clock = trip_api.monotonic
        monkeypatch.setattr(trip_api, "monotonic", lambda: clock() + 310)
        assert post(client, doc, "trains/select", inbound_id=new).status_code == 409
        assert save(client, doc, doc["data"]).status_code == 200
        assert post(client, doc, "trains/search", origin="南京", departure_date=START).status_code == 409


def test_overnight_and_return_conflicts_leave_the_draft_editable(app, railway):
    rows = railway[0]
    rows[("NJH", "HZH")] = [row(start="23:00", end="06:30", length="07:30", fare="")]
    with TestClient(app) as client:
        doc = document(client)
        draft = select(client, doc, lookup(client, doc))
        leg = draft["data"]["draftTrip"]["rail"]["outbound"][0]
        assert leg["arrive"] == "2099-01-02 06:30" and "fareFen" not in leg
        error = post(client, draft, "apply").json()["detail"]
        assert error["code"] == "rail_conflict" and error["activity_id"] == "a"
        rows[("NJH", "HZH")] = [row()]
        rows[("HZH", "NJH")] = [row("G102", "11:40", "13:10", origin="HGH", destination="NKH")]
        draft = select(client, draft, lookup(client, draft))
        error = post(client, draft, "apply").json()["detail"]
        assert error["activity_id"] == "d" and "10:40" in error["message"]
        fixed = deepcopy(draft["data"])
        fixed["draft"][-1]["activities"][0]["time"] = "09:30"
        updated = save(client, draft, fixed).raise_for_status().json()
        assert post(client, updated, "apply").status_code == 200


@pytest.mark.parametrize("chat", [False, True])
@pytest.mark.parametrize("outbound", [True, False])
def test_apply_checks_new_lodging_routes_against_both_train_limits(app, railway, chat, outbound):
    maps = app.state.agents.tools = HotelMaps()
    maps.route_result["structuredContent"]["result"]["routes"][0]["duration"] = (120 if outbound else 45) * 60
    rows, _ = railway
    rows[("NJH", "HZH")] = [row(start="23:00", end="09:00", length="10:00")] if outbound else []
    rows[("HZH", "NJH")] = [] if outbound else [row("G102", "00:30", "02:00", origin="HGH", destination="NKH")]
    with TestClient(app) as client:
        doc = setup_document(client)
        days = doc["data"]["draft"]
        days[0 if outbound else 1]["activities"] = []
        if not outbound:
            days[0]["activities"][-1]["time"] = "22:00"
        stay = choose(client, save(client, doc, doc["data"]).raise_for_status().json())
        draft = select(client, stay, lookup(client, stay, buffer_minutes=0 if outbound else 60))
        if chat:
            plan = submission({"days": days}, identifiers=True)
            model = FakeModel([trip_route(days=2)], lambda _: reply(name="submit_trip", arguments=plan))
            draft = chat_trip(client, draft, model, "保留空白日和活动时间")
        failure = post(client, draft, "apply")
        assert failure.status_code == 422 and read(app, draft) == draft
        error = failure.json()["detail"]
        assert error["code"] == "rail_conflict" and error["activity_id"] == ("d" if outbound else "c")
        assert ("09:00" if outbound else "23:30") in error["message"] and "住宿" in error["message"]
        assert "往返车次" not in post(client, draft, "export").raise_for_status().json()["markdown"]

        # Exactly enough time to leave or return to the hotel is allowed.
        corrected = draft["data"]
        corrected["draft"][1 if outbound else 0]["activities"][-1]["time"] = "11:00" if outbound else "21:45"
        fixed = save(client, draft, corrected).raise_for_status().json()
        formal = post(client, fixed, "apply").raise_for_status().json()
        exported = post(client, formal, "export").raise_for_status().json()["markdown"]
        assert ("09:00 从住处出发" if outbound else "23:30 抵达住处") in exported


def test_train_change_but_not_ticket_reminder_rechecks_expired_lodging_route(app, railway):
    maps = app.state.agents.tools = HotelMaps()
    railway[0][("NJH", "HZH")] = [row(start="23:00", end="09:00", length="10:00")]
    with TestClient(app) as client:
        doc = setup_document(client)
        doc["data"]["draft"][0]["activities"] = []
        stay = choose(client, save(client, doc, doc["data"]).raise_for_status().json())
        chosen = select(client, stay, lookup(client, stay, buffer_minutes=0))
        formal = post(client, chosen, "apply").raise_for_status().json()

        def expire(data):
            expired = datetime.now(rail.BEIJING) - timedelta(days=2)
            data["trip"]["lodging"]["routes"]["2"]["departure"]["queriedAt"] = expired.isoformat()

        old = app.state.store.mutate(UUID(formal["id"]), expire).model_dump(mode="json")
        maps.route_result["structuredContent"]["result"]["routes"][0]["duration"] = 120 * 60
        maps.calls.clear()
        staged = stage(client, old, [ticket("d")]).raise_for_status().json()
        reminder = post(client, staged, "apply").raise_for_status().json()
        assert not maps.calls
        draft = select(client, reminder, lookup(client, reminder, buffer_minutes=15))
        assert post(client, draft, "apply").json()["detail"]["code"] == "rail_conflict"
        assert read(app, draft) == draft


def test_unchanged_legacy_put_and_dated_changes_cannot_forge_trains(app, railway):
    with TestClient(app) as client:
        original = document(client)
        draft = select(client, original, lookup(client, original))
        forged = deepcopy(draft["data"])
        forged["draftTrip"]["rail"]["outbound"][0]["fareFen"] = 10
        assert save(client, draft, forged).json()["detail"]["code"] == "rail_protected"
        cleared = {**draft["data"], "draft": None, "draftTrip": None, "draftCandidates": None}
        assert save(client, draft, cleared).json()["detail"]["code"] == "rail_protected"
        altered = deepcopy(draft["data"])
        altered["draftTrip"]["departureDate"] = "2099-01-02"
        del altered["draftTrip"]["rail"]
        changed = save(client, draft, altered).raise_for_status().json()
        assert changed["data"]["draftTrip"]["rail"] == draft["data"]["draftTrip"]["rail"]
        assert post(client, changed, "apply").json()["detail"]["code"] == "rail_conflict"
        removed = post(client, changed, "trains/select", remove=True).raise_for_status().json()
        assert "rail" not in removed["data"]["draftTrip"]
        assert post(client, removed, "discard").json()["data"]["trip"] == original["data"]["trip"]


def test_transfer_requires_the_same_station_and_sufficient_time(app, railway):
    rows, calls = railway
    rows[("NJH", "SHH")] = [row(destination="AOH")]
    rows[("SHH", "HZH")] = [row("G401", "07:59", "09:29", origin="AOH"), row("G402", "08:05", "09:35", origin="SHH")]
    rows[("HZH", "SHH")] = []
    with TestClient(app) as client:
        doc = document(client)
        result = lookup(client, doc, via="上海")
        assert result["outbound"]["status"] == "no_connection"
        assert calls == [("NJH", "SHH", START), ("SHH", "HZH", START), ("HZH", "SHH", END)]
        rows[("SHH", "HZH")].append(row("G403", "08:00", "09:30", origin="AOH"))
        options = lookup(client, doc, via="上海")
        legs = options["outbound"]["options"][0]["legs"]
        assert [leg["number"] for leg in legs] == ["G101", "G403"]
        assert select(client, doc, options)["data"]["draftTrip"]["rail"]["outbound"] == legs


def test_missing_transfer_departure_only_matters_at_a_possible_connecting_station(app, railway):
    rows, _ = railway
    rows[("NJH", "SHH")] = [row(destination="AOH")]
    rows[("SHH", "HZH")] = [row("G112", start="", origin="SHH")]
    rows[("HZH", "SHH")] = []
    with TestClient(app) as client:
        doc = document(client)
        assert lookup(client, doc, via="上海")["outbound"] == {"status": "no_connection", "options": []}
        rows[("SHH", "HZH")].append(row("G113", "08:00", "09:30", origin="AOH", seats="无"))
        assert lookup(client, doc, via="上海")["outbound"] == {"status": "sold_out", "options": []}
        for arrival, departure in (("AOH", "AOH"), ("AOH", "ZZZ"), ("ZZZ", "SHH")):
            rows[("NJH", "SHH")] = [row(destination=arrival)]
            rows[("SHH", "HZH")] = [row("G112", start="", origin=departure)]
            assert lookup(client, doc, via="上海")["outbound"] == {"status": "unverified", "options": []}


@pytest.mark.parametrize("origin,seats,status", [("AOH", "无", "sold_out"), ("AOH", "待核实", "unverified"),
                                                ("ZZZ", "有", "unverified")])
def test_only_connecting_trains_count_towards_transfer_availability(app, railway, origin, seats, status):
    rows, calls = railway
    rows[("NJH", "SHH")] = [row("G110", "13:15", "14:45", destination="AOH")]
    rows[("SHH", "HZH")] = [row("G111", "12:00", "13:30", origin="AOH"),
                             row("G112", "15:15", "16:45", origin=origin, seats=seats),
                             row("G113", "15:15", "16:45", origin="SHH", seats="待核实"),
                             row("G114", "18:46", "20:16", origin="AOH", seats="待核实"),
                             row("G115", "12:01", "13:31", origin="ZZZ")]
    rows[("HZH", "SHH")] = []
    with TestClient(app) as client:
        result = lookup(client, document(client), via="上海")
        assert result["outbound"] == {"status": status, "options": []}
        assert calls == [("NJH", "SHH", START), ("SHH", "HZH", START), ("HZH", "SHH", END)]


@pytest.mark.parametrize("seats,start,end,status", [("无", "15:15", "16:45", "sold_out"),
                                                   ("待核实", "15:15", "16:45", "unverified"),
                                                   ("无", "15:14", "16:44", "no_connection"),
                                                   ("待核实", "15:14", "16:44", "no_connection")])
def test_first_leg_availability_only_counts_reachable_transfers(app, railway, seats, start, end, status):
    rows, calls = railway
    first = row("D111", "13:15", "14:45", destination="AOH", seats=seats)
    early = row("D105", destination="AOH")
    rows[("SHH", "HZH")] = [row("D803", start, end, origin="AOH")]
    rows[("HZH", "SHH")] = []
    with TestClient(app) as client:
        doc = document(client)
        for trains in ([first], [first, early], [early, first]):
            rows[("NJH", "SHH")] = trains
            assert lookup(client, doc, via="上海")["outbound"] == {"status": status, "options": []}
        assert calls.count(("SHH", "HZH", START)) == 3


def test_sold_out_transfer_requires_a_confirmed_station_on_both_legs(app, railway):
    rows, _ = railway
    rows[("HZH", "SHH")] = []
    with TestClient(app) as client:
        doc = document(client)
        for arrival, departure in (("ZZZ", "AOH"), ("AOH", "ZZZ")):
            rows[("NJH", "SHH")] = [row(destination=arrival, seats="无")]
            rows[("SHH", "HZH")] = [row("G112", "08:00", "09:30", origin=departure, seats="无")]
            assert lookup(client, doc, via="上海")["outbound"] == {"status": "unverified", "options": []}


def test_transfer_keeps_all_matching_pairs_including_the_four_hour_limit(app, railway):
    rows, calls = railway
    rows[("NJH", "SHH")] = [row("G110", "10:00", "11:30", destination="AOH"),
                             row("G111", "13:30", "15:00", destination="AOH"),
                             row("G114", "13:30", "15:00", destination="AOH", seats="无"),
                             row("G115", "13:30", "15:00", destination="AOH", seats="待核实")]
    rows[("SHH", "HZH")] = [row("G112", "15:30", "17:00", origin="AOH"),
                             row("G113", "15:31", "17:01", origin="AOH")]
    rows[("HZH", "SHH")] = []
    with TestClient(app) as client:
        result = lookup(client, document(client), via="上海")
        pairs = [tuple(leg["number"] for leg in option["legs"]) for option in result["outbound"]["options"]]
        assert sorted(pairs) == [("G110", "G112"), ("G111", "G112"), ("G111", "G113")]
        assert calls.count(("SHH", "HZH", START)) == 1


def test_station_seat_and_clock_validation():
    _, stations = rail._stations(STATIONS)
    query = rail._TrainQuery(date(2099, 1, 1), "NJH", "HZH", stations, datetime(2099, 1, 1, 3))
    def read(value):
        return rail._read_train(value, query)
    assert read(row(start="01:01", end="02:31"))[0] == "past"
    assert read(row(seats="未知"))[0] == "unverified"
    assert read(row(fare="O011600021O013000020"))[1].fareFen is None
    assert read(row(fare="O000000021"))[1].fareFen is None
    assert rail._fare("10069000121006903000", "W") == 6900
    assert rail._station("南京南站", {"南京": "NJH", "南京南": "NKH"}) == "NKH"


def test_chat_uses_only_the_selected_time_window_and_keeps_train_details_local(app, railway):
    with TestClient(app) as client:
        doc = document(client, draft=False)
        draft = select(client, doc, lookup(client, doc))
        formal = post(client, draft, "apply").json()
        request = submission({"days": formal["data"]["days"][:1]}, identifiers=True)
        identifier = UUID(doc["id"])
        state, model = client.portal.call(run_service, app, identifier, request)
        assert state["status"] == "completed"
        context = json.loads(model.planner_calls[0][-1]["content"])["current_trip"]["trip"]
        assert context["trainWindow"]["earliestStart"] == "2099-01-01 08:30"
        assert "rail" not in context and "G101" not in str(model.executor_calls)
        saved = app.state.store.get(identifier).data
        assert saved["draftTrip"]["rail"] == formal["data"]["trip"]["rail"]
        assert rail.conflict(saved["draft"], saved["draftTrip"])


def test_train_changes_preserve_lodging_and_user_selected_public_transport(app, railway):
    with TestClient(app) as client:
        app.state.agents.tools = OptionsTools()
        doc = setup_document(client, mode="transit")
        chosen = select_transit(client, doc, 2)
        formal = post(client, chosen, "apply").raise_for_status().json()
        maps = app.state.agents.tools = HotelMaps()
        stay = choose(client, formal, nightly_cost_fen=39950)
        hotel = post(client, stay, "apply").raise_for_status().json()
        hotel_meta = hotel["data"]["trip"]["lodging"]
        prior_calls = deepcopy(maps.calls)
        updated = select(client, hotel, lookup(client, hotel))
        applied = post(client, updated, "apply").raise_for_status().json()
        assert applied["data"]["trip"]["lodging"] == hotel_meta
        assert applied["data"]["days"] == hotel["data"]["days"]
        assert applied["data"]["days"][0]["activities"][1]["incomingRoute"]["selection"] == "user"
        assert applied["data"]["favorites"] == hotel["data"]["favorites"]
        assert applied["data"]["candidates"] == hotel["data"]["candidates"]
        price = post(client, applied, "lodging", nightly_cost_fen=31000).raise_for_status().json()
        assert post(client, price, "apply").raise_for_status().json()["data"]["trip"]["rail"] == applied["data"]["trip"]["rail"]
        assert maps.calls == prior_calls


def test_overnight_return_does_not_change_departure_dates(app, railway):
    railway[0][("HZH", "NJH")] = [row("G102", "22:20", "01:30", "03:10", origin="HGH", destination="NKH")]
    with TestClient(app) as client:
        doc = document(client)
        draft = select(client, doc, lookup(client, doc))
        applied = post(client, draft, "apply").raise_for_status().json()
        meta = applied["data"]["trip"]
        assert meta["departureDate"] == START and meta["rail"]["inbound"][0]["arrive"] == "2099-01-03 01:30"
        assert rail.limits(meta["rail"])[1] == "2099-01-02 21:20"
        assert "2099-01-03 01:30" in post(client, applied, "export").json()["markdown"]


def test_rescheduling_hides_stale_limits_and_requires_explicit_selection_or_removal(app, railway):
    with TestClient(app) as client:
        doc = document(client)
        draft = select(client, doc, lookup(client, doc))
        formal = post(client, draft, "apply").raise_for_status().json()
        data = deepcopy(formal["data"])
        data.update(draft=deepcopy(data["days"]), draftTrip={**data["trip"], "departureDate": END})
        changed = save(client, formal, data).raise_for_status().json()
        assert not rail.dates_match(changed["data"]["draftTrip"]["rail"], END, 2)
        assert post(client, changed, "apply").json()["detail"]["code"] == "rail_conflict"
        assert post(client, changed, "trains/search", origin="南京", departure_date=START).status_code == 422
        result = lookup(client, changed, departure_date=END)
        assert all("keep_id" not in result[direction] for direction in ("outbound", "inbound"))
        assert result["inbound"]["status"] == "outside_window"
        replacement = select(client, changed, result)
        current = post(client, replacement, "apply").raise_for_status().json()
        assert current["data"]["trip"]["rail"]["outbound"][0]["depart"][:10] == END
        assert current["data"]["trip"]["rail"]["inbound"] == []
        assert current["data"]["previousTrip"]["trip"] == formal["data"]["trip"]


def test_station_suffix_requests_the_exact_station_and_duplicate_rows_collapse(app, railway):
    railway[0][("NJH", "HZH")] = [row(), row(), row("G301", origin="NJH")]
    with TestClient(app) as client:
        doc = document(client)
        assert len(lookup(client, doc)["outbound"]["options"]) == 2
        exact = lookup(client, doc, origin="南京站")
        assert [option["legs"][0]["number"] for option in exact["outbound"]["options"]] == ["G301"]
        assert not exact["inbound"]["options"]


def test_timetable_unavailable_preserves_existing_draft_and_never_follows_a_login(app, monkeypatch):
    requests = []
    def login(request):
        requests.append(request.url.path)
        return httpx.Response(302, headers={"location": "/otn/resources/login.html"})
    monkeypatch.setattr(rail, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(login)))
    with TestClient(app) as client:
        doc = document(client)
        response = post(client, doc, "trains/search", origin="南京", departure_date=START)
        assert response.status_code == 502 and response.json()["detail"]["code"] == "rail_unavailable"
        assert requests == ["/otn/leftTicket/init"]
        assert client.get("/api/conversations/" + doc["id"], headers=AUTH).json() == doc
