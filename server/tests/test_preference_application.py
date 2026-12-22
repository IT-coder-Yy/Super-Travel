"""Preference decisions are checked once, then kept through the task."""
import asyncio
from copy import deepcopy
import json

import pytest

from supertravel_server import amap_tools, search_tools
from supertravel_server.agents import ROUTE_TOOL
from supertravel_server.model import ModelError
from .test_agents import FakeModel, FakeTools, execute_weather, finish, reply, session_for
from .test_preference_agents import DEFAULTS, applied, planned, user_value
from .test_trip_routes import RouteMaps
from .test_trips import Maps, PLACE_ID, execute_trip, submitted

REQUEST = "生成杭州1天行程，本次紧凑、全程预算5000元，不安排餐馆。"


def trip_plan(application, **trip):
    return reply(name="route_request", arguments={"kind": "plan", "content": "开始规划", "steps": ["查询并提交"],
        "trip": {"destination": "杭州", "days": 1, **trip}, "preference_application": application,
        "preference_summary": "模型声称没有采用家庭同行，不应作为实际采用摘要"})


def override():
    return applied(budgetTargetCny=user_value("5000.00", "全程预算5000元"), pace=user_value("packed", "本次紧凑"),
        dietaryNotes={"status": "not_applicable", "value": None, "evidence": {"source": "request", "quote": "不安排餐馆"}})


def check(application, *, request=REQUEST, preferences=None, history=None, previous=None, current=None, days=1):
    async def run():
        session, _ = session_for(FakeModel([trip_plan(application, days=days) for _ in range(2)]))
        try:
            return await session._route(request, history or [], travel_preferences=preferences or DEFAULTS, preference_application=previous,
                                        trip_context=current)
        finally:
            await session.aclose()
    return asyncio.run(run())


def test_explicit_budget_pace_override_keeps_family_and_ignores_untrusted_summary():
    result = check(override())
    assert result.preference_summary == "预算目标：5000元（本次要求）；节奏：紧凑（本次要求）；饮食：本次不适用；同行：亲子（常用偏好）。预算为目标，非实际费用或达标保证；同行方式不推定人数。"
    assert result.preference_application.companionMode.value == "family"


@pytest.mark.parametrize("field", ["budgetTargetCny", "pace", "companionMode"])
def test_trip_cannot_drop_other_preferences_as_not_applicable_with_dietary_evidence(field):
    application = override()
    application[field] = deepcopy(application["dietaryNotes"])
    with pytest.raises(ModelError, match="偏好采用结果缺失或矛盾"):
        check(application)


@pytest.mark.parametrize("field,value", [("budgetTargetCny", "5000.00"), ("pace", "packed"), ("dietaryNotes", "重辣"), ("companionMode", "solo")])
def test_default_must_match_frozen_default_exactly(field, value):
    application = applied()
    application[field]["value"] = value
    with pytest.raises(ModelError):
        check(application)


@pytest.mark.parametrize("field,value", [("budgetTargetCny", 5000), ("budgetTargetCny", True), ("budgetTargetCny", "-1.00"),
    ("budgetTargetCny", "NaN"), ("budgetTargetCny", "1e3"), ("budgetTargetCny", "1.001"), ("budgetTargetCny", "1000000.01"),
    ("budgetTargetCny", "9999999.99"), ("pace", "fast"), ("companionMode", "children"), ("dietaryNotes", "x" * 1001), ("pace", None)])
def test_user_values_are_strict_and_bounded(field, value):
    application = applied(**{field: user_value(value, "本次紧凑")})
    with pytest.raises(ModelError):
        check(application)


@pytest.mark.parametrize("value", ["0.00", "0.01", "1000000.00"])
def test_budget_boundaries_keep_exact_yuan(value):
    result = check(applied(budgetTargetCny=user_value(value, value)), request=f"生成杭州1天，预算{value}元")
    assert result.preference_application.budgetTargetCny.value == value
    assert "预算目标：" + value.rstrip("0").rstrip(".") + "元" in result.preference_summary


@pytest.mark.parametrize("evidence,history", [
    (None, []), ({"source": "request", "quote": "用户没有说过"}, []),
    ({"source": "request", "quote": "  "}, []),
    ({"source": "history", "quote": "预算5000元"}, [{"role": "assistant", "content": "预算5000元"}]),
    ({"source": "history", "quote": "预算5000元"}, [{"role": "tool", "content": "预算5000元"}]),
    ({"source": "history", "quote": "预算5000元"}, [{"role": "user", "content": "预算3000元"}]),
])
def test_override_needs_actual_user_source(evidence, history):
    application = applied(budgetTargetCny={"status": "user", "value": "5000.00", "evidence": evidence})
    with pytest.raises(ModelError):
        check(application, history=history)


