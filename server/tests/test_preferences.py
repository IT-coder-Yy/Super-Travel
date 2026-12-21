"""Travel profile isolation, revision checks, bounded reads and explicit repairs."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from threading import Barrier

from fastapi.testclient import TestClient
import pytest

from supertravel_server import preferences as profile
from supertravel_server.app import create_app
from supertravel_server.conversations import ConversationInput, ConversationStore, StoreError
from supertravel_server.preferences import MAX_PREFERENCE_BYTES, PreferencesStore, TravelPreferences
from .test_trip_api import trip_result


TOKEN = "preferences-fixture"
AUTH = {"Authorization": "Bearer " + TOKEN}
EXTRA_DEFAULTS = {"budgetTier": None, "interests": [], "travelStyles": [], "avoidItems": []}
BASE_DEFAULTS = {"budgetAmountFen": None, "pace": None, "dietaryNotes": "", "companionMode": None, **EXTRA_DEFAULTS}
DEFAULT = {"schema": 1, "enabled": False, **BASE_DEFAULTS, "homeCity": "", "preferredTransport": None,
           "lodgingPreference": None, "accessibilityNeeds": []}
INITIAL_PROFILE = {"schema": 1, "enabled": True, "budgetAmountFen": 300000, "pace": "relaxed",
                   "dietaryNotes": "清淡，避免花生\n优先当地家常菜", "companionMode": "family"}
SELECTED = {**DEFAULT, **INITIAL_PROFILE}
URL = "/api/travel-preferences"
MISSING = {"preferences": DEFAULT, "revision": "missing"}


@pytest.fixture(autouse=True)
def isolated_environment(monkeypatch):
    for name in ("STA_MODEL_API_KEY", "STA_MODEL_BASE_URL", "STA_MODEL_NAME", "STA_MCP_URL", "STA_SHARED_TOOLS_URL",
                 "BAIDU_MAP_API_KEY", "AMAP_MAPS_API_KEY", "TAVILY_API_KEY", "SERPER_API_KEY"):
        monkeypatch.delenv(name, raising=False)


@pytest.fixture
def preferences(tmp_path):
    return PreferencesStore(ConversationStore(tmp_path), StoreError)


def file_state(root):
    return {path.relative_to(root): (path.read_bytes(), path.stat().st_mtime_ns)
            for path in root.rglob("*") if path.is_file()}


def save_current(store, values):
    return store.save(TravelPreferences(**values), expected_revision=store.read()["revision"])


def request_body(values, revision="missing", **extra):
    return {"preferences": values, "expected_revision": revision, **extra}


def test_missing_file_returns_empty_defaults_without_writing_and_supports_no_store(preferences):
    before = file_state(preferences.store.root)
    assert preferences.read() == MISSING
    assert preferences.snapshot() == (None, None)
    assert file_state(preferences.store.root) == before
    assert preferences.path == preferences.store.root / "travel-profile.json"
    assert not preferences.path.exists()
    detached = PreferencesStore(None, None)
    assert detached.read() == MISSING
    assert detached.snapshot() == (None, None)
    with pytest.raises(RuntimeError, match="没有本地数据目录"):
        detached.save(TravelPreferences(), expected_revision="missing")


def test_explicit_save_preserves_chinese_and_restart_backup_and_data_directory_isolation(preferences, tmp_path):
    first = save_current(preferences, SELECTED)
    assert first["preferences"] == SELECTED
    assert isinstance(first["revision"], str) and first["revision"] not in ("", "missing")
    raw = preferences.path.read_bytes()
    assert json.loads(raw) == first
    assert "清淡" in raw.decode("utf-8")
    restarted = PreferencesStore(ConversationStore(tmp_path), StoreError)
    assert restarted.read() == first
    second = save_current(restarted, {**SELECTED, "pace": "packed"})
    assert second["preferences"]["pace"] == "packed" and second["revision"] != first["revision"]
    assert preferences.path.with_suffix(".json.previous").read_bytes() == raw
    isolated = PreferencesStore(ConversationStore(tmp_path / "another-data-directory"), StoreError)
    assert isolated.snapshot() == (None, None)
    assert isolated.read() == MISSING
    assert not isolated.path.exists()


@pytest.fixture
def blocked_legacy_files(tmp_path, monkeypatch):
    legacy = tmp_path / "travel-preferences.json"
    for suffix in ("", ".previous", ".corrupt-test"):
        values = {**INITIAL_PROFILE, "dietaryNotes": "LEGACY-ONLY" + suffix}
        legacy.with_name(legacy.name + suffix).write_text(json.dumps(values), encoding="utf-8")
    before = file_state(tmp_path)
    original = Path.open

    def guard(path, *args, **kwargs):
        assert not path.name.startswith(legacy.name), f"Unexpected legacy access: {path.name}"
        return original(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "open", guard)
        yield
    after = file_state(tmp_path)
    assert {path: after[path] for path in before} == before
    assert not any(b"LEGACY-ONLY" in data for path, (data, _) in after.items() if path not in before)


def test_legacy_files_are_never_opened_even_after_restart_clear_or_damage(tmp_path, blocked_legacy_files):
    current = tmp_path / "travel-profile.json"
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        assert client.get(URL).json() == MISSING
        assert not current.exists()
        created = client.put(URL, json=request_body(SELECTED)).json()
        assert created["preferences"] == SELECTED
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        assert client.get(URL).json() == created
        cleared = client.put(URL, json=request_body(DEFAULT, created["revision"])).json()
        assert cleared["preferences"] == DEFAULT and cleared["revision"] != "missing"
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        assert client.get(URL).json() == cleared
        current.write_bytes(b"{broken")
        damaged = client.get(URL).json()
        assert damaged["preferences"] == DEFAULT and damaged["error"]
        assert current.read_bytes() == b"{broken"


@pytest.mark.parametrize("prior", [INITIAL_PROFILE, {**INITIAL_PROFILE, **EXTRA_DEFAULTS, "interests": ["美食"]}])
def test_earlier_profiles_expand_only_in_memory_until_edited(tmp_path, blocked_legacy_files, preferences, prior):
    revision = "a" * 32
    expected = {**DEFAULT, **prior}
    raw = json.dumps({"revision": revision, "preferences": prior}, ensure_ascii=False).encode()
    preferences.path.write_bytes(raw)
    timestamp = preferences.path.stat().st_mtime_ns
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        assert client.get(URL).json() == {"revision": revision, "preferences": expected}
        assert preferences.snapshot(expected_revision=revision)[0] == {key: expected[key] for key in BASE_DEFAULTS}
        assert client.put(URL, json=request_body(prior, revision)).status_code == 422
        assert preferences.path.read_bytes() == raw and preferences.path.stat().st_mtime_ns == timestamp
        assert not preferences.path.with_suffix(".json.previous").exists()
        updated = {**expected, "preferredTransport": "transit"}
        saved = client.put(URL, json=request_body(updated, revision)).json()
        assert saved["preferences"] == updated and saved["revision"] != revision
    assert preferences.path.with_suffix(".json.previous").read_bytes() == raw
    assert preferences.read() == saved


def test_multi_selects_deduplicate_in_catalog_order_and_roundtrip_at_max_length(tmp_path):
    options = {
        "interests": ["自然风光", "历史文化", "美食", "亲子", "拍照", "购物", "博物馆"],
        "travelStyles": ["深度游", "打卡游", "慢旅行", "小众路线", "网红路线"],
        "avoidItems": ["早起", "排队", "爬山", "夜生活", "长距离步行"],
        "accessibilityNeeds": ["无障碍通道", "轮椅友好", "少走楼梯", "视听辅助", "婴儿车友好"],
    }
    selected = {**SELECTED, "budgetAmountFen": None, "budgetTier": "舒适", "companionMode": "seniors",
                "dietaryNotes": "🍎" * 1000, "homeCity": "城" * 40, "preferredTransport": "transit",
                "lodgingPreference": "地铁附近", **options}
    unordered = {**selected, "homeCity": "  " + selected["homeCity"] + "　",
                 **{key: values[::-1] * 2 for key, values in options.items()}}
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        saved = client.put(URL, json=request_body(unordered)).json()
        assert saved["preferences"] == selected
        assert json.loads((tmp_path / "travel-profile.json").read_bytes()) == saved
        before = file_state(tmp_path)
        assert client.put(URL, json=request_body(selected, saved["revision"])).json() == saved
        assert file_state(tmp_path) == before
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        assert client.get(URL).json() == saved


@pytest.mark.parametrize("fields, active", [
    ({}, False), ({"enabled": True}, False), ({"enabled": True, "dietaryNotes": " \n\t"}, False),
    ({"enabled": False, "budgetAmountFen": 300000}, False),
    ({"enabled": True, "budgetAmountFen": 0}, True),
    ({"enabled": True, "pace": "balanced"}, True),
    ({"enabled": True, "companionMode": "solo"}, True),
    ({"enabled": True, "companionMode": "seniors"}, True),
    ({"enabled": True, "companionMode": "business"}, True),
    ({"enabled": True, "dietaryNotes": "少辣"}, True),
    *(({"enabled": True, "budgetTier": tier}, True) for tier in ("经济", "标准", "舒适", "高端")),
    ({"enabled": True, "interests": ["亲子"]}, True),
    ({"enabled": True, "travelStyles": ["慢旅行"]}, True),
    ({"enabled": True, "avoidItems": ["排队"]}, True),
    ({"enabled": False, "interests": ["亲子"]}, False),
    ({"enabled": True, "homeCity": "苏州", "lodgingPreference": "民宿"}, False),
    ({"enabled": True, "accessibilityNeeds": ["视听辅助"]}, False),
    ({"enabled": False, "preferredTransport": "walking"}, False),
])
def test_only_enabled_nonempty_preferences_enter_snapshot(preferences, fields, active):
    selected = TravelPreferences(**fields)
    preferences.save(selected, expected_revision="missing")
    snapshot, error = preferences.snapshot()
    assert error is None
    expected = selected.model_dump(include=set(BASE_DEFAULTS)) if active else None
    assert snapshot == expected


@pytest.mark.parametrize("mode, lodging", [
    (None, "地铁附近"), ("walking", "景区附近"), ("driving", "亲子酒店"), ("transit", "民宿"), (None, "高星酒店"),
])
def test_snapshot_keeps_local_hints_private_and_shares_needs_only_when_authorized(preferences, mode, lodging):
    needs = ["无障碍通道", "轮椅友好"]
    saved = save_current(preferences, {"enabled": True, "homeCity": "  苏州 ", "lodgingPreference": lodging,
                                       "preferredTransport": mode, "accessibilityNeeds": needs})
    assert saved["preferences"]["homeCity"] == "苏州"
    assert preferences.read() == saved
    regular = {**BASE_DEFAULTS, "preferredTransport": mode} if mode else None
    assert preferences.snapshot() == (regular, None)
    shared = {**(regular or BASE_DEFAULTS), "accessibilityNeeds": needs}
    assert preferences.snapshot(expected_revision=saved["revision"], include_accessibility=True) == (shared, None)
    assert preferences.snapshot(expected_revision=saved["revision"]) == (regular, None)


def test_unsaved_changes_do_not_apply_and_snapshot_is_independent(preferences):
    save_current(preferences, SELECTED)
    old, error = preferences.snapshot()
    assert error is None
    form = preferences.read()["preferences"]
    form.update(dietaryNotes="未保存的饮食要求", budgetAmountFen=1)
    assert preferences.snapshot()[0] == old
    save_current(preferences, {**SELECTED, "pace": "packed", "budgetAmountFen": 500000})
    latest, error = preferences.snapshot()
    assert latest["pace"] == "packed" and latest["budgetAmountFen"] == 500000
    assert old["pace"] == "relaxed" and old["budgetAmountFen"] == 300000
    old["dietaryNotes"] = "不应写入磁盘"
    assert preferences.read()["preferences"]["dietaryNotes"] == SELECTED["dietaryNotes"]
    save_current(preferences, {**SELECTED, "enabled": False})
    assert preferences.snapshot() == (None, None)
    assert preferences.read()["preferences"]["dietaryNotes"] == SELECTED["dietaryNotes"]
    save_current(preferences, SELECTED)
    assert preferences.snapshot()[0]["dietaryNotes"] == SELECTED["dietaryNotes"]
    cleared = save_current(preferences, DEFAULT)
    assert preferences.read() == cleared and cleared["preferences"] == DEFAULT
    assert preferences.snapshot() == (None, None)


@pytest.mark.parametrize("raw", [
    b"broken-json SECRET", b"", b'{"revision":',
    json.dumps({"revision": "a" * 32, "preferences": {**SELECTED, "budgetAmountFen": True}}).encode(),
    json.dumps({"revision": "a" * 32, "preferences": {**INITIAL_PROFILE, "interests": []}}).encode(),
    json.dumps({"revision": "a" * 32, "preferences": {**INITIAL_PROFILE, **EXTRA_DEFAULTS, "homeCity": ""}}).encode(),
])
def test_corrupt_reads_preserve_original_and_explicit_repairs_keep_unique_backup(preferences, raw):
    preferences.path.write_bytes(raw)
    before = file_state(preferences.store.root)
    result = preferences.read()
    assert result["preferences"] == DEFAULT and result["error"]
    assert result["repairable"] and result["revision"] not in (None, "", "missing")
    assert "SECRET" not in str(result)
    assert preferences.snapshot() == (None, result["error"])
    with pytest.raises(StoreError) as rejected:
        preferences.save(TravelPreferences(**SELECTED), expected_revision=result["revision"])
    assert rejected.value.status == 409 and rejected.value.detail["code"] == "preferences_repair_required"
    assert file_state(preferences.store.root) == before
    preferences.save(TravelPreferences(**SELECTED), expected_revision=result["revision"], repair=True)
    archives = list(preferences.store.root.glob("travel-profile.json.corrupt-*"))
    assert len(archives) == 1 and archives[0].read_bytes() == raw
    save_current(preferences, DEFAULT)
    restored = save_current(preferences, SELECTED)
    assert archives[0].read_bytes() == raw
    assert preferences.read() == restored and restored["preferences"] == SELECTED
    preferences.path.write_bytes(b"another-corrupt-original")
    preferences.save(TravelPreferences(), expected_revision=preferences.read()["revision"], repair=True)
    archives = list(preferences.store.root.glob("travel-profile.json.corrupt-*"))
    assert len(archives) == 2
    assert {path.read_bytes() for path in archives} == {raw, b"another-corrupt-original"}


@pytest.mark.parametrize("unknown", [
    None, [], {"schema": 2}, {"enabled": True, "budgetAmountFen": True}, {"unknown": "SECRET"}, SELECTED,
    {"revision": "a" * 32, "preferences": {**SELECTED, "schema": 2}},
    {"revision": "a" * 32, "preferences": {**SELECTED, "future": "SECRET"}},
    {"revision": "a" * 32, "preferences": SELECTED, "future": True},
])
def test_unknown_or_legacy_format_is_read_only_even_with_repair(preferences, unknown):
    preferences.path.write_text(json.dumps(unknown), encoding="utf-8")
    before = file_state(preferences.store.root)
    result = preferences.read()
    assert result["preferences"] == DEFAULT and result["error"] and result["revision"] is None
    assert not result.get("repairable") and "SECRET" not in str(result)
    assert preferences.snapshot() == (None, result["error"])
    with pytest.raises(StoreError) as rejected:
        preferences.save(TravelPreferences(), expected_revision="missing", repair=True)
    assert rejected.value.status == 503
    assert file_state(preferences.store.root) == before


def test_confirmation_is_bound_to_the_exact_damaged_bytes(tmp_path):
    path = tmp_path / "travel-profile.json"
    path.write_bytes(b"{broken-A")
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        original = client.get(URL).json()
        body = request_body(SELECTED, original["revision"], repair=True)
        path.write_bytes(b"{broken-B")
        before = file_state(tmp_path)
        stale = client.put(URL, json=body)
        assert stale.status_code == 409 and stale.json()["detail"]["code"] == "preferences_conflict"
        assert file_state(tmp_path) == before
        fresh = client.get(URL).json()
        assert fresh["revision"] != original["revision"]
        repaired = client.put(URL, json=request_body(SELECTED, fresh["revision"], repair=True))
        assert repaired.status_code == 200 and client.get(URL).json() == repaired.json()
        assert [item.read_bytes() for item in tmp_path.glob("travel-profile.json.corrupt-*")] == [b"{broken-B"]


def test_read_does_not_silently_restore_previous_preferences(preferences):
    save_current(preferences, SELECTED)
    save_current(preferences, DEFAULT)
    previous = preferences.path.with_suffix(".json.previous").read_bytes()
    preferences.path.write_bytes(b"broken")
    assert preferences.read()["preferences"] == DEFAULT
    assert preferences.snapshot()[0] is None
    assert preferences.path.read_bytes() == b"broken"
    assert preferences.path.with_suffix(".json.previous").read_bytes() == previous


@pytest.mark.parametrize("failure_target", ["backup", "current"])
def test_write_failures_keep_old_settings_and_snapshot(preferences, monkeypatch, failure_target):
    saved = save_current(preferences, SELECTED)
    before = preferences.path.read_bytes()
    atomic_replace = preferences.store._atomic_replace
    def fail(path, content):
        if (path == preferences.path) == (failure_target == "current"):
            raise OSError("SECRET disk details")
        atomic_replace(path, content)
    monkeypatch.setattr(preferences.store, "_atomic_replace", fail)
    with pytest.raises(StoreError) as rejected:
        preferences.save(TravelPreferences(), expected_revision=saved["revision"])
    assert rejected.value.status == 503 and rejected.value.detail["code"] == "preferences_save_failed"
    assert "SECRET" not in str(rejected.value.detail)
    assert preferences.path.read_bytes() == before
    assert preferences.read() == saved and saved["preferences"] == SELECTED
    assert preferences.snapshot()[0]["dietaryNotes"] == SELECTED["dietaryNotes"]
    if failure_target == "current":
        assert preferences.path.with_suffix(".json.previous").read_bytes() == before


def test_corrupt_backup_failure_never_overwrites_damaged_original(preferences, monkeypatch):
    preferences.path.write_bytes(b"damaged-original")
    def fail(path, content):
        raise OSError("archive write denied")
    monkeypatch.setattr(preferences.store, "_atomic_replace", fail)
    with pytest.raises(StoreError) as rejected:
        preferences.save(TravelPreferences(), expected_revision=preferences.read()["revision"], repair=True)
    assert rejected.value.status == 503
    assert preferences.path.read_bytes() == b"damaged-original"


def test_oversized_file_is_bounded_and_cannot_be_overwritten(preferences):
    raw = b"x" * (MAX_PREFERENCE_BYTES + 1)
    preferences.path.write_bytes(raw)
    before = file_state(preferences.store.root)
    assert preferences.read()["preferences"] == DEFAULT and preferences.read()["revision"] is None
    assert "过大文件" in preferences.read()["error"]
    with pytest.raises(StoreError, match="手动处理过大文件"):
        preferences.save(TravelPreferences(), expected_revision="missing", repair=True)
    assert file_state(preferences.store.root) == before


def test_save_limit_is_measured_in_utf8_bytes_before_any_replacement(preferences, monkeypatch):
    # A valid profile fits 16 KiB. Exercise the write boundary with a smaller limit.
    ascii_notes = {**SELECTED, "dietaryNotes": "a" * 1000}
    save_current(preferences, ascii_notes)
    limit = preferences.path.stat().st_size
    monkeypatch.setattr(profile, "MAX_PREFERENCE_BYTES", limit)
    same_size = save_current(preferences, {**ascii_notes, "dietaryNotes": "b" * 1000})
    assert preferences.path.stat().st_size == limit and preferences.read() == same_size
    before = file_state(preferences.store.root)
    with pytest.raises(StoreError) as rejected:
        save_current(preferences, {**ascii_notes, "dietaryNotes": "b" * 999 + "食"})
    assert rejected.value.status == 413
    assert file_state(preferences.store.root) == before


@pytest.mark.parametrize("is_backup", [False, True])
def test_symlink_guards_reject_read_or_save_without_following_target(preferences, monkeypatch, is_backup):
    saved = save_current(preferences, SELECTED)
    before = file_state(preferences.store.root)
    original = Path.is_symlink
    protected = preferences.path.with_suffix(".json.previous") if is_backup else preferences.path
    monkeypatch.setattr(Path, "is_symlink", lambda path: path == protected or original(path))
    if not is_backup:
        assert preferences.read()["preferences"] == DEFAULT
        assert preferences.read()["revision"] is None
        assert "符号链接" in preferences.read()["error"]
        assert preferences.snapshot()[0] is None
    with pytest.raises(StoreError, match="符号链接"):
        preferences.save(TravelPreferences(), expected_revision=saved["revision"])
    assert file_state(preferences.store.root) == before


def test_unreadable_file_does_not_hide_error_or_overwrite_existing_preferences(preferences, monkeypatch):
    saved = save_current(preferences, SELECTED)
    before = preferences.path.read_bytes()
    def fail():
        raise PermissionError("SECRET OS detail")
    monkeypatch.setattr(preferences, "_read_raw", fail)
    result = preferences.read()
    assert result["preferences"] == DEFAULT and result["error"] and result["revision"] is None
    assert "SECRET" not in result["error"]
    with pytest.raises(StoreError):
        preferences.save(TravelPreferences(), expected_revision=saved["revision"])
    assert preferences.path.read_bytes() == before


@pytest.mark.parametrize("field, value", [
    ("budgetAmountFen", True), ("budgetAmountFen", -1), ("budgetAmountFen", 100000001),
    ("budgetAmountFen", 0.1), ("budgetAmountFen", "300000"),
    ("enabled", 1), ("enabled", "true"), ("schema", True), ("schema", "1"), ("schema", 2),
    ("pace", "slow"), ("companionMode", "亲子"), ("dietaryNotes", None),
    ("budgetTier", "豪华"), ("budgetTier", 2), ("companionMode", "senior"),
    ("interests", "购物"), ("interests", [" 美食"]), ("interests", ["博物馆", "慢旅行"]),
    ("travelStyles", None), ("travelStyles", [""]), ("travelStyles", [1]),
    ("avoidItems", {"早起": True}), ("avoidItems", ["早起", False]), ("avoidItems", ["排 队"]),
    ("homeCity", "城" * 41), ("homeCity", None), ("homeCity", 123),
    ("preferredTransport", "cycling"), ("preferredTransport", "打车"), ("preferredTransport", True),
    ("lodgingPreference", "快捷酒店"), ("lodgingPreference", ["民宿"]),
    ("accessibilityNeeds", "轮椅友好"), ("accessibilityNeeds", ["轮椅友好", "少走路"]),
    ("accessibilityNeeds", [False]), ("accessibilityNeeds", None),
    ("dietaryNotes", "食" * 1001), ("apiKey", "SECRET"),
])
def test_api_strictly_rejects_invalid_fields_without_writing(tmp_path, field, value):
    app = create_app(tmp_path, TOKEN)
    with TestClient(app, headers=AUTH) as client:
        before = file_state(tmp_path)
        response = client.put(URL, json=request_body({**DEFAULT, field: value}))
        assert response.status_code == 422, response.text
        assert response.json()["detail"]["code"] == "invalid_request"
        assert "SECRET" not in response.text
        assert file_state(tmp_path) == before


@pytest.mark.parametrize("amount", [0, 300000])
def test_api_rejects_budget_amount_and_tier_together_without_changing_saved_values(tmp_path, amount):
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        saved = client.put(URL, json=request_body(SELECTED)).json()
        before = file_state(tmp_path)
        mixed = {**SELECTED, "budgetAmountFen": amount, "budgetTier": "经济"}
        assert client.put(URL, json=request_body(mixed, saved["revision"])).status_code == 422
        assert client.get(URL).json() == saved and file_state(tmp_path) == before


@pytest.mark.parametrize("body", [SELECTED, {"preferences": SELECTED}])
def test_api_rejects_old_forms_without_revision_and_explains_reopening(tmp_path, body):
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        saved = client.put(URL, json=request_body(SELECTED)).json()
        before = file_state(tmp_path)
        response = client.put(URL, json=body)
        assert response.status_code == 422 and "重新打开设置" in response.json()["detail"]["message"]
        assert client.get(URL).json() == saved and file_state(tmp_path) == before


@pytest.mark.parametrize("body", [
    request_body(SELECTED, None), request_body(SELECTED, ""), request_body(SELECTED, 1),
    request_body(SELECTED, repair=1), request_body(SELECTED, unexpected=True),
    *(request_body({key: value for key, value in SELECTED.items() if key != missing}) for missing in SELECTED),
])
def test_api_requires_a_complete_profile_and_strict_write_options(tmp_path, body):
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        assert client.put(URL, json=body).status_code == 422
        assert client.get(URL).json() == MISSING


def test_api_roundtrip_restart_auth_and_zero_upper_boundary(tmp_path):
    app = create_app(tmp_path, TOKEN)
    with TestClient(app) as client:
        assert client.get(URL).status_code == 401
        assert client.put(URL, json=request_body(SELECTED)).status_code == 401
        current = client.get(URL, headers=AUTH).json()
        assert current == MISSING
        for budget, char in ((None, "食"), (0, "食"), (1, "🍎"), (100000000, "🍎")):
            selected = {**SELECTED, "budgetAmountFen": budget, "dietaryNotes": char * 1000}
            response = client.put(URL, headers=AUTH, json=request_body(selected, current["revision"]))
            assert response.status_code == 200 and response.json()["preferences"] == selected
            assert response.json()["revision"] != current["revision"]
            current = response.json()
            assert client.get(URL, headers=AUTH).json() == current
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        assert client.get(URL).json() == current
        cleared = client.put(URL, json=request_body(DEFAULT, current["revision"])).json()
        assert cleared["preferences"] == DEFAULT and client.get(URL).json() == cleared


@pytest.mark.parametrize("operation", ["create", "edit", "clear"])
def test_two_simultaneous_writes_from_one_revision_have_one_winner(tmp_path, operation):
    with (TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as first,
          TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as second):
        before = MISSING if operation == "create" else first.put(URL, json=request_body(SELECTED)).json()
        assert first.get(URL).json() == second.get(URL).json() == before
        left = {**SELECTED, "pace": "packed"}
        right = DEFAULT if operation == "clear" else {**SELECTED, "budgetAmountFen": 1}
        ready = Barrier(2, timeout=10)

        def submit(client, values):
            ready.wait()
            return client.put(URL, json=request_body(values, before["revision"]))

        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(submit, (first, second), (left, right)))
        assert sorted(response.status_code for response in responses) == [200, 409]
        for requested, response in zip((left, right), responses):
            if response.status_code == 409:
                assert response.json()["detail"]["code"] == "preferences_conflict"
                assert "preferences" not in response.json()
            else:
                assert response.json()["preferences"] == requested
                assert response.json()["revision"] != before["revision"]
                assert first.get(URL).json() == second.get(URL).json() == response.json()
        backup = tmp_path / "travel-profile.json.previous"
        if operation == "create":
            assert not backup.exists()
        else:
            assert json.loads(backup.read_bytes()) == before


def test_lost_response_and_duplicate_save_do_not_rotate_backups(tmp_path):
    with TestClient(create_app(tmp_path, TOKEN), headers=AUTH) as client:
        first = client.put(URL, json=request_body(SELECTED)).json()
        changed = {**SELECTED, "pace": "packed"}
        body = request_body(changed, first["revision"])
        client.put(URL, json=body)  # Simulate losing the acknowledgement after the server commits.
        current = client.get(URL).json()
        assert current["preferences"] == changed and current["revision"] != first["revision"]
        before = file_state(tmp_path)
        retry = client.put(URL, json=body)
        assert retry.status_code == 409 and retry.json()["detail"]["code"] == "preferences_conflict"
        assert client.put(URL, json=request_body(changed, current["revision"])).json() == current
        assert file_state(tmp_path) == before

        restored = client.put(URL, json=request_body(SELECTED, current["revision"])).json()
        assert restored["preferences"] == first["preferences"] and restored["revision"] != first["revision"]
        assert client.put(URL, json=body).status_code == 409
        assert client.get(URL).json() == restored


def test_api_corrupt_error_and_save_failure_do_not_report_success(tmp_path, monkeypatch):
    path = tmp_path / "travel-profile.json"
    path.write_bytes(b"broken-original")
    app = create_app(tmp_path, TOKEN)
    with TestClient(app, headers=AUTH) as client:
        result = client.get(URL).json()
        assert result["preferences"] == DEFAULT and result["error"]
        def fail(path, content):
            raise OSError("SECRET disk details")
        monkeypatch.setattr(app.state.store, "_atomic_replace", fail)
        response = client.put(URL, json=request_body(SELECTED, result["revision"], repair=True))
        assert response.status_code == 503
        assert response.json()["detail"]["code"] == "preferences_save_failed"
        assert "SECRET" not in response.text and "preferences" not in response.json()
        assert path.read_bytes() == b"broken-original"


def test_saving_preferences_does_not_modify_conversations_or_configurations(tmp_path, monkeypatch):
    app = create_app(tmp_path, TOKEN)
    document = app.state.store.create(ConversationInput(title="已有会话", data={"messages": [], "days": [], "draft": None}))
    draft = trip_result("待应用草稿")
    document = app.state.store.mutate(document.id, lambda data: data.update(
        **trip_result(), draft=draft["days"], draftTrip=draft["trip"], previousTrip=trip_result("上一版")))
    (tmp_path / "unrelated-settings.json").write_bytes(b'{"model":"unchanged"}')
    with TestClient(app, headers=AUTH) as client:
        before = file_state(tmp_path)
        saved = client.put(URL, json=request_body(SELECTED))
        assert saved.status_code == 200
        clear = request_body(DEFAULT, saved.json()["revision"])
        replace = app.state.store._atomic_replace

        def fail_replace(path, content):
            if path.name == "travel-profile.json":
                raise OSError("disk full")
            replace(path, content)

        with monkeypatch.context() as patch:
            patch.setattr(app.state.store, "_atomic_replace", fail_replace)
            assert client.put(URL, json=clear).status_code == 503
            assert client.get(URL).json() == saved.json()
        assert client.put(URL, json=clear).status_code == 200
        assert client.put(URL, json=clear).status_code == 409
        after = file_state(tmp_path)
        assert all(after[path] == state for path, state in before.items())
        assert app.state.store.get(document.id).model_dump() == document.model_dump()
