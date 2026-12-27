import asyncio
from copy import deepcopy
import json

import pytest

from supertravel_server.trips import Place, TripRequest, TripResearch, to_wgs84, validate_result
from supertravel_server.mcp_client import ToolError
from .test_agents import FakeModel, finish, reply, route, session_for


# A public POI field subset from the successful Baidu MCP shape probe; no raw log or credential.
BAIDU_POI = {"uid": "69750ad0eca032122fb96d67", "name": "断桥残雪", "address": "杭州市西湖区北山街", "city": "杭州市",
             "location": {"lat": 30.264614117876146, "lng": 120.15826108679033}}
BAIDU_RESULT = {"isError": False, "content": [{"type": "text", "text": json.dumps({"status": 0, "results": [BAIDU_POI]})}]}
PLACE_ID = "baidu:" + BAIDU_POI["uid"]


class Maps:
    def __init__(self, result=None, names=None):
        self.result = result or BAIDU_RESULT
        self.names = names if names is not None else ["baidu_map_search_places", "amap_maps_text_search"]
        self.calls = []

    async def list_tools(self):
        return [{"name": name, "inputSchema": {"type": "object"}} for name in self.names]

    async def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        return deepcopy(self.result)


def submitted(place_id=PLACE_ID):
    return {"summary": "固定测试行程；时间为建议，营业和预约待确认。", "days": [{"day": 1, "title": "西湖漫步", "subtitle": "湖畔的一天",
        "activities": [{"place_id": place_id, "time": "09:00", "duration_minutes": 60, "description": "沿湖慢行；开放情况出发前确认。"}]}]}


def trip_route(steps=None, **constraints):
    return reply(name="route_request", arguments={"kind": "plan", "content": "先查真实地点再生成。", "steps": steps or ["查询并提交一天行程"],
                                                  "trip": {"destination": "杭州", "days": 1, **constraints}})


def execute_trip(messages):
    if messages[-1]["role"] == "tool":
        return reply(name="submit_trip", arguments=submitted())
    return reply(name="search_trip_places", arguments={"query": "断桥残雪"})


def known_trip():
    async def build():
        research = TripResearch(Maps(), "杭州")
        await research.search("断桥残雪")
        return research.submit(submitted(), TripRequest(destination="杭州", days=1))
    return asyncio.run(build())


def test_baidu_search_pins_city_normalizes_observed_result_and_ignores_unusable_rows():
    async def run():
        wrong_city = {**BAIDU_POI, "uid": "other", "city": "北京市"}
        malformed = {**BAIDU_POI, "uid": "bad", "location": {"lat": True, "lng": 120}}
        result = {"content": [{"type": "text", "text": json.dumps({"status": 0, "results": [wrong_city, malformed, BAIDU_POI, BAIDU_POI]})}]}
        tools = Maps(result)
        research = TripResearch(tools, "杭州")
        places = await research.search("断桥残雪")
        assert len(places) == 1 and places[0]["id"] == PLACE_ID
        assert places[0]["longitude"] != BAIDU_POI["location"]["lng"]
        assert places[0]["coordinateSystem"] == "wgs84"
        assert set(places[0]) == {"id", "name", "address", "latitude", "longitude", "coordinateSystem", "provider", "sourceLocation"}
        assert places[0]["sourceLocation"] == {"latitude": BAIDU_POI["location"]["lat"], "longitude": BAIDU_POI["location"]["lng"], "coordinateSystem": "bd09ll"}
        assert tools.calls == [("baidu_map_search_places", {"query": "断桥残雪", "region": "杭州"})]
    asyncio.run(run())


def test_amap_search_uses_official_fields_and_falls_back_only_when_baidu_is_absent():
    async def run():
        tools = Maps({"structuredContent": {"pois": [{"id": "B00001", "name": "天安门", "cityname": "北京市", "location": "116.404,39.915", "address": []}]}}, ["amap_maps_text_search"])
        research = TripResearch(tools, "北京")
        places = await research.search("天安门")
        assert places[0]["id"] == "amap:B00001" and places[0]["address"] == ""
        assert tools.calls == [("amap_maps_text_search", {"keywords": "天安门", "city": "北京"})]
        assert places[0]["longitude"] == pytest.approx(116.3977555, abs=0.0000002)
        assert places[0]["latitude"] == pytest.approx(39.9135957, abs=0.0000002)
    asyncio.run(run())


