"""All departure boards, inventory and provider keys in this module are synthetic."""
import asyncio
from copy import deepcopy
from datetime import datetime, timedelta
import json
from uuid import UUID

from fastapi.testclient import TestClient
import httpx
import pytest

from supertravel_server import intercity, intercity_sources as sources, rail, shared_tools_server
from supertravel_server.app import create_app
from supertravel_server.shared_tools import SharedTools
from .test_candidate_agents import run_service
from .test_rail import END, START, lookup, railway, select
from .test_trip_api import AUTH, app, save
from .test_trip_identity import submission
from .test_trip_mutations import document, post, read


URL = "https://inventory.example.test/query/"
TOKEN = "test-only-provider-token"


def onboard(query):
    day = query["date"]
    outbound = query["origin"] == "南京"
    flight = query["mode"] == "flight"
    stop = "机场" if flight else "客运站"
    number = ("ZZ" if flight else "B") + ("101" if outbound else "102")
    leg = dict(number=number, fromStation=query["origin"] + stop, toStation=query["destination"] + stop,
               depart=day + (" 05:40" if outbound else " 13:00"), arrive=day + (" 07:55" if outbound else " 16:00"),
               seat="测试舱" if flight else "普通座", remaining="8", fareFen=22230 if flight else 5000)
    return {**query, "source": "离线测试", "status": "ready",
            "checkedAt": datetime.now(rail.BEIJING).isoformat(), "legs": [leg]}


@pytest.fixture
def relay(app, monkeypatch):
    for key in (*sources.SETTINGS, *shared_tools_server.KEY_NAMES):
        monkeypatch.delenv(key, raising=False)

    def connect(**settings):
        for name, value in settings.items():
            monkeypatch.setenv(name, value)
        service = shared_tools_server.create_app()
        app.state.agents.tools = SharedTools("http://127.0.0.1", transport=httpx.ASGITransport(app=service))
        return service

    async def forbidden(*args, **kwargs):
        pytest.fail("Unexpected provider call")

    monkeypatch.setattr(sources, "_post", forbidden)
    return connect


@pytest.fixture
def gateway(relay, monkeypatch):
    requests = []

    async def handle(url, *, headers, json):
        assert url == URL and headers == {"Authorization": f"Bearer {TOKEN}"}
        requests.append(json)
        return onboard(json)

    monkeypatch.setattr(sources, "_post", handle)
    relay(STA_INTERCITY_URL=URL, STA_INTERCITY_TOKEN=TOKEN)
    return requests


