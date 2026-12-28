"""Per-ticket draft edits and the visit the user chose when adding the ticket."""
from datetime import date, datetime, timedelta, timezone
from typing import Annotated, Literal

from pydantic import Field, field_validator, model_validator

from supertravel_server.candidates import has_draft
from supertravel_server.trips import StrictModel, TripMeta


ClockTime = Annotated[str, Field(pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")]
ShortText = Annotated[str, Field(min_length=1, max_length=200)]
ActionId = Annotated[str, Field(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")]


class ReminderRule(StrictModel):
    enabled: bool
    amount: int = Field(ge=1, le=2**53 - 1)
    unit: Literal["days", "hours"]
    time: ClockTime | None = None

    @model_validator(mode="after")
    def check_time(self):
        if self.unit == "hours" and self.time is not None:
            raise ValueError("按小时提前时无需另设钟点。")
        return self


class BookingVisit(StrictModel):
    placeId: ShortText
    placeName: ShortText
    day: int = Field(ge=1, le=7)
    time: ClockTime
    departureDate: str | None = None

    _calendar_date = field_validator("departureDate", mode="before")(TripMeta.calendar_date)


class ScheduledVisit(BookingVisit):
    # A draft can contain an edited place that has not been located yet.
    placeId: ShortText | None


class BookingEdit(StrictModel):
    id: ActionId
    activityId: ShortText
    name: ShortText
    reminder: ReminderRule
    visit: BookingVisit | None = None


class FormalBooking(BookingEdit):
    readDueMinute: str | None = Field(default=None, pattern=r"^-?[0-9]{1,20}$")
    completedAt: str | None = None
    endedAt: str | None = None

    @field_validator("completedAt", "endedAt")
    @classmethod
    def completion_time(cls, value):
        if value is not None and datetime.fromisoformat(value).tzinfo is None:
            raise ValueError("完成时间需要时区。")
        return value


def validate_booking_list(items, *, stored, formal=False):
    if not isinstance(items, list):
        raise ValueError("订票待办应为列表。")
    model = FormalBooking if formal else BookingEdit
    bookings = [model.model_validate(item) for item in items]
    if len({item.id for item in bookings}) != len(bookings) or (stored and any(item.visit is None for item in bookings)):
        raise ValueError("订票待办 ID 重复或缺少原预约。")
    return bookings


def visits_by_activity(days, meta):
    return {activity["id"]: {"placeId": (place := activity.get("place") or {}).get("id"),
                             "placeName": place.get("name") or activity["title"] or "待定位地点",
                             "day": day["day"], "time": activity["time"], "departureDate": meta.get("departureDate")}
            for day in days for activity in day["activities"]}


def fills_first_date(original, current):
    return (not original.get("departureDate") and current and current.get("departureDate")
            and all(original[key] == current[key] for key in ("placeId", "day", "time")))


def visit_day(visit):
    start = visit.get("departureDate")
    return date.fromisoformat(start).toordinal() + visit["day"] - 1 if start else None


def booking_difference(ticket, visits, candidates, *, preview=False):
    if ticket.get("endedAt"):
        return None
    original = ticket["visit"]
    current = visits.get(ticket["activityId"])
    if current is None:
        kind = "candidate" if ticket["activityId"] in candidates else "removed"
    elif not current["placeId"]:
        kind = "unlocated"
    elif original["placeId"] != current["placeId"]:
        kind = "replaced"
    else:
        original_day, current_day = visit_day(original), visit_day(current)
        same_day = original_day == current_day and (original_day is not None or original["day"] == current["day"])
        if (same_day and original["time"] == current["time"]) or (preview and fills_first_date(original, current)):
            return None
        kind = "rescheduled"
    return {"kind": kind, "current": current}


def merged_bookings(data):
    tickets = {item["id"]: item for item in data.get("bookingActions", [])}
    for edit in data.get("draftBookingActions", []):
        existing = tickets.get(edit["id"])
        tickets[edit["id"]] = {**existing, **edit, "visit": existing["visit"]} if existing else edit
    return list(tickets.values())


def draft_booking_differences(data, visits, candidates):
    return [{"id": ticket["id"], "name": ticket["name"], "visit": ticket["visit"], "booked": bool(ticket.get("completedAt")),
             "change": change} for ticket in merged_bookings(data)
            if (change := booking_difference(ticket, visits, candidates, preview=True))]


def guard_booking_write(previous, proposed, error_type):
    for key in ("bookingActions", "draftBookingActions"):
        if key in previous:
            proposed.setdefault(key, previous[key])
    # Older clients may send the ticket without its server-owned read/completion fields.
    previous_tickets = {item["id"]: item for item in previous.get("bookingActions", [])}
    submitted = proposed.get("bookingActions")
    if isinstance(submitted, list):
        for item in submitted:
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                old = previous_tickets.get(item["id"], {})
                for key in ("readDueMinute", "completedAt", "endedAt"):
                    if key in old:
                        item.setdefault(key, old[key])
    if proposed.get("bookingActions", []) != previous.get("bookingActions", []):
        raise error_type(422, "booking_protected", "请在草稿中修改订票待办，再应用到正式行程。")
    if "draftBookingActions" not in proposed:
        return
    if not has_draft(proposed) and proposed["draftBookingActions"] == []:
        proposed.pop("draftBookingActions")
        return
    try:
        edits = validate_booking_list(proposed["draftBookingActions"], stored=False)
        if edits and (not has_draft(proposed) or not previous.get("trip")):
            raise ValueError("请通过真实行程草稿编辑或放弃订票待办。")
        pending = previous.get("draftBookingActions", [])
        if not {item["id"] for item in pending}.issubset(item.id for item in edits):
            raise ValueError("请通过放弃草稿撤销订票待办。")
        known = {item["id"]: item for item in [*pending, *previous.get("bookingActions", [])]}
        days = proposed["draft"] if proposed.get("draft") is not None else proposed.get("days", [])
        visits = visits_by_activity(days, proposed.get("draftTrip") or proposed["trip"]) if edits else {}
        saved = []
        for edit in edits:
            old = known.get(edit.id)
            visit = old["visit"] if old else visits.get(edit.activityId)
            if not visit or not visit["placeId"] or (old and old["activityId"] != edit.activityId):
                raise ValueError("请为当前已定位的活动添加订票待办。")
            visit = BookingVisit.model_validate(visit).model_dump()
            if edit.visit and edit.visit.model_dump() != visit:
                raise ValueError("原预约不能通过编辑票名或提醒来修改。")
            saved.append({**edit.model_dump(exclude={"visit"}, exclude_none=True), "visit": visit})
        proposed["draftBookingActions"] = saved
    except (ValueError, TypeError, KeyError) as exc:
        raise error_type(422, "booking_invalid", "请核对票名、关联活动和提醒的提前量或钟点。") from exc


def apply_booking_changes(data, days, meta):
    tickets = merged_bookings(data)
    if not tickets:
        return
    if meta.get("departureDate"):
        visits = visits_by_activity(days, meta)
        for item in tickets:
            original = item["visit"]
            current = visits.get(item["activityId"])
            if not item.get("endedAt") and fills_first_date(original, current):
                original["departureDate"] = meta["departureDate"]
    data["bookingActions"] = tickets


EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
MINUTE = timedelta(minutes=1)
BEIJING_OFFSET = 8 * 60


def booking_now():
    return datetime.now(timezone.utc)


def reminder_state(ticket, departure_date, now):
    if ticket.get("endedAt"):
        return "ended", None
    if ticket.get("completedAt"):
        return "completed", None
    rule, visit = ticket["reminder"], ticket["visit"]
    if not rule["enabled"]:
        return "off", None
    if not departure_date:
        return "needs_date", None
    if not visit.get("departureDate"):
        return "needs_visit", None
    return scheduled_reminder(rule, visit, now, ticket.get("readDueMinute"))


def scheduled_reminder(rule, visit, now, read_due=None):
    # Integer UTC minutes also cover very large lead times already accepted in schema 1.
    day = (date.fromisoformat(visit["departureDate"]) - EPOCH.date()).days + visit["day"] - 1
    hour, minute = map(int, (rule.get("time") or visit["time"]).split(":"))
    due = day * 1440 + hour * 60 + minute - BEIJING_OFFSET - rule["amount"] * (1440 if rule["unit"] == "days" else 60)
    if (now - EPOCH) // MINUTE < due:
        return "upcoming", due
    return ("read" if read_due == str(due) else "due"), due


def beijing_due_label(due):
    day, minute = divmod(due + BEIJING_OFFSET, 1440)
    ordinal = EPOCH.date().toordinal() + day
    if ordinal < 1:
        return "早于公历 1 年"
    if ordinal > date.max.toordinal():
        return "晚于公历 9999 年"
    return f"{date.fromordinal(ordinal).isoformat()} {minute // 60:02}:{minute % 60:02}"


def _booking_rows(data, now):
    if not data.get("bookingActions"):
        return []
    meta = data.get("trip") or {}
    visits = visits_by_activity(data.get("days", []), meta)
    candidates = {item["id"] for item in data.get("candidates", [])}
    rows = []
    for ticket in data.get("bookingActions", []):
        state, due = reminder_state(ticket, meta.get("departureDate"), now)
        change = booking_difference(ticket, visits, candidates)
        row = {"id": ticket["id"], "activityId": ticket["activityId"], "name": ticket["name"], "placeName": ticket["visit"]["placeName"],
               "visit": ticket["visit"], "booked": bool(ticket.get("completedAt")), "change": change, "state": state,
               "dueTime": beijing_due_label(due) if due is not None else None}
        rows.append((due, row))
    return rows


def booking_reminders(data, now):
    states = ("due", "read", "upcoming", "needs_date", "needs_visit", "off", "completed", "ended")

    def priority(entry):
        due, row = entry
        return row["change"] is None, states.index(row["state"]), due or 0

    return [row for _, row in sorted(_booking_rows(data, now), key=priority)]


def _preparation_rows(data, departure, now):
    if not data.get("preparations"):
        return
    days = data.get("days", [])
    activities = {a["id"]: (day["day"], a) for day in days for a in day["activities"]}
    numbers = {day["day"] for day in days}
    for item in data["preparations"]:
        rule = item.get("reminder")
        if item["completed"] or item.get("replacedPlace") or not rule or not rule["enabled"]:
            continue
        day, clock = item.get("day") or 1, rule.get("time")
        scope = f"第 {day} 天" if item.get("day") else "全程"
        if item.get("activityId"):
            target = activities.get(item["activityId"])
            if not target:  # Candidate or removed stop: do not invent a schedule.
                continue
            day, activity = target
            scope = f"第 {day} 天 · {activity['title']}"
            clock = activity["time"]
        if day not in numbers:
            continue
        visit = {"departureDate": departure, "day": day, "time": clock}
        state, due = scheduled_reminder(rule, visit, now) if departure else ("needs_date", None)
        yield due, {"id": item["id"], "name": item["name"], "kind": "preparation", "scope": scope,
                    "state": state, "dueTime": beijing_due_label(due) if due is not None else None}


def home_booking_reminders(documents, now):
    today = now.astimezone(timezone(timedelta(minutes=BEIJING_OFFSET))).date().isoformat()
    groups = {key: [] for key in ("attention", "today", "upcoming", "undated")}
    unavailable = 0
    for document in documents:
        if document is None:
            unavailable += 1
            continue
        data = document.data
        if not data.get("trip") or not (data.get("bookingActions") or data.get("preparations")):
            continue
        try:
            departure = TripMeta.calendar_date(data["trip"].get("departureDate"))
            departed = departure and departure < today
            rows = [] if departed else _booking_rows(data, now)
            # Single-day tasks still matter after departure, until the last travel day.
            if not departed or (date.fromisoformat(today) - date.fromisoformat(departure)).days < len(data.get("days", [])):
                rows.extend(_preparation_rows(data, departure, now))
        except (AttributeError, KeyError, TypeError, ValueError):
            unavailable += 1
            continue
        for due, row in rows:
            state, conflict = row["state"], row.get("change") is not None
            if not conflict and state in ("completed", "ended", "off"):
                continue
            if not departure:
                group = "undated"
            elif departure == today:
                group = "today"
            else:
                group = "attention" if conflict or state in ("due", "read") else "upcoming"
            item = row if row.get("kind") == "preparation" else {key: row[key] for key in ("id", "name", "state", "dueTime", "visit")}
            item.update(conversationId=str(document.id), title=document.title, revision=document.revision, departureDate=departure, conflict=conflict)
            priority = (not conflict, state not in ("due", "read"), due is None, due or 0, departure or "", document.title, str(document.id), row["id"])
            groups[group].append((priority, item))
    return {"groups": {key: [item for _, item in sorted(rows, key=lambda entry: entry[0])] for key, rows in groups.items()},
            "unavailable": unavailable}


def mark_booking(data, ticket_id, action, now, error_type):
    ticket = next((item for item in data.get("bookingActions", []) if item["id"] == ticket_id), None)
    if ticket is None:
        raise error_type(404, "booking_missing", "这张票不在正式行程的订票待办中。")
    state, due = reminder_state(ticket, data["trip"].get("departureDate"), now)
    if action == "read" and state == "due":
        ticket["readDueMinute"] = str(due)
    elif action == "complete" and state not in ("completed", "ended"):
        ticket["completedAt"] = now.astimezone(timezone.utc).isoformat()
    elif action == "reopen" and state == "completed":
        del ticket["completedAt"]
    elif action in ("adopt", "rebook", "end") and state != "ended":
        visits = visits_by_activity(data["days"], data["trip"])
        change = booking_difference(ticket, visits, {item["id"] for item in data.get("candidates", [])})
        if change and change["kind"] in ("removed", "candidate", "replaced") and action == "end":
            ticket["endedAt"] = now.astimezone(timezone.utc).isoformat()
            return
        if change and change["kind"] == "rescheduled" and action == ("rebook" if ticket.get("completedAt") else "adopt"):
            current = change["current"]
            if current.get("departureDate") or not ticket["visit"].get("departureDate"):
                ticket["visit"] = current
                # A pending ticket rename must not restore the visit accepted before this decision.
                for edit in data.get("draftBookingActions", []):
                    if edit["id"] == ticket_id:
                        edit["visit"] = current
                return
        raise error_type(409, "booking_change_invalid", "当前安排与这项处理不符，请核对这张票的最新差异。")
    else:
        raise error_type(409, "booking_state_changed", "这张票的状态已变化，请查看最新提醒。")