def test_coordinate_conversion_matches_original_implementation_reference_points():
    assert to_wgs84(116.41036949371029, 39.92133699351021, "baidu") == pytest.approx((116.3977555, 39.9135961), abs=.000001)
    assert to_wgs84(-74.006, 40.7128, "amap") == (-74.006, 40.7128)


def test_exhausted_provider_is_not_called_again_in_same_trip_but_new_trip_can_retry():
    async def run():
        class QuotaMaps(Maps):
            async def call_tool(self, name, arguments):
                self.calls.append((name, arguments))
                if name.startswith("baidu"):
                    raise ToolError("tool_quota", False, "固定测试额度不足")
                return {"structuredContent": {"pois": [{"id": "B00001", "name": "断桥残雪", "cityname": "杭州市", "location": "120.15,30.26", "address": "北山街"}]}}
        tools = QuotaMaps()
        research = TripResearch(tools, "杭州")
        with pytest.raises(ToolError):
            await research.search("断桥")
        with pytest.raises(ToolError):
            await research.search("断桥", "baidu")
        assert len(tools.calls) == 1
        assert (await research.search("断桥"))[0]["provider"] == "amap"
        assert len(tools.calls) == 2
        with pytest.raises(ToolError):
            await TripResearch(tools, "杭州").search("断桥")
        assert len(tools.calls) == 3
        assert (await TripResearch(tools, "杭州").search("断桥", preferred="baidu"))[0]["provider"] == "amap"
        assert [name for name, _ in tools.calls[3:]] == ["baidu_map_search_places", "amap_maps_text_search"]
    asyncio.run(run())


@pytest.mark.parametrize("count", [2, 4])
def test_requested_three_stops_rejects_fewer_or_more_even_when_places_are_verified(count):
    existing = known_trip()
    research = TripResearch(Maps(), "杭州", existing["days"])
    value = submitted()
    value["days"][0]["activities"] = []
    for index in range(4):
        place = deepcopy(existing["days"][0]["activities"][0]["place"])
        place.update(id=f"baidu:fixture-{index}", name=f"固定测试地点{index}")
        research.places[place["id"]] = place
        value["days"][0]["activities"].append({"place_id": place["id"], "time": f"{9 + index:02d}:00", "duration_minutes": 30, "description": "固定测试活动"})
    invalid = deepcopy(value)
    invalid["days"][0]["activities"] = invalid["days"][0]["activities"][:count]
    request = TripRequest(destination="杭州", days=1, stops_per_day=3)
    with pytest.raises(ValueError, match="恰好安排 3"):
        research.submit(invalid, request)
    value["days"][0]["activities"] = value["days"][0]["activities"][:3]
    assert len(research.submit(value, request)["days"][0]["activities"]) == 3


def test_locked_map_provider_rejects_other_service_and_never_falls_back_after_quota():
    async def run():
        class QuotaMaps(Maps):
            async def call_tool(self, name, arguments):
                self.calls.append((name, arguments))
                raise ToolError("tool_quota", False, "固定测试额度不足")
        tools = QuotaMaps()
        research = TripResearch(tools, "杭州", map_provider="baidu")
        with pytest.raises(ToolError, match="已限定"):
            await research.search("断桥", "amap")
        assert not tools.calls
        with pytest.raises(ToolError):
            await research.search("断桥")
        with pytest.raises(ToolError):
            await research.search("断桥")
        assert len(tools.calls) == 1 and tools.calls[0][0] == "baidu_map_search_places"
    asyncio.run(run())


