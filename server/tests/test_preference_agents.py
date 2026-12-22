"""Deterministic profile context tests; live model decisions are validated separately."""
import asyncio
from copy import deepcopy
import json
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from supertravel_server.agent_service import SendMessage
from supertravel_server.conversations import ConversationInput
from .test_agents import FakeModel, FakeTools, execute_weather, finish, reply, route, session_for
from .test_preferences import blocked_legacy_files, save_current
from .test_trip_api import AUTH, app, trip_result
from .test_trips import Maps, execute_trip, trip_route


DEFAULTS = {"budgetAmountFen": 300000, "pace": "relaxed", "dietaryNotes": "清淡", "companionMode": "family"}
MODEL_DEFAULTS = {"budgetTargetCny": "3000.00", "pace": "relaxed", "dietaryNotes": "清淡", "companionMode": "family"}


def applied(**changes):
    fields = {key: {"status": "default", "value": value, "evidence": None} for key, value in MODEL_DEFAULTS.items()}
    return {"global_opt_out": None, **fields, **changes}


def user_value(value, quote, source="request"):
    return {"status": "user", "value": value, "evidence": {"source": source, "quote": quote}}


def planned(summary=None, application=True):
    value = {"kind": "plan", "content": "固定测试计划。", "steps": ["查询天气并分析限制"]}
    if application is not False:
        value["preference_application"] = applied() if application is True else application
    if summary is not None:
        value["preference_summary"] = summary
    return reply(name="route_request", arguments=value)


def save_preferences(service, **changes):
    return save_current(service.preferences, {"enabled": True, **DEFAULTS, **changes})


def conversation(app, messages=None):
    return app.state.store.create(ConversationInput(title="偏好上下文固定测试", data={
        "schema": 1, "days": [], "draft": None, "selectedDay": 1, "messages": messages or [], "favorites": []})).id


def assert_no_profile(calls):
    for messages in calls:
        assert "PROFILE_ONLY" not in json.dumps(messages)
        sent = "\n".join(m.get("content") or "" for m in messages if m["role"] != "system")
        for private in ("travel_preferences", "preference_summary", "preference_application", "3000.00"):
            assert private not in sent


def weather_with_replan():
    async def respond(_name, _arguments):
        if len(tools.calls) == 1:
            raise RuntimeError("首次查询失败，触发重规划")
        return {"content": [{"type": "text", "text": "固定天气资料"}]}
    tools = FakeTools(respond)
    return tools


def test_stale_preview_or_invalid_message_options_do_not_start_a_turn(app):
    service = app.state.agents
    service.model, service.tools = FakeModel([route("answer")]), FakeTools()
    identifier = conversation(app)
    url = f"/api/conversations/{identifier}/messages"
    payload = {"message_id": str(uuid4()), "content": "你好"}
    before = service.read(identifier)
    with TestClient(app, headers=AUTH) as client:
        first = save_preferences(service)
        save_preferences(service, pace="packed")
        for revision in ("missing", first["revision"]):
            response = client.post(url, json={**payload, "preference_revision": revision})
            assert response.status_code == 409 and response.json()["detail"]["code"] == "preferences_conflict"
        for invalid in ({"preference_mode": "other"}, {"preference_revision": ""}, {"preference_revision": 1},
                        {"preference_revision": "x" * 129}, {"travel_preferences": DEFAULTS},
                        {"accessibilityNeeds": ["轮椅友好"]}, {"include_accessibility": True},
                        {"include_accessibility": True, "preference_mode": "off", "preference_revision": first["revision"]}):
            assert client.post(url, json={**payload, **invalid}).status_code == 422
        assert service.read(identifier) == before and not service.turns
        assert not service.model.planner_calls and not service.tools.listed


