"""Read-only Markdown/PDF exports of one saved formal-trip snapshot."""
from base64 import b64encode
from datetime import date, datetime, timezone
from html import escape
import re
from uuid import UUID
from typing import Literal

from fastapi import APIRouter
from pydantic import ValidationError

from supertravel_server.candidates import clock
from supertravel_server.rail import SOURCE, limits
from supertravel_server.trip_api import TripRevision
from supertravel_server.trip_routes import leg_transport_mode, route_fresh, route_matches
from supertravel_server.trips import ActivityCost, IncomingRoute, TripResult, lodging_time, trip_overview


MODES = {"walking": "步行", "driving": "驾车", "transit": "公共交通"}
PROVIDERS = {"baidu": "百度地图", "amap": "高德地图"}


class TripExport(TripRevision):
    format: Literal["markdown", "pdf"] = "markdown"


def _plain(value, *, multiline=False):
    return "\n".join(line.strip() for line in value.splitlines()) if multiline else " ".join(value.split())


def _text(value, *, multiline=False):
    if not multiline:
        value = " ".join(value.split())
    # Escape every line separately, keeping note spacing without Markdown indentation.
    return "  \n".join(re.sub(r"([\\`*_{}\[\]()#+.!|~:@=\-])", r"\\\1", escape(line.strip(), quote=False))
                       for line in value.splitlines())


def _optional(model, value):
    try:
        return model.model_validate(value).model_dump(exclude_none=True)
    except ValidationError:
        return None


def _money(amount_fen):
    return f"¥{amount_fen // 100}.{amount_fen % 100:02d}"


def _transit(details, selected=False):
    if details is None:
        return ("用户选用方案。" if selected else "") + "公交详情未查询。"
    transfers, fare = details.get("transferCount"), details.get("fare")
    lines = [f"换乘 {transfers} 次（按乘车段计算）" if transfers is not None else "换乘次数待确认"]
    lines.append("参考总票价：" + _money(fare["amountFen"]) + "（仅供参考，以实际结果为准）" if fare else "参考总票价未知")
    for segment in details["segments"]:
        if segment["mode"] == "walking":
            lines.append("步行接驳")
        elif segment["mode"] == "other":
            lines.append("此段交通详情待确认")
        else:
            lines.append(f"{_plain(segment.get('lineName') or '线路待确认')}：{_plain(segment.get('departureStop') or '上车站待确认')} 上车 → {_plain(segment.get('arrivalStop') or '下车站待确认')} 下车")
    if not details["segments"]:
        lines.append("公交分段详情待确认")
    lines.append(("用户选用方案" if selected else "供应商首方案") + "，请按出行日期核对班次和站点；交通参考价不计入活动费用小计")
    return "；".join(lines) + "。"


def _taxi(estimates):
    if estimates is None:
        return "出租车参考价未查询。"
    if not estimates:
        return "本次查询暂无可用出租车估算。"
    lines = [f"出租车参考价（{_plain(item.get('label') or '时段未注明')}）：约 {_money(item['amountFen'])}（仅供参考，以实际结果为准）；"
             + _plain(item.get('note') or '供应商未提供计价条件，请出发前确认。') for item in estimates]
    lines.append("出租车为另一种出行选择，估算不是订单报价，不与公交票价相加，也不计入活动费用小计。")
    return "\n".join(lines)


def _route(previous, activity, mode, record, *, direction=None):
    if previous is None:
        return "当日首项，无前序活动接驳。"
    if direction and previous["place"]["id"] == activity["place"]["id"]:
        return "同一地点，无需接驳。"
    route = _optional(IncomingRoute, record)
    if route is None:
        return "未知 / 待确认；无完整路线记录，查询时间：未知；供应商：未知。"
    provider = PROVIDERS.get(route.get("provider"), "未知")
    queried = _plain(route.get("queriedAt") or "未知")
    evidence = f"查询时间：{queried}；供应商：{provider}。"
    if (not route_matches(route, previous["place"], activity["place"], mode)
            or route.get("provider") and route["provider"] != previous["place"]["provider"]
            or route.get("provider") and route["provider"] != activity["place"]["provider"]):
        return f"未知 / 待确认；路线与当前地点或交通方式不匹配。{evidence}"
    if route["status"] != "verified":
        return f"{MODES[route['mode']]}耗时未知 / 待确认。{_plain(route.get('reason') or '尚无可用路线估算。')} {evidence}"
    if not route_fresh(route):
        choice = "用户选用的公交方案请重新比较并选择。" if route.get("selection") == "user" else ""
        return f"未知 / 待确认；路线记录已过期或查询时间无效。{choice}{evidence}"
    timing = ""
    if direction:
        leaving = direction == "departure"
        minute = lodging_time(activity if leaving else previous, direction, route["durationMinutes"])
        if 0 <= minute <= 1440:
            timing = f"预计 {clock(minute)} {'从住处出发' if leaving else '抵达住处'}。"
        else:
            timing = "接驳跨日，请调整活动时间。"
    return (f"{timing}已查询估算：{MODES[route['mode']]}约 {route['durationMinutes']} 分钟，"
            f"{route['distanceMeters']} 米。{evidence}"
            + ("\n" + _transit(route.get("transit"), route.get("selection") == "user") if route["mode"] == "transit" else "")
            + ("\n" + _taxi(route.get("taxiEstimates")) if route["mode"] != "walking" else ""))