def test_mixed_sources_survive_draft_apply_export_restart_remove_and_restore(app, gateway, tmp_path):
    with TestClient(app) as client:
        doc = document(client, draft=False)
        url = "/api/conversations/" + doc["id"]
        flight = lookup(client, doc, mode="flight")
        assert read(app, doc) == doc
        assert sorted(gateway, key=lambda item: item["date"]) == [
            dict(mode="flight", origin="南京", destination="杭州", date=START),
            dict(mode="flight", origin="杭州", destination="南京", date=END)]
        outbound = flight["outbound"]["options"][0]
        assert TOKEN not in str(flight) and URL not in str(flight)
        draft = post(client, doc, "trains/select", outbound_id=outbound["option_id"]).raise_for_status().json()
        assert draft["data"]["draftTrip"]["rail"]["outbound"] == outbound["legs"]
        assert "ZZ101" not in post(client, draft, "export").json()["markdown"]
        coach = lookup(client, draft, mode="bus")
        draft = post(client, draft, "trains/select", outbound_id=coach["outbound"]["keep_id"],
                     inbound_id=coach["inbound"]["options"][0]["option_id"]).raise_for_status().json()
        plan = draft["data"]["draftTrip"]["rail"]
        assert plan["queriedAt"] == {"outbound": flight["queriedAt"], "inbound": coach["queriedAt"]}
        assert plan["outbound"][0]["mode"] == "flight" and plan["inbound"][0]["mode"] == "bus"
        assert rail.limits(plan) == (START + " 08:55", END + " 12:00")
        assert "option_id" not in str(draft) and TOKEN not in str(draft)
        forged = deepcopy(draft["data"])
        forged["draftTrip"]["rail"]["inbound"][0]["fareFen"] = 1
        assert save(client, draft, forged).json()["detail"]["code"] == "rail_protected"
        formal = post(client, draft, "apply").raise_for_status().json()
        exported = post(client, formal, "export", format="pdf").raise_for_status().json()
        for field in ("previewText", "markdown"):
            text = exported[field]
            assert all(label in text for label in ("往返交通", "航班", "ZZ101", "大巴", "B102", "¥222.30",
                                                    "¥50.00", "¥25.00", "离线测试", "未代购"))
            assert "12306" not in text and "¥297.30" not in text
    with TestClient(create_app(tmp_path, "trip-api-fixture")) as client:
        assert client.get(url, headers=AUTH).json() == formal
        removed = post(client, formal, "trains/select", remove=True).raise_for_status().json()
        assert "rail" not in removed["data"]["draftTrip"]
        assert post(client, removed, "discard").json()["data"]["trip"]["rail"] == plan
        restored = post(client, client.get(url, headers=AUTH).json(), "restore").raise_for_status().json()
        assert "rail" not in restored["data"]["trip"]
        assert restored["data"]["previousTrip"]["trip"]["rail"] == plan


@pytest.mark.parametrize("mode", ["flight", "bus"])
def test_legacy_train_choice_is_retained_across_modes(app, gateway, railway, mode):
    with TestClient(app) as client:
        doc = document(client)
        old = lookup(client, doc)
        draft = post(client, doc, "trains/select", outbound_id=old["outbound"]["options"][0]["option_id"]).json()
        assert "keep_id" not in lookup(client, draft, origin="上海", mode=mode)["outbound"]
        result = lookup(client, draft, mode=mode)
        mixed = post(client, draft, "trains/select", outbound_id=result["outbound"]["keep_id"],
                     inbound_id=result["inbound"]["options"][0]["option_id"]).raise_for_status().json()
        formal = post(client, mixed, "apply").raise_for_status().json()
        assert formal["data"]["trip"]["rail"]["outbound"] == draft["data"]["draftTrip"]["rail"]["outbound"]
        exported = post(client, formal, "export").json()["markdown"]
        assert "12306" in exported and "离线测试" in exported and "G101" in exported
        trains = lookup(client, formal)
        assert "keep_id" in trains["inbound"]
        assert "mode" not in trains["outbound"]["options"][0]["legs"][0]


@pytest.mark.parametrize("settings", [{}, {"STA_INTERCITY_URL": URL}, {"STA_INTERCITY_TOKEN": TOKEN},
                                      {"STA_INTERCITY_URL": "http://example.test", "STA_INTERCITY_TOKEN": TOKEN},
                                      {"STA_INTERCITY_URL": URL + "?key=x", "STA_INTERCITY_TOKEN": TOKEN}])
def test_missing_unsafe_or_incomplete_config_never_calls_providers(app, relay, settings):
    if settings:
        settings["JUHE_FLIGHT_API_KEY"] = "no-unexpected-fallback"
    relay(**settings)
    with TestClient(app) as client:
        doc = document(client)
        result = lookup(client, doc, mode="flight")
        assert result["outbound"] == result["inbound"] == {"status": "not_configured", "options": []}
        assert read(app, doc) == doc