def test_accessibility_requires_a_current_enabled_profile_with_saved_needs(app):
    service = app.state.agents
    service.model, service.tools = FakeModel([route("answer")]), FakeTools()
    identifier = conversation(app)
    before = service.read(identifier)
    url = f"/api/conversations/{identifier}/messages"
    payload = {"message_id": str(uuid4()), "content": "帮我规划杭州行程", "include_accessibility": True}
    with TestClient(app, headers=AUTH) as client:
        def rejected(revision):
            response = client.post(url, json={**payload, "preference_revision": revision})
            assert response.status_code == 409 and response.json()["detail"]["code"] == "preferences_conflict"
            assert "轮椅友好" not in response.text
            assert service.read(identifier) == before and not service.turns
            assert not service.model.planner_calls and not service.tools.listed

        rejected("missing")
        rejected(save_preferences(service)["revision"])
        rejected(save_preferences(service, enabled=False, accessibilityNeeds=["轮椅友好"])["revision"])
        reviewed = save_preferences(service, accessibilityNeeds=["轮椅友好"])["revision"]
        for invalid in ("true", 1, None):
            options = {**payload, "preference_revision": reviewed, "include_accessibility": invalid}
            assert client.post(url, json=options).status_code == 422
        changed = save_preferences(service, accessibilityNeeds=["轮椅友好"], homeCity="苏州")["revision"]
        rejected(reviewed)
        service.preferences.path.write_bytes(b"{broken")
        rejected(changed)
        rejected(service.preferences.read()["revision"])
        service.preferences.path.write_bytes(b'{"schema":99}')
        rejected(changed)


def test_accessibility_is_for_one_message_only_including_retries_and_clarification(app, monkeypatch):
    async def run():
        service = app.state.agents
        service.model = FakeModel([route("clarification", "已收到「轮椅友好」，打算去几天？"), route("answer")])
        service.tools = FakeTools()
        identifier = conversation(app)
        saved = save_preferences(service, homeCity="苏州", lodgingPreference="高星酒店", preferredTransport="transit",
                                 accessibilityNeeds=["轮椅友好"])
        payload = SendMessage(message_id=uuid4(), content="想去杭州，尽量少走楼梯", preference_revision=saved["revision"],
                              include_accessibility=True)
        reads = 0
        read_raw = service.preferences._read_raw
        def counted_read():
            nonlocal reads
            reads += 1
            return read_raw()
        with monkeypatch.context() as patch:
            patch.setattr(service.preferences, "_read_raw", counted_read)
            await service.send(identifier, payload)
            await service.turns[identifier]
            assert reads == 1
        initial = json.loads(service.model.planner_calls[0][-1]["content"])
        assert initial["travel_preferences"] == {**MODEL_DEFAULTS, "preferredTransport": "transit",
                                                  "accessibilityNeeds": ["轮椅友好"]}
        latest = save_preferences(service, preferredTransport="walking", accessibilityNeeds=["视听辅助"])
        accepted = service.read(identifier)
        safe_reply = "已收到「出行便利需求」，打算去几天？"
        assert [item["content"] for item in accepted.data["messages"]] == [payload.content, safe_reply]
        with monkeypatch.context() as patch:
            patch.setattr(service.preferences, "_read_raw", lambda: pytest.fail("同一消息重试不应再读取画像"))
            assert await service.send(identifier, payload) == accepted
        assert len(service.model.planner_calls) == 1 and not service.turns
        await service.send(identifier, SendMessage(message_id=uuid4(), content="两天", preference_revision=latest["revision"]))
        await service.turns[identifier]
        followup = service.model.planner_calls[-1]
        assert json.loads(followup[-1]["content"])["travel_preferences"] == {**MODEL_DEFAULTS, "preferredTransport": "walking"}
        assert {"role": "user", "content": payload.content} in followup
        assert {"role": "assistant", "content": safe_reply} in followup
        assert "轮椅友好" not in json.dumps(followup[1:], ensure_ascii=False)
        stored = json.dumps(service.read(identifier).data, ensure_ascii=False)
        assert not any(value in stored for value in ("轮椅友好", "视听辅助", "苏州", "高星酒店", "include_accessibility"))
        await service.stop()
    asyncio.run(run())


@pytest.mark.parametrize("fen,yuan", [(0, "0.00"), (1, "0.01"), (300000, "3000.00"), (99999999, "999999.99"), (None, None)])
def test_direct_planner_boundary_uses_exact_yuan_string_without_fen(fen, yuan):
    async def run():
        preferences = {**DEFAULTS, "budgetAmountFen": fen}
        model = FakeModel([route(kind="answer", content="固定回复")])
        session, _ = session_for(model)
        await session._route("先说明规划条件", [], travel_preferences=preferences)
        context = json.loads(model.planner_calls[0][-1]["content"])
        assert context["travel_preferences"] == {**MODEL_DEFAULTS, "budgetTargetCny": yuan}
        assert "budgetAmountFen" not in json.dumps(model.planner_calls, ensure_ascii=False)
        assert preferences["budgetAmountFen"] == fen
        await session.aclose()
    asyncio.run(run())


