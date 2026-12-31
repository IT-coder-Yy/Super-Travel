"""UI-only fake model/tools. Runs the real API, AgentSession and JSON store without paid services."""
import asyncio
from collections import Counter
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import sys
from unittest.mock import patch

for name in ("STA_MODEL_API_KEY", "STA_MODEL_NAME", "STA_MODEL_BASE_URL", "STA_MCP_URL", "STA_SHARED_TOOLS_URL",
             "AMAP_MAPS_API_KEY", "BAIDU_MAP_API_KEY", "TAVILY_API_KEY", "SERPER_API_KEY",
             "JUHE_FLIGHT_API_KEY", "JISU_BUS_API_KEY", "STA_INTERCITY_URL", "STA_INTERCITY_TOKEN"):
    os.environ.pop(name, None)

from supertravel_server import access, agent_service, booking_guides, conversations, main, place_photos, trip_routes
from supertravel_server.bookings import booking_now
from supertravel_server import rail
from supertravel_server.model import ModelReply
from supertravel_server.mcp_client import ToolError


def reply(content=None, name=None, arguments=None):
    message = {"role": "assistant", "content": content}
    if name:
        message["tool_calls"] = [{"id": "fixture-call", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments, ensure_ascii=False)}}]
    return ModelReply.model_validate({"message": message, "finish_reason": "tool_calls" if name else "stop"})


HANGZHOU_TRIP = "从上海出发，2027 年 1 月 16 日去杭州玩两天，这次预算 5000 元，不去博物馆"
HANGZHOU_REQUESTS = (HANGZHOU_TRIP, HANGZHOU_TRIP.replace("这次", ""))
calls = Counter()
DELAY_LAST_STOP = "只把第二天最后一站推迟 15 分钟"


def fixture_preferences(text, preferences, trip, existing_mode, history):
    application = {"global_opt_out": None}
    for key, value in preferences.items():
        if not trip and key not in ("budgetTargetCny", "pace", "dietaryNotes", "companionMode"):
            continue
        active = bool(value.strip() if isinstance(value, str) else value)
        application[key] = {"status": "default" if active else "unset",
                            "value": value if active and not isinstance(value, list) else None, "evidence": None}
    if existing_mode and "preferredTransport" in application:
        application["preferredTransport"] = {"status": "existing", "value": existing_mode, "evidence": None}
    source = "request"
    if text == DELAY_LAST_STOP and any(m["role"] == "user" and m["content"] in HANGZHOU_REQUESTS for m in history):
        text, source = HANGZHOU_TRIP, "history"
    budget = "预算 5000 元" if text in HANGZHOU_REQUESTS else "这次预算5000元"
    if budget in text:
        evidence = {"source": source, "quote": budget}
        application["budgetTargetCny"] = {"status": "user", "value": "5000.00", "evidence": evidence}
        if preferences.get("budgetTier"):
            application["budgetTier"] = {"status": "not_applicable", "value": None, "evidence": evidence}
    if "不去博物馆" in text and "博物馆" in preferences.get("interests", []):
        application["interests"] = {"status": "user", "value": None, "excluded": ["博物馆"],
                                    "evidence": {"source": source, "quote": "不去博物馆"}}
    return application