def test_unknown_mode_missing_date_and_transfers_do_not_disclose_queries(app, gateway):
    with TestClient(app) as client:
        doc = document(client)
        for overrides in ({"mode": "taxi"}, {"departure_date": None}, {"via": "上海"}, {"source": URL}):
            payload = {"mode": "flight", "origin": "南京", "departure_date": START, **overrides}
            assert post(client, doc, "trains/search", **payload).status_code == 422
        for origin in ("杭州", "南京站", "南京禄口机场", "南京市中山路1号", "http://example.test"):
            assert lookup(client, doc, mode="bus", origin=origin)["outbound"]["status"] == "unknown_station"
        assert lookup(client, doc, mode="flight", departure_date="2000-01-01")["inbound"]["status"] == "past"
        app.state.agents.tools_settings_error = "unreadable"
        assert lookup(client, doc, mode="flight")["inbound"]["status"] == "not_configured"
        assert not gateway
        assert read(app, doc) == doc


@pytest.mark.parametrize("kind", ["mode", "origin", "destination", "date", "date_in_leg", "sold", "seat",
                                   "stale", "future", "naive", "fare", "source", "bad_time", "unknown_fields"])
def test_relay_claims_are_rechecked_before_option_ids_are_issued(app, kind):
    def handler(request):
        assert request.url.path == "/v1/intercity"
        assert request.method == "POST" and not request.headers.get("Authorization")
        query = json.loads(request.content)
        assert set(query) == {"origin", "destination", "mode", "date"}
        body = onboard(query)
        if query["origin"] == "南京":
            leg = body["legs"][0]
            if kind in ("mode", "origin", "destination", "date"):
                body[kind] = {"mode": "flight", "origin": "北京", "destination": "上海", "date": END}[kind]
            elif kind == "date_in_leg":
                leg.update(depart=END + " 06:30", arrive=END + " 09:00")
            elif kind == "bad_time":
                leg["arrive"] = leg["depart"]
            elif kind == "sold":
                leg["remaining"] = "0"
            elif kind == "seat":
                del leg["seat"]
            elif kind in ("stale", "future"):
                body["checkedAt"] = (datetime.now(rail.BEIJING) + timedelta(minutes=5 if kind == "future" else -5)).isoformat()
            elif kind == "naive":
                body["checkedAt"] = datetime.now().isoformat()
            elif kind == "fare":
                leg["fareFen"] = True
            elif kind == "source":
                body["source"] = "https://example.test/"
            elif kind == "unknown_fields":
                leg["option_id"] = "not-issued"
        return httpx.Response(200, json=body)

    app.state.agents.tools = SharedTools("https://relay.example.test", transport=httpx.MockTransport(handler))
    with TestClient(app) as client:
        doc = document(client)
        result = lookup(client, doc, mode="bus")
        assert result["outbound"] == {"status": "unverified", "options": []}
        assert result["inbound"]["status"] == "ready"
        assert post(client, doc, "trains/select", outbound_id="not-issued").status_code == 409
        assert not select(client, doc, result)["data"]["draftTrip"]["rail"]["outbound"]


def test_latest_query_direction_service_and_inventory_age_bind_selection(app, gateway, monkeypatch):
    with TestClient(app) as client:
        doc = document(client)
        first = lookup(client, doc, mode="bus")["outbound"]["options"][0]["option_id"]
        result = lookup(client, doc, mode="flight", inbound_after="13:01")
        assert result["inbound"] == {"status": "filtered", "options": []}
        current = result["outbound"]["options"][0]["option_id"]
        assert post(client, doc, "trains/select", outbound_id=first).status_code == 409
        assert post(client, doc, "trains/select", inbound_id=current).status_code == 409
        assert post(client, doc, "trains/select", outbound_id=current, fareFen=1).status_code == 422
        with monkeypatch.context() as patch:
            patch.setattr(intercity, "fresh", lambda _: False)
            assert post(client, doc, "trains/select", outbound_id=current).status_code == 409
        app.state.agents.tools = object()
        assert post(client, doc, "trains/select", outbound_id=current).status_code == 409
        assert lookup(client, doc, mode="flight")["outbound"]["status"] == "not_configured"
        assert read(app, doc) == doc