def export_blocks(days, trip, revision):
    default_mode = trip.get("transportMode") or "walking"
    start = trip.get("departureDate")
    lodging = trip.get("lodging")
    lodging_routes = (lodging or {}).get("routes") or {}

    def day_date(number):
        if start:
            ordinal = date.fromisoformat(start).toordinal() + number - 1
            if ordinal <= date.max.toordinal():
                return date.fromordinal(ordinal).isoformat()
        return ""

    blocks = [("title", f"{_plain(trip['destination'])}行程"), ("body", "已保存正式版"),
              ("item", f"出发日期：{start or '待定'}"),
              ("item", f"整程默认交通方式：{MODES[default_mode]}"),
              ("item", f"快照会话版本：{revision}"),
              ("item", f"行程生成时间：{_plain(trip['generatedAt'])}"),
              ("item", f"导出生成时间：{datetime.now(timezone.utc).isoformat()}"),
              ("heading", "正式行程概览"), ("body", trip_overview(days))]
    if rail := trip.get("rail"):
        modes = {leg.get("mode", "train") for leg in rail["outbound"] + rail["inbound"]}
        train_only = modes == {"train"}
        blocks.append(("heading", "往返车次" if train_only else "往返交通"))
        for direction, label in (("outbound", "去程"), ("inbound", "返程")):
            if not rail[direction]:
                blocks.append(("item", f"{label}待选"))
                continue
            selected = rail[direction][0]
            if selected.get("mode"):
                label += "航班" if selected["mode"] == "flight" else "大巴"
                source = _plain(selected["source"])
            else:
                source = "12306"
            blocks.append(("item", f"{label} · {source} 查询于 {_plain(rail['queriedAt'][direction])}"))
            if selected.get("checkedAt"):
                blocks.append(("item", f"余票核验于 {_plain(selected['checkedAt'])}，当前余票需重新查询。"))
            for leg in rail[direction]:
                fare = _money(leg["fareFen"]) if leg.get("fareFen") else "待确认"
                blocks.append(("item", f"{label} {_plain(leg['number'])} · {_plain(leg['fromStation'])} {leg['depart']} → "
                                      f"{_plain(leg['toStation'])} {leg['arrive']} · {_plain(leg['seat'])} · 参考票价 {fare}"))
        first, last = limits(rail)
        window = ("进出站和接驳" if train_only else "往返接驳和进出场站") + f"各预留 {rail['bufferMinutes']} 分钟。"
        if first:
            window += f"活动开始不早于 {first}。"
        if last:
            window += f"活动结束不晚于 {last}。"
        if train_only:
            note = f"北京时间。仅用于规划，未代购，车费另计。出发前请在 {SOURCE} 核对。"
        else:
            note = "北京时间。仅用于规划，未代购，交通参考票价另计。请向承运方核实班次、票价和乘车或值机要求。"
            if "train" in modes:
                note += f"铁路车次请在 {SOURCE} 核对。"
        blocks += [("item", window), ("body", note)]
    if lodging:
        place, nights = lodging["place"], len(days) - 1
        cost = _optional(ActivityCost, lodging.get("nightlyCost"))
        price = (f"房费（用户填写）：每晚 {_money(cost['amountFen'])}，合计 {_money(nights * cost['amountFen'])}"
                 if cost else "房费未知，请向住处确认。")
        blocks += [("heading", "住宿安排"),
                   ("item", f"{_plain(place['name'])}（{PROVIDERS[place['provider']]}）"),
                   ("item", f"地址：{_plain(place['address']) or '待确认'}"),
                   ("item", f"{start or '第 1 天'} 入住，{day_date(len(days)) or f'第 {len(days)} 天'} 离店，共 {nights} 晚"),
                   ("item", price), ("body", "住宿仅用于规划，应用不会代为订房。")]
    total, unknown = 0, 0
    for day in days:
        number = day["day"]
        when = day_date(number)
        blocks.append(("heading", f"第 {number} 天" + (f" · {when}" if when else "")))
        routes = lodging_routes.get(str(number), {})
        if not day["activities"]:
            blocks.append(("body", "自由安排"))
        previous = None
        for index, activity in enumerate(day["activities"], 1):
            cost = _optional(ActivityCost, activity.get("cost"))
            if cost is None:
                cost_text = "未知 / 待确认"
                unknown += 1
            else:
                total += cost["amountFen"]
                cost_text = _money(cost["amountFen"]) + ("（免费，用户填写）" if cost["amountFen"] == 0 else "（用户填写）")
            mode = leg_transport_mode(activity, default_mode)
            if lodging and number > 1 and not previous:
                connection = "住处到首站。" + _route(lodging, activity, default_mode, routes.get("departure"), direction="departure")
            else:
                connection = _route(previous, activity, mode, activity.get("incomingRoute"))
            if previous:
                source = f"本段指定{MODES[mode]}" if activity.get("incomingTransportOverride") else f"跟随整程（{MODES[mode]}）"
                connection = f"{source}。{connection}"
            blocks += [("activity", f"{index}. {_plain(activity['time'])} · {_plain(activity['title'])}"),
                       ("item", f"地址：{_plain(activity['place']['address']) or '未知 / 待确认'}"),
                       ("item", f"停留时长：{_plain(activity['duration'])}"),
                       ("item", f"备注：{_plain(activity['description'], multiline=True)}"),
                       ("item", f"费用（人民币）：{cost_text}"),
                       ("item", f"接驳：{connection}")]
            previous = activity
        if lodging and previous and number < len(days):
            connection = _route(previous, lodging, default_mode, routes.get("return"), direction="return")
            blocks.append(("item", f"末站返回住处：{connection}"))
    blocks += [("heading", "费用汇总"), ("item", f"已知费用小计（人民币，用户填写）：{_money(total)}"),
               ("item", f"费用未知项：{unknown} 项"),
               ("body", "已知小计仅包含已填写的活动费用，未知项不按免费计算；不代表完整旅行总价或已核验票价。"),
               ("body", "接驳只反映保存时的路线记录；超过 24 小时的估算标为待确认，导出不会重新查询，出行当天交通仍需确认。")]
    return blocks


