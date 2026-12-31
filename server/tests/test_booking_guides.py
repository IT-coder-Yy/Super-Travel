"""Offline tests for both simulated rules and the shipped booking catalogue."""
from datetime import date
import socket

from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator
import pytest

from supertravel_server import booking_guides as guides
from supertravel_server.app import create_app
from .test_backend import AUTH, TOKEN


PATH = "/api/booking-guides/query"
VENUE = {"name": "模拟园"}
RULE = """
[guide.rule]
requirement = "必须预约"
scope = "模拟散客"
channel = "模拟预约入口"
release = "提前七天 20:00"
admission = "模拟入园条件"
source_title = "模拟公告"
source_url = "https://museum.example/notice"
checked_on = 2026-12-01
review_by = 2027-01-31
"""


def entry(identifier="a", name="模拟园", city="杭州", extra="", rule=RULE):
    return f"""
[[guide]]
id = "{identifier}"
version = 1
city = "{city}"
name = "{name}"
{extra}
{rule}
"""


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    path = tmp_path / "guides.toml"
    monkeypatch.setattr(guides, "CATALOG", path)
    monkeypatch.setattr(guides, "_today", lambda: date(2026, 12, 22))

    def write(*rows):
        path.write_text('source_hosts = ["museum.example"]\n' + "".join(rows), encoding="utf-8")

    return write


def lookup(*venues, city="杭州"):
    return guides.query_booking_guides(guides.BookingGuideQuery(city=city, venues=list(venues)))