@pytest.mark.parametrize("provider", [None, "baidu"])
def test_trip_catalog_never_offers_raw_coordinate_tools_and_honors_only_map(provider):
    async def run():
        captured = []
        class CapturingModel(FakeModel):
            async def chat(self, messages, tools=None, **kwargs):
                if tools and tools[0]["function"]["name"] != "route_request":
                    captured.append({tool["function"]["name"] for tool in tools})
                return await super().chat(messages, tools, **kwargs)
        names = ["baidu_map_search_places", "amap_maps_text_search", "amap_maps_direction_walking", "baidu_map_directions", "baidu_map_weather", "amap_maps_weather", "serper_search"]
        tools = Maps(names=names)
        session, _ = session_for(CapturingModel([trip_route(map_provider=provider, stops_per_day=1)], execute_trip), tools)
        await session.chat("杭州一天一个景点，按指定供应商查询")
        assert (await finish(session))["status"] == "completed"
        expected = {"search_trip_places", "submit_trip", "query_trip_route", "query_booking_guides", "report_plan_issue"} | ({"amap_maps_weather", "serper_search"} if provider is None else set())
        assert captured and all(names == expected for names in captured)
        assert tools.calls == [("baidu_map_search_places", {"query": "断桥残雪", "region": "杭州"})]
    asyncio.run(run())


@pytest.mark.parametrize("mutation", [
    lambda value: value["days"][0]["activities"][0].update(place_id="baidu:invented"),
    lambda value: value["days"][0]["activities"][0].update(latitude=30),
    lambda value: value["days"][0].update(day=2),
    lambda value: value["days"][0]["activities"][0].update(time="25:00"),
    lambda value: value["days"][0]["activities"].append(deepcopy(value["days"][0]["activities"][0])),
    lambda value: value["days"][0]["activities"][0].update(time="23:30", duration_minutes=60),
])
def test_submission_rejects_unverified_or_invalid_itinerary(mutation):
    trip = known_trip()
    research = TripResearch(Maps(), "杭州", trip["days"])
    value = submitted()
    mutation(value)
    with pytest.raises(ValueError):
        research.submit(value, TripRequest(destination="杭州", days=1))


@pytest.mark.parametrize("mutation", [
    lambda value: value["days"][0]["activities"][0].update(title="另一个未经定位的地点"),
    lambda value: value["days"][0]["activities"][0]["place"].update(latitude=float("nan")),
    lambda value: value["days"][0]["activities"][0]["place"].update(provider="amap"),
    lambda value: value["days"][0]["activities"][0].pop("place"),
    lambda value: value["days"][0].update(activities=[]),
])
def test_saved_trip_validator_rejects_false_place_bindings_and_corrupt_data(mutation):
    value = known_trip()
    mutation(value)
    with pytest.raises(ValueError):
        validate_result(value)