def test_duplicate_rows_do_not_hide_alternatives_and_clock_has_a_browser_readable_offset(app, relay, monkeypatch):
    async def supply(url, *, headers, json):
        result = onboard(json)
        first, = result["legs"]
        result["checkedAt"] = datetime.now(rail.BEIJING).strftime("%Y-%m-%dT%H:%M:%S%z")
        result["legs"] = [first, first, first, {**first, "number": "ZZ300"}, {**first, "number": "ZZ301"},
                          {**first, "number": "ZZ302"}]
        return result

    monkeypatch.setattr(sources, "_post", supply)
    relay(STA_INTERCITY_URL=URL, STA_INTERCITY_TOKEN=TOKEN)
    with TestClient(app) as client:
        doc = document(client)
        result = lookup(client, doc, mode="flight")
        options = result["outbound"]["options"]
        assert [row["legs"][0]["number"] for row in options] == ["ZZ101", "ZZ300", "ZZ301"]
        assert all(row["legs"][0]["checkedAt"].endswith("+08:00") for row in options)


def test_changing_service_during_search_discards_late_replies(app, relay, monkeypatch):
    async def supply(url, *, headers, json):
        app.state.agents.tools = object()
        return onboard(json)

    monkeypatch.setattr(sources, "_post", supply)
    relay(STA_INTERCITY_URL=URL, STA_INTERCITY_TOKEN=TOKEN)
    with TestClient(app) as client:
        doc = document(client)
        response = post(client, doc, "trains/search", mode="flight", origin="南京", departure_date=START)
        assert response.status_code == 409 and response.json()["detail"]["code"] == "rail_expired"
        assert read(app, doc) == doc


def test_activity_conflicts_and_date_changes_stay_in_draft(app, gateway):
    with TestClient(app) as client:
        doc = document(client)
        draft = select(client, doc, lookup(client, doc, mode="flight", buffer_minutes=66))
        issue = post(client, draft, "apply").json()["detail"]
        assert issue["code"] == "rail_conflict" and issue["activity_id"] == "a"
        data = deepcopy(draft["data"])
        data["draftTrip"]["departureDate"] = END
        changed = save(client, draft, data).raise_for_status().json()
        assert post(client, changed, "apply").json()["detail"]["code"] == "rail_conflict"
        assert post(client, changed, "discard").json()["data"]["trip"] == doc["data"]["trip"]


def test_agent_only_receives_time_limits_without_flight_or_credentials(app, gateway):
    with TestClient(app) as client:
        doc = document(client, draft=False)
        draft = select(client, doc, lookup(client, doc, mode="flight"))
        formal = post(client, draft, "apply").raise_for_status().json()
        request = submission({"days": formal["data"]["days"][:1]}, identifiers=True)
        state, model = client.portal.call(run_service, app, UUID(doc["id"]), request)
        assert state["status"] == "completed"
        context = json.loads(model.planner_calls[0][-1]["content"])["current_trip"]["trip"]
        assert context["trainWindow"]["earliestStart"] == START + " 08:55" and "rail" not in context
        assert all(text not in str(model.executor_calls) for text in ("ZZ101", "离线测试", "22230", TOKEN))
        assert read(app, formal)["data"]["draftTrip"]["rail"] == formal["data"]["trip"]["rail"]


