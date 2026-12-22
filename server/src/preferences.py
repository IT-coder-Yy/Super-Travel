"""Explicitly saved, local travel defaults; never rewrites conversation data."""
import hashlib
import json
import threading
from typing import Annotated, Literal, get_args
from uuid import uuid4

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator, model_validator

from supertravel_server.trips import TransportMode


MAX_PREFERENCE_BYTES = 16 * 1024
BudgetTier = Literal["经济", "标准", "舒适", "高端"]
CompanionMode = Literal["solo", "couple", "family", "friends", "seniors", "business"]
Interest = Literal["自然风光", "历史文化", "美食", "亲子", "拍照", "购物", "博物馆"]
TravelStyle = Literal["深度游", "打卡游", "慢旅行", "小众路线", "网红路线"]
AvoidItem = Literal["早起", "排队", "爬山", "夜生活", "长距离步行"]
AccessibilityNeed = Literal["无障碍通道", "轮椅友好", "少走楼梯", "视听辅助", "婴儿车友好"]
MULTI_OPTIONS = {
    "interests": get_args(Interest), "travelStyles": get_args(TravelStyle), "avoidItems": get_args(AvoidItem),
    "accessibilityNeeds": get_args(AccessibilityNeed),
}
INITIAL_PROFILE_FIELDS = ("budgetAmountFen", "pace", "dietaryNotes", "companionMode")
BASE_FIELDS = (*INITIAL_PROFILE_FIELDS, "budgetTier", "interests", "travelStyles", "avoidItems")
PREFERENCE_FIELDS = (*BASE_FIELDS, "homeCity", "preferredTransport", "lodgingPreference", "accessibilityNeeds")
CORRUPT_MESSAGE = "旅行画像损坏，原件已保留，本次不使用默认偏好。可在设置中确认修复，修复前会备份原件。"
UNKNOWN_MESSAGE = "无法识别旅行画像的格式或版本，原件已保留，本次不使用默认偏好。请检查文件或更新应用。"
READ_MESSAGE = "无法安全读取旅行画像，原件已保留，本次不使用默认偏好。请检查数据目录，并手动处理过大文件或符号链接。"


class TravelPreferences(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, serialize_by_alias=True)
    schema_version: int = Field(default=1, alias="schema", ge=1, le=1)
    enabled: bool = False
    budgetAmountFen: int | None = Field(default=None, ge=0, le=100000000)
    budgetTier: BudgetTier | None = None
    pace: Literal["relaxed", "balanced", "packed"] | None = None
    dietaryNotes: str = Field(default="", max_length=1000)
    companionMode: CompanionMode | None = None
    interests: list[Interest] = Field(default_factory=list)
    travelStyles: list[TravelStyle] = Field(default_factory=list)
    avoidItems: list[AvoidItem] = Field(default_factory=list)
    homeCity: Annotated[str, StringConstraints(strip_whitespace=True, max_length=40)] = ""
    preferredTransport: TransportMode | None = None
    lodgingPreference: Literal["地铁附近", "景区附近", "亲子酒店", "民宿", "高星酒店"] | None = None
    accessibilityNeeds: list[AccessibilityNeed] = Field(default_factory=list)

    @field_validator(*MULTI_OPTIONS)
    @classmethod
    def order_selections(cls, values, info):
        return [option for option in MULTI_OPTIONS[info.field_name] if option in values]

    @model_validator(mode="after")
    def check_budget(self):
        if self.budgetAmountFen is not None and self.budgetTier is not None:
            raise ValueError("预算金额与消费档次不能同时设置。")
        return self