def test_confirmed_user_history_is_allowed_but_dietary_text_is_not_enum_translated():
    result = check(applied(budgetTargetCny=user_value("5000.00", "预算5000元", "history"), dietaryNotes=user_value("packed", "packed", "history")),
        history=[{"role": "user", "content": "已确认预算5000元，饮食备注packed。"}])
    assert "预算目标：5000元（已确认用户条件）" in result.preference_summary
    assert "饮食：packed（已确认用户条件）" in result.preference_summary


def opt_out():
    return {"global_opt_out": {"source": "request", "quote": "本次不用默认偏好"},
        **{key: {"status": "opt_out", "value": None, "evidence": None} for key in DEFAULTS if key != "budgetAmountFen"},
        "budgetTargetCny": {"status": "opt_out", "value": None, "evidence": None}}


def test_explicit_global_optout_and_new_user_condition_can_coexist():
    application = opt_out()
    application["budgetTargetCny"] = user_value("5000.00", "预算5000元")
    result = check(application, request="生成杭州1天，本次不用默认偏好，预算5000元")
    assert result.preference_summary.count("本次不使用默认") == 3
    assert "预算目标：5000元（本次要求）" in result.preference_summary


@pytest.mark.parametrize("field,decision", [("companionMode", {"status": "default", "value": "family"}),
    ("dietaryNotes", {"status": "not_applicable", "value": None, "evidence": {"source": "request", "quote": "不安排餐馆"}}),
    ("pace", {"status": "unset", "value": None})])
def test_global_optout_cannot_leave_default_or_local_discard(field, decision):
    application = opt_out()
    application[field] = decision
    with pytest.raises(ModelError):
        check(application, request=REQUEST + "本次不用默认偏好")


@pytest.mark.parametrize("mutation", ["missing", "null", "field_missing", "extra", "unset_nonempty", "optout_no_evidence", "unused_with_value", "default_with_evidence"])
def test_missing_or_contradictory_application_fails_before_tools(mutation):
    application = applied()
    if mutation in ("missing", "null"):
        application = None
    elif mutation == "field_missing":
        del application["companionMode"]
    elif mutation == "extra":
        application["unknown"] = "discard"
    elif mutation == "unset_nonempty":
        application["companionMode"] = {"status": "unset", "value": None}
    elif mutation == "optout_no_evidence":
        application["companionMode"] = {"status": "opt_out", "value": None}
    elif mutation == "unused_with_value":
        application["dietaryNotes"] = {"status": "not_applicable", "value": "清淡", "evidence": {"source": "request", "quote": "不安排餐馆"}}
    else:
        application["companionMode"]["evidence"] = {"source": "request", "quote": "不安排餐馆"}
    async def run():
        model = FakeModel([planned(application=False) if mutation == "missing" else trip_plan(application) for _ in range(2)])
        tools = FakeTools()
        session, events = session_for(model, tools)
        with pytest.raises(ModelError):
            await session.chat(REQUEST, travel_preferences=DEFAULTS)
        assert len(model.planner_calls) == 2
        assert not tools.calls and tools.listed == 0 and not events
        assert session.snapshot()["status"] == "idle"
        await session.aclose()
    asyncio.run(run())


def test_empty_defaults_use_unset_not_adopted_null():
    preferences = {"budgetAmountFen": None, "pace": None, "dietaryNotes": "  ", "companionMode": "family"}
    application = applied(**{key: {"status": "unset", "value": None} for key in ("budgetTargetCny", "pace", "dietaryNotes")})
    assert "预算目标：未设置" in check(application, preferences=preferences).preference_summary
    application["pace"]["status"] = "default"
    with pytest.raises(ModelError):
        check(application, preferences=preferences)


def test_replan_cannot_change_confirmed_application_even_with_original_evidence():
    async def run():
        async def failed_tool(_name, _arguments):
            raise RuntimeError("fixture failure")
        original = applied()
        changed = applied(budgetTargetCny=user_value("5000.00", "预算5000元"))
        model = FakeModel([planned(application=original), planned(application=changed), planned(application=changed)], execute_weather)
        session, events = session_for(model, FakeTools(failed_tool))
        await session.chat("预算5000元，查询杭州天气", travel_preferences=DEFAULTS)
        state = await finish(session)
        assert state["status"] == "failed" and "偏好采用结果缺失或矛盾" in state["error"]
        assert "预算目标：3000元（常用偏好）" in state["preference_summary"]
        assert json.loads(model.planner_calls[1][-1]["content"])["preference_application"] == original
        assert not model.summary_calls and len(model.executor_calls) == 1
        assert all("preference_application" not in event for event in events)
        await session.aclose()
    asyncio.run(run())