def test_service_reads_once_at_acceptance_and_keeps_snapshot_through_execution_replan_summary(app, monkeypatch):
    async def run():
        service, store = app.state.agents, app.state.store
        history = [{"id": "earlier-user", "role": "user", "content": "已确认饮食清淡，不接受默认的重辣。"}]
        identifier = conversation(app, history)
        original_trip = trip_result()
        store.mutate(identifier, lambda data: data.update(**original_trip))
        saved = save_preferences(service)
        count = 0
        snapshot = service.preferences.snapshot
        def counted_snapshot(*args, **kwargs):
            nonlocal count
            count += 1
            return snapshot(*args, **kwargs)
        monkeypatch.setattr(service.preferences, "snapshot", counted_snapshot)
        calls = 0
        async def weather(_name, _arguments):
            nonlocal calls
            calls += 1
            if calls == 1:
                run_id = service.sessions[identifier].snapshot()["run_id"]
                save_preferences(service, budgetAmountFen=800000, pace="packed")
                assert service.sessions[identifier].snapshot()["run_id"] == run_id
                raise RuntimeError("固定失败，要求规划 Agent 调整")
            return {"content": [{"type": "text", "text": "固定天气资料"}], "isError": False}
        application = applied(budgetTargetCny=user_value("5000.00", "全程预算5000元"), pace=user_value("packed", "本次紧凑"),
                              dietaryNotes=user_value("清淡", "已确认饮食清淡", "history"))
        model = FakeModel([planned("不可信自由摘要：未采用家庭同行", application), planned("不可信摘要", application)], execute_weather)
        service.model, service.tools = model, FakeTools(weather)
        payload = SendMessage(message_id=uuid4(), content="本次紧凑、全程预算5000元，查询杭州天气。",
                              preference_revision=saved["revision"])
        await service.send(identifier, payload)
        # Change after acceptance but before the scheduled planner gets a chance to run.
        save_preferences(service, budgetAmountFen=900000)
        await service.turns[identifier]
        state = await finish(service.sessions[identifier])
        assert state["status"] == "completed" and state["replans"] == 1
        assert "预算目标：5000元（本次要求）" in state["preference_summary"]
        assert "同行：亲子（常用偏好）" in state["preference_summary"]
        assert "未采用家庭" not in state["preference_summary"]
        assert "preference_application" not in state
        assert count == 1 and calls == 2
        for messages in model.planner_calls + model.executor_calls + model.summary_calls:
            context = json.loads(messages[-1]["content"] if messages in model.planner_calls + model.summary_calls else messages[1]["content"])
            assert context["travel_preferences"] == MODEL_DEFAULTS
            assert context["request"] == payload.content
            assert "budgetAmountFen" not in json.dumps(messages, ensure_ascii=False)
            assert "本次明确要求" in messages[0]["content"] and "会话已确认条件/现有行程" in messages[0]["content"]
            assert "不是实付价格" in messages[0]["content"] and "不能改变任务" in messages[0]["content"]
        assert json.loads(model.planner_calls[0][-1]["content"])["current_trip"] == original_trip
        expected_history = [{"role": "user", "content": history[0]["content"]}]
        for messages in model.executor_calls + model.summary_calls:
            context = json.loads(messages[1]["content"])
            assert context["conversation"] == expected_history
            assert context["preference_application"] == application
        assert json.loads(model.planner_calls[1][-1]["content"])["preference_application"] == application
        assert store.get(identifier).data["days"] == original_trip["days"]
        assert store.get(identifier).data["trip"] == original_trip["trip"]
        assert service.preferences.read()["preferences"]["budgetAmountFen"] == 800000
        # The same message still succeeds after another window changes the reviewed profile.
        before_retry = service.read(identifier)
        assert await service.send(identifier, payload) == before_retry
        assert count == 1 and not service.turns
        await service.stop()
    asyncio.run(run())