class ProfileData(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    preferences: TravelPreferences

    @field_validator("preferences")
    @classmethod
    def require_complete_form(cls, value: TravelPreferences):
        if value.model_fields_set != TravelPreferences.model_fields.keys():
            raise ValueError("旅行画像字段不完整。")
        return value


class ProfileDocument(ProfileData):
    revision: str = Field(pattern=r"^[0-9a-f]{32}$")


class ProfileUpdate(ProfileData):
    expected_revision: str = Field(min_length=1, max_length=128)
    repair: bool = False


def _unavailable(message: str):
    return {"preferences": TravelPreferences().model_dump(), "revision": None, "error": message}


def _damaged(raw: bytes):
    # A repair confirmation is valid only for the exact bytes the user saw.
    return {**_unavailable(CORRUPT_MESSAGE), "revision": "repair:" + hashlib.sha256(raw).hexdigest(), "repairable": True}


def _decode_profile(raw: bytes | None):
    if raw is None:
        return {"preferences": TravelPreferences().model_dump(), "revision": "missing"}
    try:
        document = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return _damaged(raw)
    except (ValueError, RecursionError):
        return _unavailable(UNKNOWN_MESSAGE)

    # A future profile may contain fields this build cannot preserve.
    if not isinstance(document, dict) or document.keys() != {"revision", "preferences"}:
        return _unavailable(UNKNOWN_MESSAGE)
    values = document["preferences"]
    if (not isinstance(values, dict) or type(values.get("schema")) is not int or values["schema"] != 1
            or values.keys() - {"schema", "enabled", *PREFERENCE_FIELDS}):
        return _unavailable(UNKNOWN_MESSAGE)
    # Expand only complete earlier travel-profile.json documents, never a partial update.
    if values.keys() in ({"schema", "enabled", *INITIAL_PROFILE_FIELDS}, {"schema", "enabled", *BASE_FIELDS}):
        document["preferences"] = {**TravelPreferences().model_dump(), **values}
    try:
        return ProfileDocument.model_validate(document).model_dump()
    except ValidationError:
        return _damaged(raw)


class PreferencesStore:
    # The desktop process already owns the data directory lock. Share this lock
    # across store instances so a check and its replacement cannot interleave.
    _lock = threading.Lock()

    def __init__(self, store, error_type):
        self.store, self.error_type = store, error_type
        self.path = store.root / "travel-profile.json" if store is not None else None

    def _read_raw(self):
        if self.path is None:
            return None
        if self.path.is_symlink():
            raise OSError("unsafe preference path")
        try:
            with self.path.open("rb") as file:
                raw = file.read(MAX_PREFERENCE_BYTES + 1)
        except FileNotFoundError:
            return None
        if len(raw) > MAX_PREFERENCE_BYTES:
            raise OSError("preference file too large")
        return raw

    def read(self):
        with self._lock:
            try:
                return _decode_profile(self._read_raw())
            except OSError:
                return _unavailable(READ_MESSAGE)

    def snapshot(self, *, expected_revision: str | None = None, include_accessibility: bool = False):
        if include_accessibility and expected_revision is None:
            raise self.error_type(422, "invalid_request", "请先核对本条偏好，再附带无障碍需求。")
        result = self.read()
        if expected_revision is not None and result["revision"] != expected_revision:
            raise self.error_type(409, "preferences_conflict", "旅行画像已更改，请重新核对本条偏好后再发送。")
        preferences = result["preferences"]
        if include_accessibility and (not preferences["enabled"] or not preferences["accessibilityNeeds"]):
            raise self.error_type(409, "preferences_conflict", "当前无法附带无障碍需求，请重新核对本条偏好后再发送。")
        if result.get("error"):
            return None, result["error"]
        if not preferences["enabled"]:
            return None, None
        snapshot = {key: preferences[key] for key in BASE_FIELDS}
        if preferences["preferredTransport"] is not None:
            snapshot["preferredTransport"] = preferences["preferredTransport"]
        if include_accessibility:
            snapshot["accessibilityNeeds"] = preferences["accessibilityNeeds"]
        if snapshot["budgetAmountFen"] is None and not any(
            value.strip() if isinstance(value, str) else value for value in snapshot.values()
        ):
            return None, None
        return snapshot, None

    def save(self, preferences: TravelPreferences, *, expected_revision: str, repair: bool = False):
        if self.store is None:
            raise RuntimeError("当前运行没有本地数据目录，无法保存常用旅行偏好。")
        with self._lock:
            try:
                raw = self._read_raw()
                current = _decode_profile(raw)
                if current["revision"] is None:
                    raise self.error_type(503, "preferences_save_failed", current["error"])
                if current["revision"] != expected_revision:
                    raise self.error_type(409, "preferences_conflict", "旅行画像已更改，请重新读取后确认。")
                if current.get("repairable") and not repair:
                    raise self.error_type(409, "preferences_repair_required", "请先确认修复损坏的旅行画像。")
                values = preferences.model_dump()
                if raw is not None and not current.get("repairable") and current["preferences"] == values:
                    return current

                document = ProfileDocument(revision=uuid4().hex, preferences=values)
                encoded = document.model_dump_json().encode("utf-8")
                if len(encoded) > MAX_PREFERENCE_BYTES:
                    raise self.error_type(413, "preferences_too_large", "旅行画像超过 16 KiB，请缩短内容后重试。")
                if raw is not None:
                    suffix = f".corrupt-{uuid4().hex}" if current.get("repairable") else ".previous"
                    backup = self.path.with_name(self.path.name + suffix)
                    if backup.is_symlink():
                        raise OSError("unsafe preference backup")
                    self.store._atomic_replace(backup, raw)
                self.store._atomic_replace(self.path, encoded)
            except OSError:
                raise self.error_type(503, "preferences_save_failed", "旅行画像未保存，原件已保留。请检查目录权限，并手动处理过大文件或符号链接。") from None
        return document.model_dump()


def preference_router(preferences):
    router = APIRouter(prefix="/api/travel-preferences")

    @router.get("")
    def read_preferences():
        return preferences.read()

    @router.put("")
    def save_preferences(payload: dict):
        if "expected_revision" not in payload:
            raise preferences.error_type(422, "invalid_request", "缺少旅行画像修订标记，请重新打开设置后再保存。")
        try:
            update = ProfileUpdate.model_validate(payload)
        except ValidationError:
            raise preferences.error_type(422, "invalid_request", "旅行画像字段不完整或格式不正确，请检查后重试。") from None
        return preferences.save(update.preferences, expected_revision=update.expected_revision, repair=update.repair)

    return router