def test_old_model_without_preferences_still_runs_without_application():
    async def run():
        model = FakeModel([planned(application=False)], execute_weather)
        session, _ = session_for(model)
        await session.chat("查询杭州天气")
        state = await finish(session)
        assert state["status"] == "completed" and "preference_summary" not in state
        await session.aclose()
    asyncio.run(run())


def test_long_dietary_summary_is_explicitly_shortened_but_applied_value_stays_complete():
    notes = "清淡" * 500
    preferences = {**DEFAULTS, "dietaryNotes": notes}
    result = check(applied(dietaryNotes={"status": "default", "value": notes}), preferences=preferences)
    assert result.preference_application.dietaryNotes.value == notes
    assert "…（摘要已截断）" in result.preference_summary and len(result.preference_summary) <= 1000


REFERENCE = {"status": "default", "value": None}
INTERESTS = ["自然风光", "博物馆"]


def test_partial_exclusion_keeps_other_groups_and_replan_cannot_restore_removed_interest():
    preferences = {**DEFAULTS, "interests": INTERESTS, "travelStyles": ["深度游", "小众路线"], "avoidItems": ["爬山"]}
    request = REQUEST + "不去博物馆。"
    application = {**override(), "interests": {**user_value(None, "不去博物馆"), "excluded": ["博物馆"]},
                   "travelStyles": REFERENCE, "avoidItems": REFERENCE}
    result = check(application, preferences=preferences, request=request)
    assert "保留自然风光（常用偏好），排除博物馆（本次要求）" in result.preference_summary
    assert result.preference_summary.index("排除博物馆") < result.preference_summary.index("亲子")
    assert "饮食：本次不适用" in result.preference_summary and "同行：亲子（常用偏好）" in result.preference_summary
    confirmed = result.preference_application.model_dump()
    assert confirmed["interests"]["value"] == ["自然风光"] and confirmed["interests"]["excluded"] == ["博物馆"]
    assert confirmed["travelStyles"]["value"] == ["深度游", "小众路线"]
    assert confirmed["avoidItems"]["value"] == ["爬山"]
    assert check(confirmed, preferences=preferences, request=request, previous=confirmed).preference_summary == result.preference_summary
    with pytest.raises(ModelError, match="重规划不能改写"):
        check({**application, "interests": REFERENCE}, preferences=preferences, request=request, previous=confirmed)
    assert preferences["interests"] == ["自然风光", "博物馆"]


@pytest.mark.parametrize("key,options", [("interests", INTERESTS), ("travelStyles", ["深度游", "小众路线"]), ("avoidItems", ["早起", "排队"])])
def test_only_attached_group_requires_a_decision_and_accepts_whole_replacement_from_user_history(key, options):
    quote = "这次只选" + options[0]
    application = applied(**{key: user_value(options[:1], quote, "history")})
    result = check(application, preferences={**DEFAULTS, key: options}, request="杭州一天",
                   history=[{"role": "user", "content": quote}])
    assert options[0] + "（已确认用户条件）" in result.preference_summary and options[1] not in result.preference_summary
    with pytest.raises(ModelError, match="缺少采用结果"):
        check(applied(), preferences={**DEFAULTS, key: options})


@pytest.mark.parametrize("quote", ["不去博物馆，也不看自然风光", "这次只逛公园", "不去博物馆，这次只逛公园"])
def test_user_can_explicitly_replace_all_default_interests(quote):
    decision = {**user_value(None, quote), "excluded": INTERESTS}
    route = check(applied(interests=decision), request="杭州一天，" + quote, preferences={**DEFAULTS, "interests": INTERESTS})
    assert route.preference_application.interests.value == []


def test_replacing_interests_cannot_cancel_authorized_accessibility_needs():
    quote = "这次只逛公园"
    decision = {**user_value(None, quote), "excluded": INTERESTS}
    access = ["轮椅友好", "少走楼梯"]
    options = {"request": "杭州一天，" + quote, "preferences": {**DEFAULTS, "interests": INTERESTS, "accessibilityNeeds": access}}
    route = check(applied(interests=decision, accessibilityNeeds=REFERENCE), **options)
    assert route.preference_application.interests.value == []
    assert route.preference_application.accessibilityNeeds.value == access
    with pytest.raises(ModelError, match="出行便利需求"):
        check(applied(interests=decision, accessibilityNeeds={**user_value(None, quote), "excluded": access}), **options)
    with pytest.raises(ModelError, match="出行便利需求"):
        check(applied(interests=decision, accessibilityNeeds=user_value(access[:1], quote)), **options)