def _markdown(blocks):
    prefixes = {"title": "# ", "heading": "## ", "activity": "### ", "body": "", "item": "- "}
    lines = []
    for index, (kind, text) in enumerate(blocks):
        # Dates, times and prices are also read as raw Markdown in the preview.
        text = re.sub(r"(?<=\d)\\([.+:-])(?=\d)", r"\1", _text(text, multiline=True))
        lines.append(prefixes[kind] + (text.replace("\n", "\n  ") if kind == "item" else text))
        if kind != "item" or index + 1 == len(blocks) or blocks[index + 1][0] != "item":
            lines.append("")
    return "\n".join(lines)


def render_markdown(days, trip, revision):
    return _markdown(export_blocks(days, trip, revision))


def export_router(store, error_type):
    router = APIRouter(prefix="/api/conversations")

    @router.post("/{conversation_id}/trip/export")
    def export_trip(conversation_id: UUID, payload: TripExport):
        document = store.get(conversation_id)
        if document.revision != payload.expected_revision:
            raise error_type(409, "revision_conflict", "会话已被更新，请重新加载后确认导出。", current_revision=document.revision)
        days, trip = document.data.get("days"), document.data.get("trip")
        try:
            # Legacy optional evidence must not prevent exporting a valid formal itinerary.
            core_days = [{**day, "activities": [{key: value for key, value in activity.items()
                          if key not in ("cost", "incomingRoute")} for activity in day["activities"]]} for day in days]
            TripResult.model_validate({"days": core_days, "trip": trip})
        except (ValidationError, TypeError, KeyError, AttributeError):
            raise error_type(422, "trip_export_unavailable", "请先生成并保存真实正式行程；示例、仅有草稿或不完整行程不能导出。") from None
        destination = re.sub(r"[^a-zA-Z0-9\u4e00-\u9fff _-]", "", trip["destination"]).strip(" _-")[:32].strip(" _-") or "旅行"
        blocks = export_blocks(days, trip, document.revision)
        result = {"revision": document.revision, "filename": f"{destination}-行程.md", "markdown": _markdown(blocks)}
        if payload.format == "pdf":
            from supertravel_server.pdf_export import PdfExportError, render_pdf
            try:
                result["pdfBase64"] = b64encode(render_pdf(result["markdown"])).decode("ascii")
            except PdfExportError as error:
                raise error_type(422, "trip_pdf_unavailable", str(error)) from None
            result["filename"] = f"{destination}-行程.pdf"
            result["previewText"] = "\n\n".join(text for _, text in blocks)
        return result

    return router