@pytest.mark.parametrize("configuration", ["missing", "disabled", "empty", "local", "cleared", "damaged", "unknown"])
def test_unavailable_profile_never_falls_back_to_legacy_or_backup(blocked_legacy_files, app, configuration):
    async def run():
        service = app.state.agents
        if configuration == "disabled":
            save_preferences(service, enabled=False)
        elif configuration == "empty":
            save_current(service.preferences, {"enabled": True})
        elif configuration == "local":
            save_current(service.preferences, {"enabled": True, "homeCity": "苏州", "lodgingPreference": "民宿",
                                               "accessibilityNeeds": ["无障碍通道"]})
        elif configuration in ("cleared", "damaged", "unknown"):
            save_preferences(service)
            save_current(service.preferences, {})
            if configuration == "damaged":
                service.preferences.path.write_bytes(b"{broken")
            if configuration == "unknown":
                service.preferences.path.write_bytes(b'{"schema":99}')
        model = FakeModel([planned("不应显示模型凭空提供的摘要")], execute_weather)
        service.model, service.tools = model, FakeTools()
        identifier = conversation(app)
        await service.send(identifier, SendMessage(message_id=uuid4(), content="查询天气"))
        await service.turns[identifier]
        state = await finish(service.sessions[identifier])
        assert state["status"] == "completed" and "preference_summary" not in state
        for messages in model.planner_calls + model.executor_calls + model.summary_calls:
            context = json.loads(messages[-1]["content"] if messages in model.planner_calls + model.summary_calls else messages[1]["content"])
            assert "travel_preferences" not in context
            assert "LEGACY-ONLY" not in json.dumps(messages)
        if configuration in ("damaged", "unknown"):
            warning = service.preferences.read()["error"]
            assert any(item["content"] == warning for item in service.read(identifier).data["messages"])
        await service.stop()
    asyncio.run(run())


@pytest.mark.parametrize("kind", ["answer", "weather", "trip"])
def test_off_skips_profile_across_all_steps_then_next_message_uses_defaults(app, monkeypatch, kind):
    async def run():
        service = app.state.agents
        save_preferences(service, dietaryNotes="PROFILE_ONLY", preferredTransport="transit", accessibilityNeeds=["轮椅友好"])
        text = {"answer": "你好", "weather": "我想查杭州天气", "trip": "帮我排杭州一日游"}[kind]
        identifier = conversation(app, [{"id": "earlier", "role": "user", "content": "我喜欢西湖"}])
        if kind == "weather":
            app.state.store.mutate(identifier, lambda data: data.update(**trip_result()))
            model = FakeModel([reply("结构错误"), route(), route()], execute_weather)
            service.tools = weather_with_replan()
        elif kind == "trip":
            model, service.tools = FakeModel([trip_route()], execute_trip), Maps()
        else:
            model, service.tools = FakeModel([route("answer")]), FakeTools()
        service.model = model
        payload = SendMessage(message_id=uuid4(), content=text, preference_mode="off", preference_revision="outdated")
        with monkeypatch.context() as patch:
            patch.setattr(service.preferences, "_read_raw", lambda: pytest.fail("关闭后仍读取画像"))
            await service.send(identifier, payload)
            await service.turns[identifier]
            if kind != "answer":
                state = await finish(service.sessions[identifier])
                assert state["status"] == "completed" and "preference_summary" not in state
        initial = json.loads(model.planner_calls[0][-1]["content"])
        assert initial["request"] == text and model.planner_calls[0][1]["content"] == "我喜欢西湖"
        if kind == "weather":
            assert initial["current_trip"] == trip_result()
            assert len(model.planner_calls) == 3 and state["replans"] == 1 and model.summary_calls
            assert json.loads(model.planner_calls[1][-1]["content"])["planning_feedback"]
        elif kind == "trip":
            assert service.read(identifier).data["trip"]["destination"] == "杭州"
        assert_no_profile(model.planner_calls + model.executor_calls + model.summary_calls)
        model.routes.append(route("answer"))
        await service.send(identifier, SendMessage(message_id=uuid4(), content="下一条"))
        await service.turns[identifier]
        next_preferences = json.loads(model.planner_calls[-1][-1]["content"])["travel_preferences"]
        assert next_preferences["dietaryNotes"] == "PROFILE_ONLY" and "accessibilityNeeds" not in next_preferences
        await service.stop()
    asyncio.run(run())