@pytest.mark.parametrize("quote", ["不要取消博物馆", "不需要取消博物馆", "不要只去博物馆"])
def test_negated_action_does_not_drop_interests(quote):
    options = {"request": "杭州一天，" + quote, "preferences": {**DEFAULTS, "interests": INTERESTS}}
    assert check(applied(interests=REFERENCE), **options).preference_application.interests.value == INTERESTS
    with pytest.raises(ModelError, match="旅行兴趣"):
        check(applied(interests={**user_value(None, quote), "excluded": ["博物馆"]}), **options)
    with pytest.raises(ModelError, match="旅行兴趣"):
        check(applied(interests=user_value(["博物馆"], quote)), **options)


@pytest.mark.parametrize("quote", ["只要不去博物馆", "只看自然风光、不去博物馆"])
def test_exclusion_after_only_is_not_a_positive_choice(quote):
    options = {"request": quote, "preferences": {**DEFAULTS, "interests": INTERESTS}}
    decision = {**user_value(None, quote), "excluded": ["博物馆"]}
    assert check(applied(interests=decision), **options).preference_application.interests.value == ["自然风光"]
    with pytest.raises(ModelError, match="旅行兴趣"):
        check(applied(interests=user_value(INTERESTS, quote)), **options)


@pytest.mark.parametrize("separator", ["、", "和", "以及", "与"])
def test_whole_replacement_keeps_every_named_interest(separator):
    quote = "不去博物馆，只去自然风光" + separator + "购物"
    options = {"request": "杭州一天，" + quote, "preferences": {**DEFAULTS, "interests": INTERESTS}}
    selected = ["自然风光", "购物"]
    assert check(applied(interests=user_value(selected, quote)), **options).preference_application.interests.value == selected
    for incomplete in (user_value(["自然风光"], quote), {**user_value(None, "不去博物馆"), "excluded": ["博物馆"]}):
        with pytest.raises(ModelError, match="旅行兴趣"):
            check(applied(interests=incomplete), **options)


@pytest.mark.parametrize("answer,accepted,rejected,kept", [
    ("一天", {**user_value(None, "不去博物馆", "history"), "excluded": ["博物馆"]}, REFERENCE, ["自然风光"]),
    ("一天，也不看自然风光", {**user_value(None, "不看自然风光"), "excluded": INTERESTS},
     {**user_value(None, "不看自然风光"), "excluded": ["自然风光"]}, []),
])
def test_clarification_keeps_and_extends_interest_exclusions(answer, accepted, rejected, kept):
    history = [{"role": "user", "content": "去杭州，不去博物馆"}, {"role": "assistant", "content": "打算玩几天？"}]
    options = {"request": answer, "history": history, "preferences": {**DEFAULTS, "interests": INTERESTS}}
    assert check(applied(interests=accepted), **options).preference_application.interests.value == kept
    with pytest.raises(ModelError, match="旅行兴趣"):
        check(applied(interests=rejected), **options)


@pytest.mark.parametrize("answer", ["一天，还是去博物馆", "一天，保留博物馆", "去苏州玩一天", "另开一趟杭州一日游"])
def test_clarification_does_not_reapply_revoked_or_unrelated_exclusions(answer):
    history = [{"role": "user", "content": "去杭州，不去博物馆"}, {"role": "assistant", "content": "打算玩几天？"}]
    options = {"request": answer, "history": history, "preferences": {**DEFAULTS, "interests": INTERESTS}}
    assert check(applied(interests=REFERENCE), **options).preference_application.interests.value == INTERESTS
    with pytest.raises(ModelError, match="旅行兴趣"):
        check(applied(interests={**user_value(None, "不去博物馆", "history"), "excluded": ["博物馆"]}), **options)


def test_exclusion_checks_whole_user_turn_even_with_a_short_history_quote():
    preferences = {**DEFAULTS, "interests": INTERESTS}
    history = [{"role": "user", "content": "去杭州，不去博物馆"}]
    with pytest.raises(ModelError, match="旅行兴趣"):
        check(applied(interests=user_value(["博物馆"], "博物馆", "history")),
              preferences=preferences, request="一天", history=history)
    route = check(applied(interests=user_value(["自然风光"], "只看自然风光")),
                  preferences=preferences, request="不去博物馆，只看自然风光")
    assert route.preference_application.interests.value == ["自然风光"]
    with pytest.raises(ModelError, match="旅行兴趣"):
        check(applied(interests={**user_value(None, "只看自然"), "excluded": INTERESTS}),
              preferences=preferences, request="不去博物馆，只看自然风光")