def test_flight_schedule_checks_airports_dates_segments_and_never_issues_selection(app, relay, monkeypatch):
    calls = []

    async def timetable(url, *, data):
        calls.append(data)
        assert url == sources.FLIGHTS
        if data["departure"] == "HGH":
            return {"error_code": 10012}
        row = dict(departure="NKG", arrival="HGH", departureName="南京测试机场", arrivalName="杭州测试机场",
                   departureDate=START, departureTime="20:10", arrivalDate=END, arrivalTime="00:10",
                   ticketPrice=666.5, transferNum=1, flightNo="ZZ109", remaining="9", seat="不采纳")
        rows = [None, {}, {**row, "departure": "PVG"}, {**row, "departureDate": END},
                {**row, "transferNum": 2}, {**row, "segments": [row]}, row]
        return {"error_code": 0, "result": {"orderid": "PRIVATE_VALUE", "flightInfo": rows}}

    monkeypatch.setattr(sources, "_post", timetable)
    relay(JUHE_FLIGHT_API_KEY=TOKEN)
    with TestClient(app) as client:
        doc = document(client)
        assert lookup(client, doc, mode="flight", origin="未知城市")["outbound"]["status"] == "unknown_station"
        assert not calls
        result = lookup(client, doc, mode="flight")
        assert sorted(calls, key=lambda d: d["departureDate"]) == [
            dict(key=TOKEN, departure="NKG", arrival="HGH", departureDate=START, maxSegments="1"),
            dict(key=TOKEN, departure="HGH", arrival="NKG", departureDate=END, maxSegments="1")]
        assert result["inbound"] == {"status": "quota", "options": []}
        assert result["outbound"] == {"status": "reference", "options": [], "references": [{
            "source": "聚合数据", "number": "ZZ109", "fromStation": "南京测试机场", "toStation": "杭州测试机场",
            "depart": START + " 20:10", "arrive": END + " 00:10", "price": "666.5"}]}
        assert TOKEN not in str(result) and "PRIVATE_VALUE" not in str(result)
        assert post(client, doc, "trains/select", outbound_id="ZZ109").status_code == 409
        assert read(app, doc) == doc


def test_coach_reference_never_invents_date_duration_price_or_availability(app, relay, monkeypatch):
    async def timetable(url, *, data):
        assert url == sources.COACHES and set(data) == {"appkey", "start", "end"}
        assert data["appkey"] == TOKEN
        if data["start"] == "杭州":
            return {"status": "203"}
        row = dict(startcity="南京市", endcity="杭州", startstation="南京客运站", endstation="杭州客运站",
                   starttime="07:05", price="48", bustype="测试大巴", distance="500")
        return {"status": 0, "result": [{**row, "startcity": "上海"}, {**row, "starttime": "07:99"}, row,
                                       {**row, "starttime": "12:10", "price": "不详"}, {**row, "starttime": "07:00"}]}

    monkeypatch.setattr(sources, "_post", timetable)
    relay(JISU_BUS_API_KEY=TOKEN)
    with TestClient(app) as client:
        doc = document(client)
        result = lookup(client, doc, mode="bus", outbound_after="07:05")
        assert result["inbound"] == {"status": "empty", "options": []}
        assert result["outbound"] == {"status": "reference", "options": [], "references": [
            dict(source="极速数据", fromStation="南京客运站", toStation="杭州客运站", depart="07:05", price="48"),
            dict(source="极速数据", fromStation="南京客运站", toStation="杭州客运站", depart="12:10")]}
        assert post(client, doc, "trains/select", outbound_id="07:05").status_code == 409
        assert read(app, doc) == doc


@pytest.mark.parametrize("status", ["empty", "sold_out", "unverified", "quota", "unavailable"])
def test_non_ready_inventory_is_never_selectable(app, relay, monkeypatch, status):
    async def supply(url, *, headers, json):
        assert url == URL
        reply = onboard(json)
        return {**reply, "status": status, "legs": []}

    monkeypatch.setattr(sources, "_post", supply)
    relay(STA_INTERCITY_URL=URL, STA_INTERCITY_TOKEN=TOKEN, JISU_BUS_API_KEY="no-fallback")
    with TestClient(app) as client:
        doc = document(client)
        result = lookup(client, doc, mode="bus")
        assert result["outbound"] == result["inbound"] == {"status": status, "options": []}
        assert read(app, doc) == doc