class FixtureModel:
    def __init__(self, config):
        self.config = config

    async def chat(self, messages, tools=None, **_kwargs):
        calls["model"] += 1
        if tools and tools[0]["function"]["name"] == "route_request":
            context = json.loads(messages[-1]["content"])
            text = context["request"]
            preferences = context.get("travel_preferences") or {}
            trip = "固定行程" in text or text in HANGZHOU_REQUESTS or text == DELAY_LAST_STOP
            existing_mode = (context.get("current_trip") or {}).get("trip", {}).get("transportMode")
            summary = {}
            if preferences and (trip or "偏好验收" in text or text.endswith("怎么预约")):
                summary["preference_application"] = fixture_preferences(text, preferences, trip, existing_mode, messages[1:-1])
            if text.endswith("怎么预约"):
                return reply(name="route_request", arguments={"kind": "plan", "content": "核对本地攻略。",
                             "steps": ["查询本地场馆预约"], "booking_only": True, **summary})
            if trip:
                return reply(name="route_request", arguments={"kind": "plan", "content": "固定测试：查询地点并生成行程。",
                    "steps": ["查询固定地点并提交两天行程"], **summary, "trip": {"destination": "杭州", "days": 2,
                    "transport_mode": existing_mode or preferences.get("preferredTransport") or "walking"}})
            kind, content, steps = "plan", "固定测试计划已开始。", ["查询杭州天气（固定测试工具）"]
            if "你好" in text:
                kind, content, steps = "answer", "固定测试回复：你好，旅行者。", []
            elif "进度" in text:
                kind, content, steps = "progress", "查看已有任务进度。", []
            elif "缺少" in text:
                kind, content, steps = "clarification", "你准备查询哪个城市？", []
            return reply(name="route_request", arguments={"kind": kind, "content": content, "steps": steps,
                "replace_active": False, **(summary if kind == "plan" else {})})
        if tools:
            if tools[0]["function"]["name"] == "query_booking_guides":
                name = json.loads(messages[1]["content"])["request"].removesuffix("怎么预约")
                return reply(name="query_booking_guides", arguments={"city": "成都" if name.startswith("成都") else "杭州",
                                                                   "venues": [{"name": name}]})
            if any(tool["function"]["name"] == "submit_trip" for tool in tools):
                context = json.loads(messages[1]["content"])
                interests = (context.get("preference_application") or {}).get("interests") or {}
                nature = "自然风光" in (interests.get("value") or [])
                if not context.get("available_places") and messages[-1]["role"] != "tool":
                    return reply(name="search_trip_places", arguments={"query": "自然风光" if nature else "固定测试公园"})
                if "把候选排入" in context["request"] and context.get("current_candidates"):
                    days = [{"day": day["day"], "title": day["title"], "subtitle": day["subtitle"],
                             "activities": [{"activity_id": activity["id"], "place_id": activity["place"]["id"],
                                             "time": activity["time"], "duration_minutes": int(activity["duration"].split()[1]),
                                             "description": "固定模型重述，不应覆盖已有备注"} for activity in day["activities"]]}
                            for day in context["current_trip"]["days"]]
                    candidate = context["current_candidates"][0]
                    days[0]["activities"].append({"activity_id": candidate["id"], "place_id": candidate["place"]["id"],
                                                 "time": "15:00", "duration_minutes": 15,
                                                 "description": "固定模型重述，不应覆盖候选备注或默认时长"})
                    return reply(name="submit_trip", arguments={"summary": "固定测试：用户明确要求候选排入", "days": days})
                delay_last = context["request"] == DELAY_LAST_STOP
                if ("保持身份" in context["request"] or delay_last) and context.get("current_trip"):
                    days = []
                    for day in context["current_trip"]["days"]:
                        activities = [{"activity_id": activity["id"], "place_id": activity["place"]["id"],
                                       "time": activity["time"], "duration_minutes": int(activity["duration"].split()[1]),
                                       "description": "固定模型重述，不应覆盖已保存备注"} for activity in day["activities"]]
                        if activities and (not delay_last or day["day"] == 2):
                            last = activities[-1]
                            minutes = int(last["time"][:2]) * 60 + int(last["time"][3:]) + 15
                            last["time"] = f"{minutes // 60:02d}:{minutes % 60:02d}"
                        days.append({"day": day["day"], "title": day["title"], "subtitle": day["subtitle"], "activities": activities})
                    if "跨日" in context["request"] and len(days) == 2 and days[0]["activities"] and not days[1]["activities"]:
                        moved = days[0]["activities"].pop(0)
                        days[1]["activities"].append({**moved, "time": "10:15"})
                    return reply(name="submit_trip", arguments={"summary": "固定测试：保持身份并延后末项15分钟", "days": days})
                if nature and "博物馆" in (interests.get("excluded") or []):
                    visits = (("park",), ("garden",))
                    if context["request"] in HANGZHOU_REQUESTS:
                        if any(call["function"]["name"] == "search_trip_places" for call in messages[-2].get("tool_calls", [])):
                            return reply(name="query_trip_route", arguments={"from_place_id": "baidu:fixture-park",
                                "to_place_id": "baidu:fixture-garden", "mode": context["trip_request"]["transport_mode"]})
                        visits = (("park", "garden"), ("lake",))
                    return reply(name="submit_trip", arguments={"summary": "固定离线自然风光行程", "days": [
                        {"day": day, "title": f"固定测试第{day}天", "subtitle": "固定资料", "activities": [
                            {"place_id": f"baidu:fixture-{place}", "time": time, "duration_minutes": 60,
                             "description": "固定测试赏景"} for place, time in zip(places, ("09:00", "11:00"))]}
                        for day, places in enumerate(visits, 1)]})
                description = "固定测试调整：改为慢游。" if "调整" in context["request"] else "固定测试安排，并非实时旅行建议。"
                return reply(name="submit_trip", arguments={"summary": "固定离线测试行程", "days": [
                    {"day": day, "title": f"固定测试第{day}天", "subtitle": "固定资料", "activities": [
                        {"place_id": "baidu:fixture-park", "time": "09:00", "duration_minutes": 75 if "调整" in context["request"] else 60, "description": description},
                        {"place_id": "baidu:fixture-museum", "time": "11:00", "duration_minutes": 60, "description": "固定测试参观"}
                    ]} for day in (1, 2)
                ]})
            if messages[-1]["role"] == "tool":
                return reply("固定测试查询已完成；这不是实时天气数据。")
            return reply(name="fixture_weather", arguments={"city": "杭州"})
        try:
            context = json.loads(messages[-1]["content"])
        except (ValueError, TypeError):
            context = {}
        if isinstance(context, dict) and "completed_steps" in context:
            if context.get("trip_result"):
                return reply("固定离线测试行程已生成；时间与费用仍需确认。")
            return reply("固定测试查询已完成；这不是实时天气数据。")
        return reply("OK")