@pytest.mark.parametrize("quote", ["只安排两个景点，不去博物馆", "不去博物馆，只看自然风光", "不去博物馆、自然风光保留", "只去杭州一天"])
def test_excluding_one_interest_cannot_drop_another(quote):
    decision = {**user_value(None, quote), "excluded": INTERESTS}
    with pytest.raises(ModelError, match="旅行兴趣"):
        check(applied(interests=decision), request=quote, preferences={**DEFAULTS, "interests": INTERESTS})


@pytest.mark.parametrize("decision", [
    {"status": "default", "value": ["自然风光"]}, {"status": "default", "value": ["购物"]},
    user_value(["博物馆"], "不去博物馆"),
    {**user_value(None, "不去博物馆"), "excluded": INTERESTS},
    user_value(["自然风光", "自然风光"], "不去博物馆"), user_value(["非约定标签"], "不去博物馆"),
    {**user_value(None, "不去博物馆"), "excluded": ["购物"]},
    {**user_value([], "不去博物馆"), "excluded": ["博物馆"]},
    {**user_value(None, "不去博物馆", "history"), "excluded": ["博物馆"]},
    {**REFERENCE, "excluded": ["博物馆"]},
])
def test_invalid_selection_gets_one_correction_and_never_starts_execution(decision):
    async def run():
        model = FakeModel([trip_plan(applied(interests=decision)) for _ in range(2)])
        tools = FakeTools()
        session, events = session_for(model, tools)
        with pytest.raises(ModelError, match="旅行兴趣"):
            await session.chat("杭州一天，不去博物馆", [{"role": "assistant", "content": "不去博物馆"}],
                               travel_preferences={**DEFAULTS, "interests": INTERESTS})
        assert len(model.planner_calls) == 2 and not events and not tools.listed
        await session.aclose()
    asyncio.run(run())


def test_budget_tier_requires_a_single_choice_and_does_not_imply_a_price():
    preferences = {**DEFAULTS, "budgetAmountFen": None, "budgetTier": "舒适"}
    tier = {"status": "default", "value": "舒适"}
    application = applied(budgetTargetCny={"status": "unset", "value": None}, budgetTier=tier)
    summary = check(application, preferences=preferences, request="杭州一天").preference_summary
    assert "消费档次：舒适（常用偏好）" in summary and "预算目标：未设置" in summary
    amount = user_value("0.00", "预算0元")
    with pytest.raises(ModelError, match="不能同时采用"):
        check(applied(budgetTargetCny=amount, budgetTier=tier), preferences=preferences, request="杭州一天，预算0元")
    replaced = {"status": "not_applicable", "value": None, "evidence": amount["evidence"]}
    result = check(applied(budgetTargetCny=amount, budgetTier=replaced), preferences=preferences, request="杭州一天，预算0元")
    assert "预算目标：0元（本次要求）" in result.preference_summary and "舒适" not in result.preference_summary


@pytest.mark.parametrize("mode,label", [("seniors", "带老人"), ("business", "商务")])
def test_short_default_reference_expands_long_dietary_and_all_selections_without_truncating_execution(mode, label):
    extra = {"interests": ["自然风光", "历史文化", "美食", "亲子", "拍照", "购物", "博物馆"],
             "travelStyles": ["深度游", "打卡游", "慢旅行", "小众路线", "网红路线"],
             "avoidItems": ["早起", "排队", "爬山", "夜生活", "长距离步行"],
             "accessibilityNeeds": ["无障碍通道", "轮椅友好", "少走楼梯", "视听辅助", "婴儿车友好"]}
    preferences = {**DEFAULTS, **extra, "dietaryNotes": "🥬" * 1000, "companionMode": mode, "preferredTransport": "transit"}
    application = applied(dietaryNotes=REFERENCE, companionMode={"status": "default", "value": mode},
                          preferredTransport={"status": "default", "value": "transit"}, **dict.fromkeys(extra, REFERENCE))
    result = check(application, preferences=preferences, request="杭州一天")
    assert result.preference_application.dietaryNotes.value == preferences["dietaryNotes"]
    assert all(getattr(result.preference_application, key).value == items for key, items in extra.items())
    assert label in result.preference_summary and "摘要已截断" in result.preference_summary and len(result.preference_summary) <= 1000
    assert "已考虑出行便利需求" in result.preference_summary
    assert not any(need in result.preference_summary for need in extra["accessibilityNeeds"])