@pytest.mark.parametrize(("request_text", "departure"), [
    ("杭州一天，安排断桥残雪", None),
    ("从上海出发，2027 年 1 月 16 日去杭州玩两天，这次预算 5000 元，不去博物馆", "2027-01-16"),
    ("2027年1月16日去杭州两天", "2027-01-16"),
    ("从上海出发2027-01-16上午8点前往杭州市，玩两天", "2027-01-16"),
    ("我想2028年2月29日去杭州一日游", "2028-02-29"),
    ("2027-02-29去杭州玩两天", None),
    ("不要2027年1月16日去杭州玩两天", None),
    ("2027年1月16日去杭州玩两天合适吗？", None),
    ("2027年1月16日去杭州，日期待定", None),
    ("2027年1月16日去杭州，或者17号也可以", None),
    ("2027年1月16日去杭州，可能改到17号", None),
    ("2027年1月16日去杭州，或者2027-01-18去杭州", None),
    ("2027年1月16日去杭州，17号去杭州也行", None),
    ("2027年1月16日去杭州，第二天去杭州博物馆，17号回家", "2027-01-16"),
    ("2027年1月16日去杭州，2027年1月17日去杭州", None),
    ("杭州两天，2027年1月16日去杭州博物馆，2027年1月17日返程", None),
    ("2027年1月16日去苏州，另开一趟杭州一日游", None),
    ("从上海出发，2027年1月16日入住杭州酒店", None),
    ("杭州一天，2027年1月16日出发，安排断桥残雪", "2027-01-16"),
    ("2027年1月16日出发去杭州玩三天", "2027-01-16"),
    ("2027年1月16日出发去杭州两天一夜", "2027-01-16"),
    ("2027年1月16日去杭州市旅行3天2晚", "2027-01-16"),
    ("2027年1月16日出发去杭州博物馆", None),
    ("2027年1月16日早上出发去杭州玩三天", "2027-01-16"),
    ("我计划在2027年1月16日早上8点出发去杭州", "2027-01-16"),
    ("2027年1月16日上午8点从上海出发去杭州玩三天", "2027-01-16"),
    ("我计划在2027-01-16 08:30 从苏州出发前往杭州，第二天从酒店出发", "2027-01-16"),
    ("2027年1月16日从上海或者次日从南京出发去杭州", None),
    ("2027年1月16日从上海出发去杭州，或改到17号", None),
    ("2027年1月16日出发去杭州，日期还没定", None),
    ("杭州三日游，出发日期：2027年1月16日，或改到17日出发", None),
    ("2027年1月16日出发去杭州，或改成 17号", None),
    ("杭州一天，16日早上出发", None),
    ("我打算2027-01-16出发去杭州，想看断桥或白堤，安排2-3个地点", "2027-01-16"),
    ("杭州一天，2027年1月16日出发，或者1月17日也可以", None),
    ("杭州一天，2027-01-16出发，备选日期为次日", None),
    ("2027年1月16日出发去杭州，或者第二天也行", None),
    ("2027年1月16日出发，17号也可以", None),
    ("2027年1月16日出发，17号出发也行", None),
    ("2027年1月16日出发，十七号出发也行", None),
    ("2027年1月16日出发，1/17 早上出发也行", None),
    ("17号早上出发也行，2027年1月16日出发", None),
    ("出发日期：2027-01-16，17日早上8点出发也可以", None),
    ("2027年1月16日出发，第二天也可以出发", None),
    ("2027年1月16日出发，第二天也可以去灵隐寺", "2027-01-16"),
    ("2027-01-16出发，坐地铁1号线，住湖滨路17号", "2027-01-16"),
    ("2027年1月16日出发去杭州，帮我安排好一日三餐", "2027-01-16"),
    ("2027年1月16日出发去杭州，还没定住哪家酒店", "2027-01-16"),
    ("2027年1月16日出发去杭州，住湖滨路十七号", "2027-01-16"),
    ("2027年1月16日出发去杭州，第二天从湖滨路十七号出发", "2027-01-16"),
    ("住湖滨路十七号，出发时间：2027年1月16日早上8点", "2027-01-16"),
    ("2027年1月16日出发去杭州或者17号也可以", None),
    ("2027年1月16日出发去杭州或者上海？", None),
    ("2027年1月16日出发去杭州，还没定哪天出发", None),
    ("2027年1月16日出发去杭州，还是明天出发吧", None),
    ("2027年1月16日出发去杭州，十七号走也可以", None),
    ("2027年1月16日出发前往杭州，记得出发前一天提醒我", "2027-01-16"),
    ("出发时间：2027年1月16日早上8点", "2027-01-16"),
    ("出发时间为 2027-01-16 08:30，杭州3日游", "2027-01-16"),
    ("出发时间：2027年1月16日早上8点可以吗？", None),
    ("2027年1月16日出发去杭州合适吗？", None),
    ("出发日期：2028-02-29，杭州一天，安排断桥残雪", "2028-02-29"),
    ("杭州一天，不要在2027年1月16日出发", None),
    ("2027-01-16出发合适吗？杭州一天", None),
    ("杭州一天，出发日期是2027年1月16日或次日", None),
    ("杭州一天，2027-02-29出发", None),
    ("2027-01-16出发或2027-01-17出发，杭州一天", None),
    ("杭州一天，2027年1月16日预约断桥残雪", None),
])
def test_trip_execution_publishes_only_verified_structured_result(request_text, departure):
    async def run():
        tools = Maps()
        session, events = session_for(FakeModel([trip_route()], execute_trip), tools)
        await session.chat(request_text)
        state = await finish(session)
        assert state["status"] == "completed" and state["tool_calls"] == 1
        result = validate_result(state["trip_result"])
        assert result["trip"]["destination"] == "杭州"
        assert result["trip"].get("departureDate") == departure
        assert result["days"][0]["activities"][0]["title"] == BAIDU_POI["name"]
        assert all("trip_result" not in event for event in events[:-1])
        assert len(tools.calls) == 1
    asyncio.run(run())