def test_direct_session_copies_input_and_generates_summary_from_validated_fields():
    async def run():
        preferences = deepcopy(DEFAULTS)
        model = FakeModel([planned()], execute_weather)
        session, _ = session_for(model)
        await session.chat("查询天气", travel_preferences=preferences)
        preferences["budgetAmountFen"] = 99999999
        state = await finish(session)
        assert state["status"] == "completed"
        assert "预算目标：3000元（常用偏好）" in state["preference_summary"]
        assert "同行：亲子（常用偏好）" in state["preference_summary"]
        assert json.loads(model.executor_calls[0][1]["content"])["travel_preferences"] == MODEL_DEFAULTS
        await session.aclose()
    asyncio.run(run())


@pytest.mark.parametrize("setting", ["damaged", "disabled", "off", "changed"])
def test_followup_does_not_copy_or_interrupt_active_task(blocked_legacy_files, app, setting):
    async def run():
        service = app.state.agents
        started, release = asyncio.Event(), asyncio.Event()
        async def weather(_name, _arguments):
            started.set()
            await release.wait()
            return {"content": [{"type": "text", "text": "固定天气资料"}], "isError": False}
        application = applied()
        application["dietaryNotes"]["value"] = "PROFILE_ONLY"
        plan = reply(name="route_request", arguments={"kind": "plan", "content": "已收到查询请求。",
            "steps": ["按 PROFILE_ONLY 查询杭州天气"], "preference_application": application})
        model = FakeModel([plan, route(kind="progress")], execute_weather)
        service.model, service.tools = model, FakeTools(weather)
        save_preferences(service, dietaryNotes="PROFILE_ONLY")
        identifier = conversation(app)
        await service.send(identifier, SendMessage(message_id=uuid4(), content="查询天气"))
        await service.turns[identifier]
        await asyncio.wait_for(started.wait(), 1)
        session = service.sessions[identifier]
        before = session.snapshot()
        assert "PROFILE_ONLY" in before["preference_summary"] and "PROFILE_ONLY" in before["plan"][0]
        if setting == "damaged":
            service.preferences.path.write_bytes(b"{broken preferences")
        elif setting == "disabled":
            save_preferences(service, enabled=False)
        elif setting == "changed":
            save_preferences(service, dietaryNotes="NEW_ONLY")
        mode = "off" if setting == "off" else "default"
        await service.send(identifier, SendMessage(message_id=uuid4(), content="进度怎样", preference_mode=mode))
        await service.turns[identifier]
        assert session.snapshot() == before
        if setting == "damaged":
            assert service.preferences.path.read_bytes() == b"{broken preferences"
            messages = app.state.store.get(identifier).data["messages"]
            warning = service.preferences.read()["error"]
            assert "不使用默认偏好" in warning
            assert sum(item["content"] == warning for item in messages) == 1
        if setting == "changed":
            assert "NEW_ONLY" in json.dumps(model.planner_calls[1]) and "PROFILE_ONLY" not in json.dumps(model.planner_calls[1])
        else:
            assert_no_profile(model.planner_calls[1:])
        assert {"role": "assistant", "content": "已收到查询请求。"} in model.planner_calls[1]
        active = json.loads(model.planner_calls[1][-1]["content"])["current_run"]
        assert active["run_id"] == before["run_id"] and active["tool_calls"] == 1
        assert not {"plan", "content", "results", "error"}.intersection(active)
        release.set()
        state = await finish(session)
        assert state["status"] == "completed" and state["run_id"] == before["run_id"]
        assert json.loads(model.summary_calls[0][-1]["content"])["travel_preferences"] == {**MODEL_DEFAULTS, "dietaryNotes": "PROFILE_ONLY"}
        assert "LEGACY-ONLY" not in json.dumps(model.planner_calls + model.executor_calls + model.summary_calls)
        await service.stop()
    asyncio.run(run())


def test_clarification_keeps_confirmed_history_ahead_of_new_defaults(app):
    async def run():
        service = app.state.agents
        model = FakeModel([route(kind="clarification", content="已记下本次预算5000元，请问目的地？"), planned(application=applied(budgetTargetCny=user_value("5000.00", "本次预算5000元", "history")))], execute_weather)
        service.model, service.tools = model, FakeTools()
        save_preferences(service)
        identifier = conversation(app)
        await service.send(identifier, SendMessage(message_id=uuid4(), content="本次预算5000元，查天气"))
        await service.turns[identifier]
        await service.send(identifier, SendMessage(message_id=uuid4(), content="杭州"))
        await service.turns[identifier]
        state = await finish(service.sessions[identifier])
        assert state["status"] == "completed" and "5000元" in state["preference_summary"]
        assert "本次预算5000元" in model.planner_calls[1][1]["content"]
        assert "已记下本次预算5000元" in model.planner_calls[1][2]["content"]
        context = json.loads(model.executor_calls[0][1]["content"])
        assert context["request"] == "杭州"
        assert any("本次预算5000元" in item["content"] for item in context["conversation"])
        await service.stop()
    asyncio.run(run())