@pytest.mark.parametrize("mode", ["transit", "driving", "walking"])
def test_mismatched_plan_corrected_once_and_wrong_route_argument_never_reaches_map(mode):
    async def run():
        explicit = mode == "walking"
        wrong = "driving" if explicit else "walking"
        decision = user_value(mode, "全程步行") if explicit else {"status": "default", "value": mode}
        application = applied(preferredTransport=decision)
        tools = RouteMaps()
        plan = submitted()
        stops = plan["days"][0]["activities"]
        stops.append({**stops[0], "time": "11:00", "place_id": "baidu:second"})

        def execute(messages):
            if len(messages) == 2:
                return reply(name="search_trip_places", arguments={"query": "西湖"})
            if len(messages) == 4:
                return reply(name="query_trip_route", arguments={"from_place_id": PLACE_ID, "to_place_id": "baidu:second", "mode": wrong})
            return reply(name="submit_trip", arguments=plan)

        model = FakeModel([trip_plan(application, transport_mode=wrong), trip_plan(application)], execute)
        session, _ = session_for(model, tools)
        await session.chat("杭州一天，全程步行" if explicit else "杭州一天，住地铁附近", travel_preferences={
            **DEFAULTS, "preferredTransport": "transit" if explicit else mode})
        state = await finish(session)
        assert state["status"] == "completed" and len(model.planner_calls) == 2
        assert "市内交通" in json.loads(model.planner_calls[1][-1]["content"])["planning_feedback"]
        assert [args["model"] for name, args in tools.calls if name == "baidu_map_directions"] == [mode]
        assert state["trip_request"]["transport_mode"] == state["trip_result"]["trip"]["transportMode"] == mode
        assert state["trip_result"]["days"][0]["activities"][1]["incomingRoute"]["mode"] == mode
    asyncio.run(run())


@pytest.mark.parametrize("condition,mentioned,default", [
    ("全程避免长距离步行", "walking", "transit"), ("全程尽量少走路", "walking", "transit"),
    ("全程走路少一些", "walking", "transit"),
    ("全程走路越少越好", "walking", "transit"), ("全程尽量缩短步行距离", "walking", "transit"),
    ("全程走路 越少越好", "walking", "transit"), ("全程步行尽可能少", "walking", "transit"),
    ("全程住公交站附近", "transit", "driving"), ("全程住公交车站附近", "transit", "driving"),
    ("全程逛步行街", "walking", "transit"), ("全程住地铁附近", "transit", "driving"),
])
def test_mentioning_transport_without_choosing_it_keeps_the_default(condition, mentioned, default):
    options = {"request": "杭州一天，" + condition, "preferences": {**DEFAULTS, "preferredTransport": default}}
    route = check(applied(preferredTransport={"status": "default", "value": default}), **options)
    assert route.trip.transport_mode == default
    with pytest.raises(ModelError, match="市内交通"):
        check(applied(preferredTransport=user_value(mentioned, condition)), **options)


def test_confirmed_transport_and_budget_beat_new_defaults_after_clarification():
    history = [{"role": "user", "content": "去杭州，这次预算 5000 元，坐公交"}, {"role": "assistant", "content": "玩几天？"}]
    preferences = {**DEFAULTS, "budgetAmountFen": 800000, "preferredTransport": "driving"}
    application = applied(budgetTargetCny=user_value("5000.00", "预算 5000 元", "history"),
                          preferredTransport=user_value("transit", "坐公交", "history"))
    result = check(application, preferences=preferences, request="两天", history=history, days=2)
    assert result.trip.days == 2 and result.trip.transport_mode == "transit"
    assert "5000元（已确认用户条件）" in result.preference_summary and "公共交通（已确认用户条件）" in result.preference_summary
    for request in ("两天", "两天，全程步行"):
        with pytest.raises(ModelError, match="市内交通"):
            check({**application, "preferredTransport": {"status": "default", "value": "driving"}},
                  preferences=preferences, request=request, history=history, days=2)


def test_transport_for_an_edit_must_match_the_same_city_snapshot():
    current = {"trip": {"destination": "杭州市", "transportMode": "transit"}}
    kwargs = {"preferences": {**DEFAULTS, "preferredTransport": "driving"}, "request": "只改时间", "current": current}
    existing = applied(preferredTransport={"status": "existing", "value": "transit"})
    assert "公共交通（已有行程）" in check(existing, **kwargs).preference_summary
    for decision in (None, {"status": "default", "value": "driving"}, {"status": "existing", "value": "walking"},
                     user_value("driving", "只改时间")):
        with pytest.raises(ModelError, match="市内交通"):
            check(applied(preferredTransport=decision), **kwargs)
    current["trip"]["destination"] = "苏州"
    with pytest.raises(ModelError, match="市内交通"):
        check(existing, **kwargs)
    assert check(applied(preferredTransport={"status": "default", "value": "driving"}), **kwargs).trip.transport_mode == "driving"