@pytest.mark.parametrize(("first", "answer", "departure"), [
    ("从上海出发，2027 年 1 月 16 日去杭州", "玩两天", "2027-01-16"),
    ("2027年1月16日去杭州", "两天，改到2027-01-20去杭州", "2027-01-20"),
    ("2027年1月16日去杭州", "两天，出发日期还没定", None),
    ("2027年1月16日出发去杭州", "玩一天", "2027-01-16"),
    ("2027年1月16日出发去杭州", "两天一夜", "2027-01-16"),
    ("2027年1月16日出发去杭州", "2日出发，一天", None),
    ("2027年1月16日出发去杭州", "想玩三天", "2027-01-16"),
    ("2027年1月16日出发去杭州", "我打算玩三天", "2027-01-16"),
    ("2027年1月16日出发去杭州", "我想在上海玩三天", None),
    ("2027年1月16日出发去杭州", "想玩三天，明天吧", None),
    ("2027年1月16日出发去杭州", "玩三天，还是明天出发吧", None),
    ("2027年1月16日出发去杭州", "玩三天，还是明天出发前往杭州吧", None),
    ("2027年1月16日出发去杭州", "玩三天，改在下周六出发", None),
    ("2027年1月16日出发去杭州", "玩三天，我想改期", None),
    ("2027年1月16日出发去杭州", "玩三天，想提前一天", None),
    ("2027年1月16日出发去杭州", "玩三天，提醒我提前一天订票", "2027-01-16"),
    ("2027年1月16日出发去杭州", "换一趟行程，玩三天", None),
    ("2027年1月16日出发去杭州", "去上海，玩三天", None),
    ("2027年1月16日出发去杭州", "去杭州，玩三天", "2027-01-16"),
    ("2027年1月16日从上海出发去杭州", "去上海，玩三天", None),
    ("2027年1月16日从上海出发去杭州", "去杭州，玩三天", "2027-01-16"),
    ("2027年1月16日出发去杭州", "玩三天，还是2027年1月20日出发吧", "2027-01-20"),
    ("2027年1月16日出发去杭州", "玩三天，出发日期不变", "2027-01-16"),
    ("2027年1月16日出发去杭州", "出发日期不变，玩三天", "2027-01-16"),
    ("2027年1月16日出发去杭州", "玩三天 出发日期不变", "2027-01-16"),
    ("2027年1月16日出发去杭州", "玩三天，日期照旧，还没定住哪家酒店", "2027-01-16"),
    ("2027年1月16日出发去杭州", "玩三天，帮我安排好一日三餐，第二天从酒店出发", "2027-01-16"),
    ("2027年1月16日出发去杭州", "玩三天，住湖滨路十七号", "2027-01-16"),
    ("2027年1月16日出发，17号出发也行", "玩三天，出发日期不变", None),
    ("出发时间：2027年1月16日早上8点", "我们计划玩3天，第二天也可以去灵隐寺", "2027-01-16"),
    ("2027年1月16日出发，17号出发也行", "想玩三天", None),
    ("2027年1月16日出发去杭州", "我打算玩三天，17号出发也行", None),
    ("2027年1月16日出发去杭州", "想玩三天，日期还没定", None),
    ("2027年1月16日出发去杭州", "我打算玩三天，改去上海", None),
    ("2027年1月16日出发去杭州", "玩一天，次日回家", "2027-01-16"),
    ("2027年1月16日出发去杭州", "玩一天，改到2027年1月20日出发", "2027-01-20"),
    ("2027年1月16日出发去杭州", "玩一天，日期待定", None),
    ("2027年1月16日出发去杭州", "玩一天，或改到17号", None),
    ("2027年1月16日出发去杭州，或换到17日", "玩一天", None),
    ("2027年1月16日出发去杭州", "玩一天，17号吧", None),
    ("2027年1月16日出发去上海", "另开一趟杭州一日游", None),
])
def test_departure_after_clarifying_trip_length(first, answer, departure):
    async def run():
        history = [{"role": "user", "content": first}, {"role": "assistant", "content": "打算玩几天？"}]
        session, _ = session_for(FakeModel([trip_route()], execute_trip), Maps())
        await session.chat(answer, history=history)
        assert (await finish(session))["trip_result"]["trip"].get("departureDate") == departure
    asyncio.run(run())