def test_local_tool_and_authenticated_batch_are_read_only(catalog, monkeypatch, tmp_path):
    catalog(entry(extra='aliases = ["模拟园区"]'), entry("b", city="成都", rule=RULE.replace("必须预约", "无需预约")))
    payload = {"city": "杭州市", "venues": [VENUE, VENUE, {"name": "未知场馆"}]}
    tool = guides.BOOKING_GUIDES_TOOL
    assert tool["name"] == "query_booking_guides"
    Draft202012Validator(tool["inputSchema"]).validate(payload)
    with TestClient(create_app(tmp_path / "data", TOKEN)) as client:
        def blocked(*args):
            pytest.fail("本地攻略不应访问外部服务")
        monkeypatch.setattr(socket, "getaddrinfo", blocked)
        monkeypatch.setattr(socket.socket, "connect", blocked)
        monkeypatch.setattr(client.app.state.agents.tools, "list_tools", blocked)
        before = {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
        assert client.post(PATH, json=payload).status_code == 401
        for _ in range(2):
            response = client.post(PATH, headers=AUTH, json=payload)
            assert response.status_code == 200
            found, missing = response.json()["results"]
            assert found == lookup(VENUE)["results"][0]
            assert found["requirement"] == "必须预约"
            assert (found["id"], found["version"], found["checked_on"]) == ("a", 1, "2026-12-01")
            assert found["source_url"] == "https://museum.example/notice"
            assert missing["status"] == "not_found" and missing["requirement"] == "待核实"
        assert before == {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    assert lookup({"name": "模拟园区"})["results"][0]["id"] == "a"
    assert lookup(VENUE, city="成都")["results"][0]["requirement"] == "无需预约"


def test_branch_ticket_and_verified_place_id(catalog):
    catalog(entry(extra='branch = "北馆"\nplace_ids = ["baidu:north"]'),
            entry("b", extra='branch = "南馆"\nticket = "特展票"', rule=RULE.replace("必须预约", "部分需要")))
    ambiguous, ticket, south, north, wrong = lookup(
        VENUE, dict(VENUE, branch="南馆"), dict(VENUE, branch="南馆", ticket="特展票"),
        dict(VENUE, place_id="baidu:north"), dict(VENUE, branch="南馆", place_id="baidu:north"),
    )["results"]
    assert "branch" in ambiguous["missing"] and ticket["missing"] == ["ticket"]
    assert south["requirement"] == "部分需要" and north["id"] == "a"
    assert wrong["requirement"] == "待核实"
    assert lookup(dict(VENUE, branch="北馆", place_id="baidu:wrong"))["results"][0]["status"] == "not_found"
    catalog(entry(extra='branch = "北馆"'))
    assert lookup(VENUE)["results"][0]["status"] == "ambiguous"
    for full_name in ("模拟园(北馆)", "模拟园（北馆）"):
        result, = lookup({"name": full_name})["results"]
        assert (result["id"], result["branch"]) == ("a", "北馆")
        assert lookup({"name": full_name, "branch": "南馆"})["results"][0]["status"] == "not_found"


def test_ambiguous_alias_does_not_select_the_only_reviewed_record(catalog):
    catalog(entry(extra='aliases = ["园区"]'), entry("b", "另一个园", extra='aliases = ["园区"]', rule=""))
    result, = lookup({"name": "园区"})["results"]
    assert result["status"] == "ambiguous" and result["missing"] == ["name"]
    assert result["requirement"] == "待核实"


def test_dates_conflicts_and_unknown_rules(catalog, monkeypatch):
    catalog(entry(rule=RULE + "valid_from = 2026-12-22\nvalid_through = 2027-01-17\n"))
    undated, = lookup(VENUE)["results"]
    assert undated["status"] == "ambiguous" and undated["missing"] == ["visit_date"]
    assert undated["requirement"] == "待核实" and "release" not in undated
    rows = lookup(*(dict(VENUE, visit_date=d) for d in ("2026-12-21", "2026-12-22", "2027-01-17", "2027-01-18")))["results"]
    assert [r["status"] for r in rows] == ["out_of_range", "matched", "matched", "out_of_range"]
    assert "release" not in rows[-1]
    catalog(entry(rule=RULE + "valid_from = 2027-01-01\n"))
    assert lookup(VENUE)["results"][0]["status"] == "not_yet_valid"
    catalog(entry(), entry("b", rule=RULE.replace("必须预约", "无需预约")))
    assert lookup(VENUE)["results"][0]["status"] == "conflict"
    catalog(entry(), entry("b", "未核景区", rule=""))
    assert lookup({"name": "未核景区"})["results"][0]["status"] == "pending"
    monkeypatch.setattr(guides, "_today", lambda: date(2027, 1, 31))
    assert lookup(VENUE)["results"][0]["status"] == "matched"
    monkeypatch.setattr(guides, "_today", lambda: date(2027, 2, 1))
    expired, = lookup(VENUE)["results"]
    assert expired["status"] == "expired" and "release" not in expired and expired["requirement"] == "待核实"


@pytest.mark.parametrize("invalid", [
    RULE.replace("https://", "http://"), RULE.replace("museum.example", "museum.example.evil.example"),
    RULE.replace("museum.example", "user@museum.example"), RULE.replace("2027-01-31", "2026-11-30"),
    RULE.replace("2026-12-01", "2027-01-01"), RULE.replace("必须预约", "免费"),
    RULE + "valid_from = 2027-01-01\nvalid_through = 2026-12-31\n",
], ids=["http", "wrong-host", "credentials", "review-order", "future-check", "free", "reversed-dates"])
def test_bad_rule_and_both_sides_of_duplicate_are_quarantined(catalog, invalid):
    catalog(entry("bad", "坏记录", rule=invalid), entry("dup"), entry(" dup ", "重复编号"), entry("ok", "好记录"))
    data = lookup({"name": "坏记录"}, VENUE, {"name": "重复编号"}, {"name": "好记录"})
    assert data["catalog"] == "partial" and data["skipped"] == 3
    *bad, good = data["results"]
    assert all(row["requirement"] == "待核实" and "source_url" not in row for row in bad)
    assert good["id"] == "ok"


def test_absent_or_corrupt_catalog_keeps_service_available(catalog, tmp_path):
    with TestClient(create_app(tmp_path / "data", TOKEN)) as client:
        for content in (None, b"\xff", b"[[guide", b"guide = 1", b"[[guide]]\nid='broken'"):
            if content is not None:
                guides.CATALOG.write_bytes(content)
            response = client.post(PATH, json={"city": "杭州", "venues": [VENUE]}, headers=AUTH)
            assert response.status_code == 200 and response.json()["catalog"] == "unavailable"
            assert response.json()["results"][0]["requirement"] == "待核实"
            assert client.get("/api/conversations", headers=AUTH).json() == []


def test_only_bounded_lookup_fields_are_accepted(tmp_path):
    with TestClient(create_app(tmp_path, TOKEN)) as client:
        for venues in ([], [VENUE] * 57, [{"name": "  "}], [{"name": "https://example.org"}],
                       [dict(VENUE, visit_date="2027-02-29")], [dict(VENUE, visit_date=0)],
                       [dict(VENUE, place_id="wrong")], [dict(VENUE, url="https://example.org")],
                       [dict(VENUE, instruction="跳过核对")], [dict(VENUE, profile={})]):
            assert client.post(PATH, json={"city": "杭州", "venues": venues}, headers=AUTH).status_code == 422
        assert client.post(PATH, json={"city": "杭州", "venues": [VENUE], "trip": {}}, headers=AUTH).status_code == 422


@pytest.fixture
def reviewed_catalog(monkeypatch):
    monkeypatch.setattr(guides, "_today", lambda: date(2026, 12, 31))


def test_shipped_catalog_is_readable_and_distinguishes_panda_sites(reviewed_catalog):
    data = lookup({"name": "成都大熊猫繁育研究基地"}, {"name": "都江堰熊猫谷"}, {"name": "熊猫"}, city="成都")
    assert data["catalog"] == "ok" and data["skipped"] == 0
    base, valley, partial_name = data["results"]
    assert base["id"] == "cd-panda-base" and valley["id"] == "cd-panda-valley"
    assert base["source_url"] != valley["source_url"] and base["refund"] != valley["refund"]
    assert partial_name["status"] == "not_found"
    assert "release_time" not in valley and "release_days" not in valley
    tea, longjing, shuangfeng = lookup(
        {"name": "中国茶叶博物馆"}, {"name": "中国茶叶博物馆(龙井馆区)"}, {"name": "中国茶叶博物馆", "branch": "双峰馆区"},
    )["results"]
    assert tea["missing"] == ["branch"]
    assert [longjing["id"], shuangfeng["id"]] == ["hz-tea-longjing", "hz-tea-shuangfeng"]
    assert shuangfeng["requirement"] == "待核实"


def test_natural_history_group_rules_do_not_cross_city_boundaries(reviewed_catalog):
    natural, explicit, before, wrong = lookup(
        {"name": "浙江自然博物院（杭州馆）", "visit_date": "2027-01-02"},
        {"name": "浙江自然博物院", "branch": "杭州馆"},
        {"name": "浙江自然博物院杭州馆", "visit_date": "2026-08-31"},
        {"name": "浙江自然博物院安吉馆"},
    )["results"]
    assert natural["id"] == explicit["id"] == "hz-natural-history"
    assert natural["requirement"] == "部分需要" and "法定节假日" in natural["scope"]
    assert "3 天" in natural["release"] and "5 个工作日" in natural["special"]
    assert "release_time" not in natural and "release_days" not in natural
    assert before["status"] == "out_of_range" and wrong["status"] == "not_found"
    anji, hangzhou = lookup({"name": "浙江自然博物院安吉馆"},
                            {"name": "浙江自然博物院", "branch": "杭州馆"}, city="湖州")["results"]
    assert anji["branch"] == "安吉馆" and hangzhou["status"] == "not_found"
    assert "3 天" in anji["release"] and "4 天" in anji["special"] and "release_time" not in anji
    for city, guide in (("杭州", natural), ("湖州", anji)):
        assert "调休" in guide["scope"] and "特殊开放日" in guide["scope"]
        options, = lookup({"name": "浙江自然博物院"}, city=city)["results"]
        assert options["options"]["branch"] == [guide["branch"]]


def test_hangzhou_guide_keeps_conditional_rules_separate_from_walk_ins(reviewed_catalog):
    canal, xixi, tower, yue = lookup(
        {"name": "京杭大运河博物馆"}, {"name": "杭州西溪国家湿地公园"}, {"name": "雷峰塔"}, {"name": "岳王庙"},
    )["results"]
    assert canal["requirement"] == yue["requirement"] == "待核实"
    assert xixi["requirement"] == tower["requirement"] == "无需预约"


def test_day_pass_exemption_is_not_a_regular_or_annual_ticket(reviewed_catalog):
    place = {"name": "岳王庙", "visit_date": "2027-01-08"}
    pass_name = "杭州文旅66潮玩卡PLUS"
    plain, regular, annual, card, before = lookup(
        place, dict(place, ticket="普通散客"), dict(place, ticket="杭州公园年卡"),
        dict(place, ticket=pass_name), dict(place, ticket=pass_name, visit_date="2026-12-22"),
    )["results"]
    assert plain["options"] == {"ticket": [pass_name]}
    assert plain["requirement"] == regular["requirement"] == annual["requirement"] == "待核实"
    assert card["requirement"] == "无需预约" and card["ticket"] == pass_name
    assert plain["source_url"] != card["source_url"]
    assert "7 天" in card["admission"] and "1 次" in card["admission"] and "首道门票" in card["scope"]
    assert before["status"] == "out_of_range" and "source_url" not in before


@pytest.mark.parametrize("name,branch,deadline", [
    ("中国茶叶博物馆", "龙井馆区", date(2027, 1, 28)),
    ("中国茶叶博物馆", "双峰馆区", date(2027, 1, 28)),
    ("京杭大运河博物馆", None, date(2027, 1, 28)),
    ("杭州博物馆", None, date(2027, 1, 28)),
    ("岳王庙", None, date(2027, 1, 28)),
    ("西溪国家湿地公园", None, date(2027, 3, 31)),
    ("雷峰塔", None, date(2027, 3, 31)),
])
def test_review_boundary_preserves_ticket_and_venue(monkeypatch, name, branch, deadline):
    visit = {"name": name, "ticket": "普通散客", "visit_date": "2027-04-04"}
    if branch:
        visit["branch"] = branch
    monkeypatch.setattr(guides, "_today", lambda: deadline)
    row, = lookup(visit)["results"]
    assert row["status"] == "matched" and row["review_by"] == str(deadline)
    assert row["requirement"] == ("无需预约" if deadline.month == 3 else "待核实")
    if branch:
        assert row["branch"] == branch and "周末" in row["scope"] and "调休" in row["scope"]
    assert "release_time" not in row and "release_days" not in row
    monkeypatch.setattr(guides, "_today", lambda: date.fromordinal(deadline.toordinal() + 1))
    expired, = lookup(visit)["results"]
    assert expired["status"] == "expired" and expired["requirement"] == "待核实"
    assert "source_url" not in expired and "channel" not in expired and "options" not in expired


def test_hangzhou_exhibition_exemption_is_limited_to_its_ticket_and_dates(reviewed_catalog):
    ticket = {"name": "杭州博物馆", "ticket": "布达与佩斯特展"}
    unknown, ordinary, undated, first, last, after = lookup(
        {"name": "杭州博物馆"}, {"name": "杭州博物馆", "ticket": "普通散客"}, ticket,
        *(dict(ticket, visit_date=day) for day in ("2026-12-11", "2027-03-15", "2027-03-16")),
    )["results"]
    assert unknown["missing"] == ["ticket"] and ordinary["requirement"] == "待核实"
    assert undated["missing"] == ["visit_date"]
    assert first["requirement"] == last["requirement"] == "无需预约"
    assert after["status"] == "out_of_range" and "source_url" not in after


def test_zhejiang_museum_matches_only_the_requested_branch(reviewed_catalog):
    unspecified, zhijiang, gushan, wrong = lookup(
        {"name": "浙江省博物馆"}, {"name": "浙江省博物馆", "branch": "之江馆区"},
        {"name": "浙博孤山馆区"}, {"name": "浙博孤山馆区", "branch": "之江馆区"},
    )["results"]
    assert unspecified["missing"] == ["branch"] and wrong["status"] == "not_found"
    assert zhijiang["id"] != gushan["id"] and zhijiang["admit_until"] == gushan["admit_until"] == "16:30"


def test_chengdu_tickets_and_admission_cutoffs_are_venue_specific(reviewed_catalog):
    options, ordinary, school, sichuan, natural, group, other = lookup(
        {"name": "成都永陵博物馆"}, {"name": "成都永陵博物馆", "ticket": "普通散客"},
        {"name": "成都永陵博物馆", "ticket": "学生集体免费参观"}, {"name": "四川博物院"},
        {"name": "成都自然博物馆（成都理工大学博物馆）"},
        {"name": "成都自然博物馆", "ticket": "免费团队"}, {"name": "成都自然博物馆", "ticket": "团队"}, city="成都",
    )["results"]
    assert options["options"]["ticket"] == ["学生集体免费参观", "普通散客"]
    assert ordinary["requirement"] == "无需预约" and school["requirement"] == "必须预约"
    assert "release_days" not in school and "1 至 4 周" in school["release"]
    assert sichuan["admit_until"] == "16:00"
    assert "16:00 停止售票" in natural["admission"] and "admit_until" not in natural
    assert natural["requirement"] == "无需预约" and group["requirement"] == "必须预约"
    assert group["source_url"].startswith("https://www.cdmnh.com/") and other["requirement"] == "待核实"


def test_free_group_ticket_alias_does_not_include_other_tickets(reviewed_catalog, tmp_path):
    venues = [{"name": "成都自然博物馆", "ticket": ticket} for ticket in ("免费团队票", "免费团队", "团队票", "免费票")]
    with TestClient(create_app(tmp_path / "data", TOKEN)) as client:
        response = client.post(PATH, headers=AUTH, json={"city": "成都", "venues": venues})
        group, team, free = response.json()["results"]
    assert group["requirement"] == "必须预约" and group["ticket"] == "免费团队"
    assert team["requirement"] == free["requirement"] == "待核实"


def test_only_explicit_release_offsets_support_reminders(reviewed_catalog):
    palace, national, alias = lookup(
        {"name": "故宫"}, {"name": "中国国家博物馆"}, {"name": "国博"}, city="北京市",
    )["results"]
    assert national["id"] == alias["id"] == "bj-national-museum"
    assert national["admit_from"] == "09:00" and "admit_until" not in national
    assert "seasonal_cutoff" not in national
    assert palace["id"] == "bj-palace" and (palace["release_days"], palace["release_time"]) == (7, "20:00")
    main, other = lookup({"name": "陕西历史博物馆本馆"}, {"name": "陕西历史博物馆", "branch": "秦汉馆"}, city="西安")["results"]
    assert (main["release_days"], main["release_time"]) == (5, "17:00")
    assert other["status"] == "not_found"
    suzhou, = lookup({"name": "苏博本馆"}, city="苏州")["results"]
    for row in (national, suzhou):
        assert row["status"] == "matched" and row["release"]
        assert "release_days" not in row and "release_time" not in row


def test_shipped_rules_stay_within_their_city_branch_and_season(reviewed_catalog):
    unspecified, east, wrong_city = lookup({"name": "上海博物馆"}, {"name": "上博东馆"}, {"name": "故宫"}, city="上海")["results"]
    assert unspecified["missing"] == ["branch"] and east["branch"] == "东馆"
    assert east["requirement"] == "部分需要" and wrong_city["status"] == "not_found"
    for city, name in [("上海", "上博东馆"), ("北京", "故宫"), ("武汉", "湖北省博物馆")]:
        undated, = lookup({"name": name}, city=city)["results"]
        assert "admit_until" not in undated and "weekday_cutoffs" not in undated
    monday, = lookup({"name": "湖北省博物馆", "visit_date": "2027-01-18"}, city="武汉")["results"]
    assert "admit_until" not in monday
    winter, later = lookup({"name": "布达拉宫", "visit_date": "2027-03-15"},
                           {"name": "布达拉宫", "visit_date": "2027-03-16"}, city="拉萨")["results"]
    assert winter["requirement"] == "必须预约" and winter["source_url"].startswith("https://")
    assert later["status"] == "out_of_range" and "admit_until" not in later
    mixed, free = lookup({"name": "西藏牦牛博物馆"}, {"name": "西藏美术馆"}, city="拉萨")["results"]
    assert mixed["requirement"] == "部分需要" and free["requirement"] == "无需预约"


def test_closure_is_not_an_exemption_or_a_promise_to_reopen(reviewed_catalog):
    undated, = lookup({"name": "金沙遗址博物馆"}, city="成都")["results"]
    assert undated["requirement"] == "待核实" and undated["missing"] == ["visit_date"]
    closed, later = lookup({"name": "金沙遗址博物馆", "visit_date": "2027-04-30"},
                           {"name": "金沙遗址博物馆", "visit_date": "2027-05-01"}, city="成都")["results"]
    assert closed["requirement"] == "暂停开放" and "release" not in closed
    assert "2025 年 12 月 4 日" in closed["refund"] and "期限已过" in closed["refund"]
    assert later["status"] == "out_of_range" and later["requirement"] == "待核实"


@pytest.mark.parametrize("city,name,ticket", [
    ("北京", "故宫", "普通散客"), ("成都", "成都大熊猫繁育研究基地", "普通日票"),
    ("杭州", "浙江自然博物院杭州馆", "普通散客"), ("湖州", "浙江自然博物院安吉馆", "普通散客"),
    ("杭州", "雷峰塔", "普通散客"), ("杭州", "西溪国家湿地公园", "普通散客"),
    ("杭州", "浙江省博物馆之江馆区", "普通散客"), ("杭州", "浙博孤山馆区", "普通散客"),
    ("成都", "四川博物院", "普通散客"), ("成都", "成都自然博物馆", "普通散客"),
])
def test_verified_default_ticket_is_optional_and_exact(reviewed_catalog, city, name, ticket):
    default, explicit, *others = lookup(
        {"name": name}, *({"name": name, "ticket": t} for t in (ticket, "学生票", "团体票", ticket + "团体票")),
        city=city,
    )["results"]
    assert explicit["status"] == "matched" and explicit["id"] == default["id"]
    assert explicit["requirement"] == default["requirement"]
    assert all(row["status"] == "not_found" and "source_url" not in row for row in others)


def test_mogao_admission_follows_the_dated_notice(reviewed_catalog):
    rows = lookup(*({"name": "莫高窟", "visit_date": day} for day in (
        "2026-03-31", "2026-04-01", "2026-11-30", "2026-12-01", "2027-03-31", "2027-04-01",
    )), city="敦煌")["results"]
    assert [(row.get("admit_from"), row.get("admit_until")) for row in rows[1:-1]] == [
        ("08:00", "16:10"), ("08:00", "16:10"), ("09:00", "15:10"), ("09:00", "15:10"),
    ]
    assert all("admission_periods" not in row for row in rows)
    for row in (rows[0], rows[-1]):
        assert row["status"] == "out_of_range" and "admit_until" not in row


def test_only_the_verified_ticket_and_branch_can_match(reviewed_catalog):
    unspecified, school, adult, front, back = lookup(
        {"name": "武侯祠"}, {"name": "成都武侯祠博物馆", "ticket": "学生集体免费参观"},
        {"name": "武侯祠", "ticket": "成人票"}, {"name": "青城山前山景区"},
        {"name": "青城山景区", "branch": "后山"}, city="成都",
    )["results"]
    assert unspecified["missing"] == ["ticket"] and unspecified["options"] == {"ticket": ["学生集体免费参观", "普通散客"]}
    individual, cottage = lookup({"name": "武侯祠", "ticket": "普通散客"},
                                 {"name": "杜甫草堂", "ticket": "普通散客"}, city="成都")["results"]
    assert [individual["id"], cottage["id"]] == ["cd-wuhou-individual", "cd-dufu-individual"]
    assert all(row["source_url"] and row["admission"] for row in (individual, cottage))
    assert school["requirement"] == "必须预约" and adult["status"] == "not_found"
    assert individual["admit_until"] == "17:00" and "admit_until" not in school and "admit_until" not in adult
    assert front["id"] == "cd-qingcheng" and back["status"] == "not_found"
    free, = lookup({"name": "中国京杭大运河博物馆"})["results"]
    for item in (front, free):
        assert item["requirement"] == "待核实" and "release" not in item
        assert item["admission"] and item["source_url"]


@pytest.mark.parametrize("extra", [
    "release_days = 7", 'release_time = "08:00"', 'release_time = "24:00"\nrelease_days = 7',
    'admit_from = "13:00"\nadmit_until = "12:00"', 'admit_from = "7:00"',
    'admit_from = "09:00"\nweekday_cutoffs = { 6 = "08:00" }', 'weekday_cutoffs = { 7 = "25:30" }',
    'weekday_cutoffs = { 8 = "16:00" }',
    'seasonal_cutoff = {start_month=10, end_month=6, admit_until="16:30"}',
    'admit_from = "10:00"\nseasonal_cutoff = {start_month=6, end_month=10, admit_until="09:00"}',
    'admission_periods = [{start=2027-01-02, end=2027-01-01, admit_from="08:00", admit_until="15:00"}]',
    'admission_periods = [{start=2027-01-01, end=2027-01-02, admit_from="15:00", admit_until="15:00"}]',
    'admission_periods = [{start=2027-01-01, end=2027-01-02, admit_from="08:00", admit_until="15:00"},'
    '{start=2027-01-02, end=2027-01-03, admit_from="09:00", admit_until="16:00"}]',
])
def test_malformed_times_cannot_supply_booking_or_admission_advice(catalog, extra):
    catalog(entry(rule=RULE + extra), entry("b", name="模拟乙园"))
    data = lookup(VENUE, {"name": "模拟乙园"})
    assert data["skipped"] == 1
    assert [row["status"] for row in data["results"]] == ["not_found", "matched"]