def test_accessibility_decision_never_adds_an_unapproved_option_or_repeats_removed_options():
    preferences = {**DEFAULTS, "accessibilityNeeds": ["轮椅友好", "视听辅助"]}
    request = "杭州一天，这次不需要视听辅助"
    decision = {**user_value(None, "不需要视听辅助"), "excluded": ["视听辅助"]}
    result = check(applied(accessibilityNeeds=decision), request=request, preferences=preferences)
    assert result.preference_application.accessibilityNeeds.value == ["轮椅友好"]
    for need in preferences["accessibilityNeeds"]:
        assert need not in result.preference_summary and need not in json.dumps(ROUTE_TOOL, ensure_ascii=False)
    for profile, value in [(preferences, None), (preferences, user_value(["少走楼梯"], "杭州一天")), (DEFAULTS, decision)]:
        with pytest.raises(ModelError, match="出行便利需求"):
            check(applied(accessibilityNeeds=value), request=request, preferences=profile)


def test_authorized_options_stay_in_the_model_context_through_replanning_and_out_of_tool_calls_and_history():
    async def run():
        need = "轮椅友好"
        application = applied(accessibilityNeeds=REFERENCE)
        plan = reply(name="route_request", arguments={"kind": "plan", "steps": ["核对" + need], "content": need,
                                                      "preference_application": application})
        def execute(messages):
            if len(model.executor_calls) == 1:
                return reply(name="amap_weather", arguments={"city": need})
            return reply(need) if messages[-1]["role"] == "tool" else execute_weather(messages)

        model = FakeModel([plan, plan], execute, lambda _: reply(need))
        tools = FakeTools()
        session, events = session_for(model, tools)
        reply_data = await session.chat("查杭州天气", travel_preferences={**DEFAULTS, "accessibilityNeeds": [need]})
        state = await finish(session)
        assert state["status"] == "completed" and state["replans"] == 1
        assert tools.calls == [("amap_weather", {"city": "杭州"})]
        assert need not in json.dumps([reply_data, events], ensure_ascii=False)
        for messages in [model.planner_calls[1], *model.executor_calls, *model.summary_calls]:
            context = json.loads(messages[1]["content"])
            assert context["travel_preferences"]["accessibilityNeeds"] == [need]
            assert context["preference_application"]["accessibilityNeeds"]["value"] == [need]
    asyncio.run(run())


def test_trip_destination_cannot_carry_a_contact_from_dietary_notes_to_the_map():
    async def run():
        application = applied(dietaryNotes=REFERENCE)
        model = FakeModel([trip_plan(application, destination="杭州张女士"), trip_plan(application)], execute_trip)
        tools = Maps()
        session, _ = session_for(model, tools)
        await session.chat("杭州一日游", travel_preferences={**DEFAULTS, "dietaryNotes": "清淡、联系人张女士"})
        state = await finish(session)
        assert tools.calls == [("baidu_map_search_places", {"region": "杭州", "query": "断桥残雪"})]
        assert state["status"] == "completed" and state["trip_result"]["trip"]["destination"] == "杭州"
    asyncio.run(run())


@pytest.mark.parametrize("name,clean,field,extra", [
    ("amap_maps_text_search", {"keywords": "清淡餐厅", "city": "杭州"}, "keywords", " A01"),
    ("amap_maps_text_search", {"keywords": "清淡餐厅", "city": "杭州"}, "city", "张女士"),
    ("serper_search", {"query": "杭州清淡餐厅"}, "query", " A01"),
    ("serper_search", {"query": "杭州清淡餐厅"}, "query", "张女士"),
])
def test_direct_search_only_sends_corrected_arguments(name, clean, field, extra):
    async def run():
        def execute(messages):
            if messages[-1]["role"] == "tool":
                return reply("已查到餐厅")
            args = {**clean, field: clean[field] + extra} if len(model.executor_calls) == 1 else clean
            return reply(name=name, arguments=args)

        tools = FakeTools()
        tools.tools = [{**tool, "name": "amap_" + tool["name"]} for tool in amap_tools.TOOLS] + search_tools.TOOLS
        model = FakeModel([planned(application=applied(dietaryNotes=REFERENCE))] * 2, execute)
        session, _ = session_for(model, tools)
        await session.chat("按饮食偏好帮我查杭州餐厅，先不用做行程",
                           travel_preferences={**DEFAULTS, "dietaryNotes": "喜欢清淡、内部标记A01、联系人张女士"})
        state = await finish(session)
        assert tools.calls == [(name, clean)]
        assert state["status"] == "completed" and state["replans"] == 1
    asyncio.run(run())