def test_trip_rejects_hidden_tool_before_validating_its_arguments_when_budget_is_spent():
    async def run():
        def execute(messages):
            args = {} if messages[-1]["role"] == "tool" else {"query": "断桥"}
            return reply(name="search_trip_places", arguments=args)

        tools = Maps()
        session, _ = session_for(FakeModel([trip_route()], execute), tools, max_tool_calls=1)
        await session.chat("杭州一天")
        state = await finish(session)
        assert "未提供的工具" in state["error"] and len(tools.calls) == 1
    asyncio.run(run())


@pytest.mark.parametrize(("message", "date"), [
    ("改去杭州玩一天", None), ("换个城市，2027-01-16去杭州玩一天", "2027-01-16"),
    ("2027年1月16日去苏州，另开一趟杭州一日游", None),
    ("2027年1月16日出发去苏州，另开一趟杭州一日游", None),
    ("去苏州，2027年1月16日出发。另开一趟杭州一日游", None),
    ("去苏州，2027年1月16日出发，改去杭州玩一天", None),
    ("2027年1月16日出发，改去杭州一日游", "2027-01-16"),
    ("去苏州，2027年1月16日出发。另开一趟杭州一日游，2027年2月1日出发", "2027-02-01"),
    ("2027年1月16日从苏州出发去杭州旅行一天", "2027-01-16"),
    ("2027年1月16日出发去苏州，2027年2月1日出发去杭州市游玩", "2027-02-01"),
    ("2027年1月16日从苏州出发去杭州玩一天", "2027-01-16"),
])
def test_new_destination_only_uses_its_own_departure(message, date):
    async def run():
        session, _ = session_for(FakeModel([trip_route()], execute_trip), Maps())
        await session.chat(message, trip_context={"trip": {"destination": "苏州", "departureDate": "2027-01-02"}})
        assert (await finish(session))["trip_result"]["trip"].get("departureDate") == date
    asyncio.run(run())


def test_existing_trip_can_change_time_without_new_queries_and_preserves_original():
    original = known_trip()
    async def run():
        modified = submitted()
        modified["days"][0]["activities"][0]["time"] = "10:00"
        model = FakeModel([trip_route()], lambda messages: reply(name="submit_trip", arguments=modified))
        tools = Maps(names=[])
        session, _ = session_for(model, tools)
        await session.chat("把出发时间改到十点", trip_context=original)
        state = await finish(session)
        assert state["status"] == "completed" and state["tool_calls"] == 0 and not tools.calls
        assert state["trip_result"]["days"][0]["activities"][0]["time"] == "10:00"
        assert original["days"][0]["activities"][0]["time"] == "09:00"
        assert json.loads(model.planner_calls[0][-1]["content"])["current_trip"] == original
    asyncio.run(run())


