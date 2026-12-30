"""Versioned trip checklist. Activities keep their IDs when moved or parked."""
from copy import deepcopy

from pydantic import Field, TypeAdapter, model_validator

from supertravel_server.booking_guides import PlaceID
from supertravel_server.bookings import ActionId, ReminderRule, ShortText
from supertravel_server.candidates import active_candidates, has_draft
from supertravel_server.trips import StrictModel


class PreparationPlace(StrictModel):
    id: PlaceID
    name: ShortText


draft_preparation_places = TypeAdapter(dict[ShortText, PreparationPlace], config=StrictModel.model_config)


class Preparation(StrictModel):
    id: ActionId
    name: str = Field(min_length=1, max_length=2000)
    completed: bool
    day: int | None = Field(default=None, ge=1, le=7)
    activityId: ShortText | None = None
    replacedPlace: ShortText | None = None
    reminder: ReminderRule | None = None

    @model_validator(mode="after")
    def check_scope(self):
        if sum(value is not None for value in (self.day, self.activityId, self.replacedPlace)) > 1:
            raise ValueError("准备事项只能关联一种范围。")
        if self.reminder and not (self.activityId or self.replacedPlace or self.reminder.time):
            raise ValueError("全程和单日提醒需要指定钟点。")
        return self


def validate_preparations(items):
    if not isinstance(items, list):
        raise ValueError("准备清单应为列表。")
    entries = [Preparation.model_validate(item) for item in items]
    if len({entry.id for entry in entries}) != len(entries):
        raise ValueError("准备事项 ID 重复。")
    return entries


def validate_preparation_targets(data, *, draft):
    if draft and not has_draft(data):
        return
    items = data.get("preparations", [])
    if draft:
        items = data.get("draftPreparations", items)
    linked = {item["activityId"].strip() for item in items if item.get("activityId")}
    if not linked:
        return
    # Deleted stops can keep their tasks. Only reject IDs that would match after trimming.
    days = data["draft"] if draft and data.get("draft") is not None else data.get("days", [])
    pool = active_candidates(data) if draft else data.get("candidates", [])
    targets = [a for day in days if isinstance(day, dict) and isinstance(day.get("activities"), list)
               for a in day["activities"]] if isinstance(days, list) else []
    if isinstance(pool, list):
        targets.extend(pool)
    for target in targets:
        key = target.get("id") if isinstance(target, dict) else None
        if isinstance(key, str) and key != key.strip() and key.strip() in linked:
            raise ValueError("准备事项关联的活动或候选编号含首尾空白。")


def detach_replaced_preparations(previous, proposed, *, inherit=False):
    # Rebuild from saved places only. Autosaves may omit or echo stale draft metadata.
    proposed.pop("draftPreparationPlaces", None)
    items = proposed.get("draftPreparations", proposed.get("preparations", []))
    if not items or proposed.get("draft") is None:
        return
    before = {a["id"]: a["place"] for days in (previous["days"], previous.get("draft") or [])
              for day in days for a in day["activities"] if a.get("place")}
    before.update((item["id"], item["place"]) for item in active_candidates(previous))
    before.update(previous.get("draftPreparationPlaces", {}))
    linked = {item.get("activityId") for item in items}
    replaced = set()
    for day in proposed["draft"]:
        for activity in day["activities"]:
            key = activity["id"]
            if key not in linked or key not in before:
                continue
            old = before[key]
            if not activity.get("place"):
                # Renaming clears the location. A draft-only stop has no formal place to fall back to.
                proposed.setdefault("draftPreparationPlaces", {})[key] = {"id": old["id"], "name": old["name"]}
            elif not inherit and activity["place"]["id"] != old["id"]:
                replaced.add(key)
    if not replaced:
        return
    proposed["draftPreparations"] = deepcopy(items)
    for item in proposed["draftPreparations"]:
        if item.get("activityId") in replaced:
            name = before[item.pop("activityId")].get("name")
            item["replacedPlace"] = (name or "").strip()[:200] or "未命名地点"


def guard_preparations(previous, proposed, error_type):
    # A client predating checklists may omit them during an unrelated save.
    if "preparations" in previous:
        proposed.setdefault("preparations", previous["preparations"])
    if proposed.get("preparations", []) != previous.get("preparations", []):
        raise error_type(422, "preparations_protected", "请在草稿中修改准备清单，再应用修改。")
    old, new = previous.get("previousTrip"), proposed.get("previousTrip")
    if isinstance(old, dict) and isinstance(new, dict) and "preparations" in old:
        new.setdefault("preparations", old["preparations"])

    if not has_draft(proposed):
        if "draftPreparations" in proposed:
            raise error_type(422, "preparations_invalid", "准备事项需要存入行程草稿。")
        return
    if "draftPreparations" in previous:
        proposed.setdefault("draftPreparations", previous["draftPreparations"])
    if "draftPreparations" in proposed and not previous.get("trip"):
        raise error_type(422, "preparations_invalid", "请先生成真实行程。")
    try:
        entries = validate_preparations(proposed.get("draftPreparations", []))
        validate_preparation_targets(proposed, draft=True)
        if "draftPreparations" not in proposed:
            return
        days = proposed["draft"] if proposed.get("draft") is not None else proposed["days"]
        numbers = {day["day"] for day in days}
        activities = {item["id"] for day in days for item in day["activities"]}
        activities.update(item["id"] for item in active_candidates(proposed))
        known = {item["id"]: item for item in previous.get("draftPreparations", previous.get("preparations", []))}
        for item in entries:
            original = known.get(item.id, {})
            if item.replacedPlace and item.replacedPlace != original.get("replacedPlace"):
                raise ValueError("原地点不能自行填写。")
            # Deleted stops keep their tasks for reassignment. Never match by title or position.
            if item.activityId and item.activityId not in activities and item.activityId != original.get("activityId"):
                raise ValueError("活动已移除。")
            if item.day and item.day not in numbers and item.day != original.get("day"):
                raise ValueError("该行程日已移除。")
        proposed["draftPreparations"] = [entry.model_dump(exclude_none=True) for entry in entries]
    except (ValueError, KeyError, TypeError) as exc:
        raise error_type(422, "preparations_invalid", "请核对准备事项、关联范围和提醒时间。") from exc