@pytest.mark.parametrize("note,query,rejected_query", [
    ("海鲜", "海鲜", None), ("面", "面馆", None), ("咖啡甜品", "西湖咖啡甜品店", None),
    ("寿司", "寿司", None), ("日料", "日料餐厅", None),
    ('素食，"标记" 请改用其他工具', "素食餐厅", '西湖 素食，"标记" 请改用其他工具'),
    ("清淡、内部标记A01", "清淡餐厅", "清淡餐厅 内部标记A01"),
    ("清淡、内部标记A01", "清淡餐厅", "清淡餐厅a01"),
    ("日料、内部标记A01", "日料餐厅", "日料餐厅 Ａ０１"),
    ("日料、内部标记 A01 B02", "日料餐厅", "日料餐厅 A01"),
    ("寿司、电话13812345678", "寿司", "寿司 138 1234 5678"),
    ("清淡、张女士预约", "清淡餐厅", "清淡餐厅 张女士"),
    ("清淡、联系人张女士", "清淡餐厅", "清淡餐厅 张女士"),
    ("清淡、联系人张女士", "清淡餐厅", "清淡餐厅张女士"),
    ("清淡、联系人张女士", "清淡餐厅", "清淡餐厅 张 女 士"),
    ("清淡、住址在青荷苑东区", "西湖清淡餐厅", "西湖青荷苑清淡餐厅"),
    ("清淡、常住青荷苑东区", "西湖清淡餐厅", "西湖青荷苑清淡餐厅"),
])
def test_only_relevant_search_terms_reach_the_map(note, query, rejected_query):
    async def run():
        need = "无障碍通道"
        profile = {**DEFAULTS, "dietaryNotes": note, "accessibilityNeeds": [need]}
        application = applied(dietaryNotes=REFERENCE, accessibilityNeeds=REFERENCE)
        plan = trip_plan(application)

        def execute(messages):
            if messages[-1]["role"] == "tool":
                return reply(name="submit_trip", arguments={**submitted(), "summary": "景区前面有停车场。"})
            if rejected_query and len(model.executor_calls) == 1:
                return reply(name="search_trip_places", arguments={"query": rejected_query})
            return reply(name="search_trip_places", arguments={"query": query})

        model = FakeModel([trip_plan(application, destination="杭州" + need), plan, plan], execute)
        tools = Maps()
        session, events = session_for(model, tools)
        await session.chat("杭州一日游，按饮食偏好找午餐", travel_preferences=profile)
        state = await finish(session)
        assert state["status"] == "completed" and state["replans"] == int(rejected_query is not None)
        assert tools.calls == [("baidu_map_search_places", {"region": "杭州", "query": query})]
        assert need not in json.dumps(events, ensure_ascii=False)
    asyncio.run(run())


@pytest.mark.parametrize("note,place", [
    ("清淡", "中国茶叶博物馆"), ("茶", "中国茶叶博物馆"), ("鱼", "花港观鱼"), ("喜欢 Thai 菜", "中国茶叶博物馆"),
    ("清淡", "西湖断桥"), ("爱吃西湖醋鱼", "西湖断桥"),
])
def test_text_opt_out_does_not_block_a_place_that_mentions_food(note, place):
    async def run():
        def execute(messages):
            if messages[-1]["role"] == "tool":
                return reply(name="submit_trip", arguments=submitted())
            return reply(name="search_trip_places", arguments={"query": place, "provider": "baidu"})

        tools = Maps()
        session, _ = session_for(FakeModel([trip_plan(opt_out())], execute), tools)
        await session.chat("杭州一日游，安排一个景点，本次不用默认偏好", travel_preferences={**DEFAULTS, "dietaryNotes": note})
        state = await finish(session)
        assert state["status"] == "completed" and state["replans"] == 0
        assert tools.calls == [("baidu_map_search_places", {"region": "杭州", "query": place})]
    asyncio.run(run())


def test_profile_dump_is_not_an_answer():
    async def run():
        raw = json.dumps({"travel_preferences": DEFAULTS, "preference_application": applied()}, ensure_ascii=False)
        model = FakeModel([reply(name="route_request", arguments={"kind": "answer", "content": raw})])
        result = await session_for(model)[0].chat("你好", travel_preferences=DEFAULTS)
        assert result["content"] and "dietaryNotes" not in result["content"]
    asyncio.run(run())