def test_trip_note_edit_keeps_existing_activity_id_while_new_place_gets_new_id():
    original = known_trip()
    original_id = original["days"][0]["activities"][0]["id"]
    research = TripResearch(Maps(), "杭州", original["days"])
    changed = submitted()
    changed["days"][0]["activities"][0].update(description="修改后的固定测试备注", activity_id=original_id, replace_description=True)
    added_place = deepcopy(research.places[PLACE_ID])
    added_place.update(id="baidu:fixture-new", name="新固定测试地点")
    research.places[added_place["id"]] = added_place
    changed["days"][0]["activities"].append({"place_id": added_place["id"], "time": "11:00", "duration_minutes": 60, "description": "新活动"})
    activities = research.submit(changed, TripRequest(destination="杭州", days=1))["days"][0]["activities"]
    assert activities[0]["id"] == original_id and activities[0]["description"] == "修改后的固定测试备注"
    assert activities[1]["id"] != original_id
    assert original["days"][0]["activities"][0]["description"] != activities[0]["description"]


def test_trip_completion_shows_summary_without_internal_step_tables_or_coordinates():
    async def run():
        def execute(messages):
            context = json.loads(messages[1]["content"])
            if context["step"] == "查询地点":
                assert context["remaining_tool_calls"] == 15
                return reply("内部地点表：baidu:fixture 120.158 30.264") if messages[-1]["role"] == "tool" else reply(name="search_trip_places", arguments={"query": "断桥"})
            assert context["remaining_tool_calls"] == 14
            return reply(name="submit_trip", arguments=submitted())
        model = FakeModel([trip_route(steps=["查询地点", "提交行程"])], execute)
        session, _ = session_for(model, Maps())
        await session.chat("杭州一天")
        state = await finish(session)
        assert state["status"] == "completed"
        assert "内部地点表" in state["results"][0]["content"]
        assert "baidu:" not in state["content"] and "120.158" not in state["content"]
        assert not model.summary_calls
        assert "行程已生成，请查看行程详情。" in state["content"]
        assert "接驳耗时待确认" not in state["content"]
        assert "草稿" not in state["content"] and "已保存" not in state["content"]
        for day in state["trip_result"]["days"]:
            assert f"第 {day['day']} 天 {len(day['activities'])} 项活动" in state["content"]
    asyncio.run(run())


def test_trip_receipt_points_to_unchecked_legs():
    async def run():
        second = {**BAIDU_POI, "uid": "second", "name": "曲院风荷"}
        tools = Maps({"structuredContent": {"results": [BAIDU_POI, second]}})
        def execute(messages):
            if messages[-1]["role"] != "tool":
                return reply(name="search_trip_places", arguments={"query": "西湖"})
            plan = submitted()
            plan["days"][0]["activities"].append({**submitted("baidu:second")["days"][0]["activities"][0], "time": "11:00"})
            return reply(name="submit_trip", arguments=plan)
        session, _ = session_for(FakeModel([trip_route()], execute), tools)
        await session.chat("杭州一天")
        state = await finish(session)
        assert state["status"] == "completed"
        assert "还有 1 段接驳耗时待确认" in state["content"] and "应用修改" in state["content"]
    asyncio.run(run())


def test_empty_map_result_cannot_become_successful_trip():
    async def run():
        tools = Maps({"content": [{"type": "text", "text": '{"status":0,"results":[]}'}]})
        session, events = session_for(FakeModel([trip_route(), route("clarification", "没有找到地点，请提供更明确的名称。")], execute_trip), tools)
        await session.chat("生成行程")
        state = await finish(session)
        assert state["status"] == "needs_input" and "trip_result" not in state
        assert all(event["status"] != "completed" for event in events)
        assert len(tools.calls) == 1
    asyncio.run(run())


def test_cancelled_search_cannot_publish_a_late_trip():
    async def run():
        started, release = asyncio.Event(), asyncio.Event()
        class SlowMaps(Maps):
            async def call_tool(self, name, arguments):
                started.set()
                try:
                    await release.wait()
                except asyncio.CancelledError:
                    await release.wait()
                return BAIDU_RESULT
        session, events = session_for(FakeModel([trip_route()], execute_trip), SlowMaps())
        await session.chat("杭州一天")
        await started.wait()
        await session.cancel()
        count = len(events)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await session._task
        assert session.snapshot()["status"] == "cancelled" and "trip_result" not in session.snapshot()
        assert len(events) == count
    asyncio.run(run())