@pytest.mark.parametrize("settings,flight,bus,connected", [
    ({"JUHE_FLIGHT_API_KEY": TOKEN}, "juhe", "off", True),
    ({"JISU_BUS_API_KEY": TOKEN}, "off", "jisu", True),
    ({"JUHE_FLIGHT_API_KEY": TOKEN, "JISU_BUS_API_KEY": TOKEN}, "juhe", "jisu", True),
    ({"STA_INTERCITY_TOKEN": TOKEN, "STA_INTERCITY_URL": URL}, "gateway", "gateway", True),
    ({"STA_INTERCITY_TOKEN": TOKEN, "JUHE_FLIGHT_API_KEY": TOKEN}, "invalid", "invalid", False),
    ({"STA_INTERCITY_TOKEN": TOKEN, "STA_INTERCITY_URL": "http://not-local.example.test"}, "invalid", "invalid", False),
])
def test_only_intercity_config_reports_capabilities_without_agent_tools_or_billable_checks(
        app, relay, settings, flight, bus, connected):
    relay(**settings)
    with TestClient(app, headers=AUTH) as client:
        status = client.get("/api/tools/status").raise_for_status().json()
        check = client.post("/api/tools/check").raise_for_status().json()
        assert status["intercity"] == check["intercity"] == {"flight": flight, "bus": bus}
        assert check["connected"] == connected and check["toolCount"] == 0
        assert client.portal.call(app.state.agents.tools.list_tools) == []
        assert all(secret not in str([status, check]) for secret in (TOKEN, URL, "api.jisuapi", "apis.juhe"))


def test_untrusted_service_cannot_supply_provider_urls_or_unrelated_status_keys(app):
    def malformed(request):
        return httpx.Response(200, json={"providers": [], "tools": [], "intercity": {"flight": URL, "bus": TOKEN}})

    app.state.agents.tools = SharedTools("https://relay.example.test", transport=httpx.MockTransport(malformed))
    with TestClient(app, headers=AUTH) as client:
        for response in (client.get("/api/tools/status"), client.post("/api/tools/check")):
            assert response.status_code == 502 and TOKEN not in response.text and URL not in response.text


def test_service_is_outside_agent_catalog_and_shares_limits_and_redaction(relay, monkeypatch):
    async def supply(url, *, headers, json):
        return {**onboard(json), "source": TOKEN}

    monkeypatch.setattr(sources, "_post", supply)
    monkeypatch.setenv("STA_INTERCITY_TOKEN", TOKEN)
    monkeypatch.setenv("STA_INTERCITY_URL", URL)
    with TestClient(shared_tools_server.create_app(per_minute=3)) as client:
        assert client.get("/v1/tools").json()["tools"] == []
        query = dict(mode="flight", origin="南京", destination="杭州", date=START)
        assert client.post("/v1/intercity", json={**query, "url": URL}).status_code == 422
        assert client.post("/v1/intercity", json={**query, "origin": "杭" * 9000}).status_code == 413
        response = client.post("/v1/intercity", json=query)
        assert response.status_code == 502 and TOKEN not in response.text
        assert client.post("/v1/call", json={}).status_code == 429


@pytest.mark.parametrize("status,expected", [(302, "unavailable"), (403, "unavailable"),
                                            (429, "quota"), (503, "unavailable"), (200, "unverified")])
def test_provider_http_failure_or_oversized_body_no_redirect_retry_or_fallback(monkeypatch, status, expected):
    seen = []

    async def handle(request):
        seen.append(request)
        assert request.method == "POST" and str(request.url) == URL
        assert request.headers["Authorization"] == f"Bearer {TOKEN}"
        assert json.loads(request.content) == query.model_dump()
        return httpx.Response(status, headers={"location": "https://other.example.test"},
                              content=b"x" * (2 * 1024 * 1024 + 1) if status == 200 else b"")

    original = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(handle), **kw))
    query = intercity.Query(mode="flight", origin="南京", destination="杭州", date=START)
    result = asyncio.run(sources.lookup(query, dict(STA_INTERCITY_URL=URL, STA_INTERCITY_TOKEN=TOKEN, JUHE_FLIGHT_API_KEY="no")))
    assert len(seen) == 1 and result == {**query.model_dump(), "status": expected}