@pytest.mark.parametrize("source", ["request", "history"])
def test_text_opt_out_after_direct_request_or_clarification_stays_fixed_on_replan(app, source):
    async def run():
        service = app.state.agents
        save_preferences(service, dietaryNotes="PROFILE_ONLY")
        identifier = conversation(app)
        quote = "本次不用默认偏好"
        application = {"global_opt_out": {"source": source, "quote": quote},
                       **{key: {"status": "opt_out", "value": None, "evidence": None} for key in MODEL_DEFAULTS}}
        routes = [planned(application=application), planned(application=application)]
        texts = [quote + "，查杭州天气"]
        if source == "history":
            routes.insert(0, route("clarification", "请问哪个城市？"))
            texts = [quote + "，查天气", "杭州"]
        model = FakeModel(routes, execute_weather)
        service.model, service.tools = model, weather_with_replan()
        for text in texts:
            await service.send(identifier, SendMessage(message_id=uuid4(), content=text))
            await service.turns[identifier]
        state = await finish(service.sessions[identifier])
        assert state["status"] == "completed" and state["replans"] == 1
        assert state["preference_summary"].count("本次不使用默认") == 4
        first = json.loads(model.planner_calls[0][-1]["content"])
        assert first["travel_preferences"]["dietaryNotes"] == "PROFILE_ONLY"
        assert quote in model.planner_calls[-2][1]["content"]
        after_opt_out = [model.planner_calls[-1][-1], *(messages[1] for messages in model.executor_calls + model.summary_calls)]
        for message in after_opt_out:
            context = json.loads(message["content"])
            assert context["preference_application"] == application
            assert "travel_preferences" not in context and "PROFILE_ONLY" not in message["content"]
        await service.stop()
    asyncio.run(run())


def test_replaced_task_cannot_restore_old_preferences_summary_with_late_model_result():
    async def run():
        started, release = asyncio.Event(), asyncio.Event()
        class LateModel(FakeModel):
            waiting = True
            async def chat(self, messages, tools=None, **kwargs):
                if tools and tools[0]["function"]["name"] != "route_request" and self.waiting:
                    self.waiting = False
                    started.set()
                    try:
                        await release.wait()
                    except asyncio.CancelledError:
                        await release.wait()
                    return reply("旧任务迟到结果，不能覆盖新任务")
                return await super().chat(messages, tools, **kwargs)
        model = LateModel([planned("旧任务3000元慢节奏"), planned()], execute_weather)
        session, events = session_for(model)
        first = await session.chat("旧查询", travel_preferences=DEFAULTS)
        await asyncio.wait_for(started.wait(), 1)
        second = await session.chat("改查新请求；本次不用默认偏好")
        final = await finish(session)
        assert first["run_id"] != second["run_id"] and final["status"] == "completed"
        assert "preference_summary" not in final
        release.set()
        await asyncio.gather(*list(session._tasks), return_exceptions=True)
        assert session.snapshot() == final
        assert all("preference_summary" not in event for event in events if event["run_id"] == second["run_id"])
        await session.aclose()
    asyncio.run(run())


def test_service_shows_preference_validation_error_without_starting_tools(app):
    async def run():
        service = app.state.agents
        save_preferences(service)
        service.model, service.tools = FakeModel([planned(application=False), planned(application=False)], execute_weather), FakeTools()
        identifier = conversation(app)
        await service.send(identifier, SendMessage(message_id=uuid4(), content="生成杭州1天行程"))
        await service.turns[identifier]
        data = app.state.store.get(identifier).data
        assert data["agentPending"] is False
        assert any("偏好采用结果缺失或矛盾" in item["content"] for item in data["messages"] if item["role"] == "assistant")
        assert not service.tools.calls and service.tools.listed == 0
        assert not data.get("trip") and data["days"] == []
        assert service.sessions[identifier].snapshot()["status"] == "idle"
        await service.stop()
    asyncio.run(run())