class FixtureTools:
    def __init__(self):
        self.pending = []
        self.cancelled = 0
        self.finished = 0
        self.route_profile = None
        self.route_steps = None
        self.route_calls = []
        self.last_place_search = None

    async def intercity(self, query):
        """Only replace the remote service. Keep the real date, quota and selection checks."""
        outbound = query["destination"] == "杭州"
        city = query["origin" if outbound else "destination"]
        flight = query["mode"] == "flight"
        if city == "暂缺":
            return {**query, "status": "not_configured" if outbound else "quota"}
        dep, arr = ("06:00", "07:30") if outbound else ("18:00", "19:30")
        station = "机场" if flight else "客运站"
        stops = {"fromStation": query["origin"] + station, "toStation": query["destination"] + station}
        source = "离线航班" if flight else "离线客运"
        number = ("SC" if flight else "B") + ("101" if outbound else "102")
        times = {"number": number, "depart": query["date"] + " " + dep, "arrive": query["date"] + " " + arr}
        if city == "参考":
            schedule = times if flight else {"depart": dep}
            return {**query, "status": "reference", "source": source,
                    "references": [{**stops, **schedule, "price": "68"}]}
        return {**query, "status": "ready", "source": source, "checkedAt": datetime.now(timezone.utc).isoformat(),
                "legs": [{**stops, **times, "seat": "经济舱" if flight else "普通座", "remaining": "5",
                          "fareFen": 52900 if flight else 6800}]}

    async def list_tools(self):
        calls["directory"] += 1
        routes = [{"name": "baidu_map_directions", "inputSchema": {"type": "object"}}] if self.route_profile else []
        return [*routes, {"name": "fixture_weather", "description": "固定的离线测试天气工具，不提供真实资料", "inputSchema": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"], "additionalProperties": False}},
                {"name": "baidu_map_search_places", "description": "固定地点数据，不提供真实查询", "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}, "region": {"type": "string"}}}}]

    async def call_tool(self, _name, _arguments):
        calls[_name] += 1
        if _name == "baidu_map_directions" and self.route_profile:
            self.route_calls.append(dict(_arguments))
            if self.route_profile == "quota":
                raise ToolError("tool_quota", False, "固定离线夹具：额度不足")
            if self.route_profile.startswith("options"):
                count = 0 if self.route_profile == "options-empty" else 1 if self.route_profile == "options-one" else 5
                paths = [{"duration": 4500 if self.route_profile == "options-conflict" and i == 1 else (i + 1) * 600,
                          "distance": (i + 1) * 1000, "price": [9, 0, 2.29, 3, 4][i], "steps": [[{"type": 3,
                          "vehicle": {"name": f"离线方案{i + 1}号线𠮷🏞️", "type": 1, "start_name": "固定起点站", "end_name": "固定终点站"}}]]} for i in range(count)]
                if paths and self.route_steps is not None:
                    paths[0]["steps"] = self.route_steps
                return {"structuredContent": {"status": 0, "result": {"routes": paths,
                    "taxi": {"detail": [{"total_price": 0, "desc": "白天"}], "remark": "离线样本，不是实际订单报价。"}}}}
            duration = 4500 if self.route_profile == "conflict" else 780
            return {"structuredContent": {"status": 0, "result": {"routes": [
                {"duration": duration, "distance": 1200, "price": 0, "steps": []}]}}}
        if _name == "baidu_map_search_places":
            self.last_place_search = dict(_arguments)
            query = _arguments.get("query", "")
            if "测试额度不足" in query:
                raise ToolError("tool_quota", False, "固定测试：地点服务额度不足，请稍后重试。")
            if "湖畔酒店" in query:
                return {"structuredContent": {"status": 0, "results": [
                    {"uid": f"hotel-{key}", "name": "湖畔酒店", "address": f"{side}岸店", "city": "杭州市",
                     "location": {"lat": 30.26, "lng": lng}} for key, side, lng in (("east", "东", 120.18), ("west", "西", 120.19))
                ]}}
            if "没有可核验地点" in query or "同名茶馆" in query:
                places = [] if "没有可核验地点" in query else [
                    {"uid": "fixture-tea-east", "name": "固定测试同名茶馆", "address": "固定测试东岸地址", "city": "杭州市", "location": {"lat": 30.26, "lng": 120.18}},
                    {"uid": "fixture-tea-west", "name": "固定测试同名茶馆", "address": "固定测试西岸地址", "city": "杭州市", "location": {"lat": 30.25, "lng": 120.19}},
                ]
                return {"isError": False, "content": [{"type": "text", "text": json.dumps({"status": 0, "results": places}, ensure_ascii=False)}]}
            places = [
                {"uid": "fixture-park", "name": "固定测试公园", "address": "固定测试公园地址", "city": "杭州市", "location": {"lat": 30.25, "lng": 120.15}},
                {"uid": "fixture-museum", "name": "固定测试博物馆", "address": "固定测试博物馆地址", "city": "杭州市", "location": {"lat": 30.27, "lng": 120.16}},
                {"uid": "fixture-garden", "name": "固定测试花园", "address": "固定测试花园地址", "city": "杭州市", "location": {"lat": 30.28, "lng": 120.17}}
            ]
            if query == "自然风光":
                places.append({"uid": "fixture-lake", "name": "固定测试湖滨", "address": "固定测试湖滨地址", "city": "杭州市",
                               "location": {"lat": 30.26, "lng": 120.13}})
            return {"isError": False, "content": [{"type": "text", "text": json.dumps({"status": 0, "results": places}, ensure_ascii=False)}]}
        gate = asyncio.Event()
        self.pending.append(gate)
        try:
            while not gate.is_set():
                try:
                    await gate.wait()
                except asyncio.CancelledError:
                    self.cancelled += 1
            self.finished += 1
            return {"content": [{"type": "text", "text": "FIXTURE_LATE_RESULT_MUST_NOT_APPEAR"}], "isError": False}
        finally:
            self.pending.remove(gate)


agent_service.ModelClient = FixtureModel
original_create_app = main.create_app
storage_errors = []
original_replace = conversations.ConversationStore._atomic_replace
original_mutate = conversations.ConversationStore.mutate


def diagnosed_replace(path, payload):
    try:
        return original_replace(path, payload)
    except OSError as error:
        storage_errors.append({"type": type(error).__name__, "errno": error.errno, "winerror": getattr(error, "winerror", None), "file": path.name})
        raise


def diagnosed_mutate(store, identifier, change, **kwargs):
    try:
        return original_mutate(store, identifier, change, **kwargs)
    except conversations.StoreError as error:
        cause = error.__cause__
        storage_errors.append({"type": type(error).__name__, "code": error.detail["code"],
                               "cause": type(cause).__name__ if cause else None,
                               "errno": getattr(cause, "errno", None), "winerror": getattr(cause, "winerror", None),
                               "file": Path(cause.filename).name if cause and getattr(cause, "filename", None) else None})
        raise


conversations.ConversationStore._atomic_replace = staticmethod(diagnosed_replace)
conversations.ConversationStore.mutate = diagnosed_mutate


def create_app(data_dir, token):
    app = original_create_app(data_dir, token)
    booking_guides.CATALOG = Path(data_dir) / "fixture-guides.toml"
    fixture = FixtureTools()
    app.state.agents.tools = fixture
    app.state.agents.tools_url = "https://fixture.invalid/mcp"

    @app.post("/api/test-fixture/booking-clock")
    def set_booking_clock(configuration: dict):
        if value := configuration.get("utc"):
            instant = datetime.fromisoformat(value)
            if instant.tzinfo is None:
                raise ValueError("测试时钟需要时区")
            app.dependency_overrides[booking_now] = lambda: instant.astimezone(timezone.utc)

            class RouteClock(datetime):
                @classmethod
                def now(cls, tz=None):
                    return instant.astimezone(tz)

            trip_routes.datetime = RouteClock
        else:
            trip_routes.datetime = datetime
            app.dependency_overrides.pop(booking_now, None)
        booking_guides.booking_now = app.dependency_overrides.get(booking_now, booking_now)
        return {"configured": bool(value)}

    @app.get("/api/test-fixture/state")
    async def state():
        return {"pending": len(fixture.pending), "cancelled": fixture.cancelled, "finished": fixture.finished,
                "calls": calls, "storage_errors": storage_errors, "route_calls": fixture.route_calls, "last_place_search": fixture.last_place_search,
                "sessions": [{"status": session.snapshot()["status"], "error": session.snapshot()["error"], "task_done": session._task.done() if session._task else None} for session in app.state.agents.sessions.values()]}

    @app.post("/api/test-fixture/routes")
    async def routes(configuration: dict):
        fixture.route_profile = configuration.get("profile")
        fixture.route_steps = configuration.get("steps")
        fixture.route_calls.clear()
        return {"configured": True}

    @app.post("/api/test-fixture/release")
    async def release():
        for gate in fixture.pending:
            gate.set()
        return {"released": len(fixture.pending)}

    return app


async def offline_rail(origin, destination, start, days, via, buffer, outbound_after, inbound_after):
    end = (datetime.fromisoformat(start) + timedelta(days=len(days) - 1)).date().isoformat()

    def leg(number, a, b, date, depart, arrive):
        return {"number": number, "fromStation": a, "toStation": b, "depart": f"{date} {depart}",
                "arrive": f"{date} {arrive}", "seat": "二等座", "remaining": "4", "fareFen": 11600}

    if origin == "无票":
        return {"outbound": ("sold_out", []), "inbound": ("unverified", [])}
    return {
        "outbound": ("ready", [[leg("G101", origin, destination, start, "06:00", "07:30")],
                               [leg("G103", origin, destination, start, "08:00", "09:30")]]),
        "inbound": ("ready", [[leg("G102", destination, origin, end, "18:00", "19:30")]]),
    }


main.create_app = create_app
rail.search = offline_rail
access.ALLOWED_ORIGINS.append(os.environ["STA_TEST_FRONTEND_ORIGIN"])
# Browser routes cannot block the Python service's outgoing photo requests.
with patch.object(place_photos, "_fetch", side_effect=TimeoutError):
    raise SystemExit(main.main())
