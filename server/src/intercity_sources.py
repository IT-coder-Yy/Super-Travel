"""Self-hosted service only. Keep provider credentials outside desktop and agent requests."""
from __future__ import annotations

import asyncio
from datetime import datetime
import json
import re

import httpx

from supertravel_server.intercity import Query, Reference, Reply
from supertravel_server.mcp_client import ToolError
from supertravel_server.rail import BEIJING
from supertravel_server.shared_tools import checked_url


SETTINGS = ("JUHE_FLIGHT_API_KEY", "JISU_BUS_API_KEY", "STA_INTERCITY_URL", "STA_INTERCITY_TOKEN")
FLIGHTS = "https://apis.juhe.cn/flight/query"
COACHES = "https://api.jisuapi.com/bus/city2c"

# Domestic city codes supported by the original travel tool. Never infer codes from initials.
CITIES = {
    "北京": "BJS", "上海": "SHA", "广州": "CAN", "深圳": "SZX", "桂林": "KWL", "杭州": "HGH",
    "成都": "CTU", "重庆": "CKG", "西安": "SIA", "昆明": "KMG", "武汉": "WUH", "南京": "NKG",
    "长沙": "CSX", "厦门": "XMN", "青岛": "TAO", "济南": "TNA", "郑州": "CGO", "天津": "TSN",
    "大连": "DLC", "沈阳": "SHE", "哈尔滨": "HRB", "长春": "CGQ", "海口": "HAK", "三亚": "SYX",
    "福州": "FOC", "南宁": "NNG", "贵阳": "KWE", "合肥": "HFE", "南昌": "KHN", "太原": "TYN",
    "兰州": "LHW", "银川": "INC", "呼和浩特": "HET", "乌鲁木齐": "URC", "拉萨": "LXA",
    "宁波": "NGB", "温州": "WNZ", "珠海": "ZUH", "湛江": "ZHA", "汕头": "SWA", "惠州": "HUZ",
}
AIRPORTS = {"BJS": ("PEK", "PKX"), "SHA": ("SHA", "PVG"), "CTU": ("CTU", "TFU"), "SIA": ("XIY",)}


def configuration(settings):
    """Report only capability names. Checking configuration must not consume paid requests."""
    endpoint, token = settings.get("STA_INTERCITY_URL"), settings.get("STA_INTERCITY_TOKEN")
    if endpoint or token:
        try:
            checked_url(endpoint)
            state = "gateway" if token and re.fullmatch(r"[!-~]+", token) else "invalid"
        except ToolError:
            state = "invalid"
        return {"flight": state, "bus": state}
    return {"flight": "juhe" if settings.get("JUHE_FLIGHT_API_KEY") else "off",
            "bus": "jisu" if settings.get("JISU_BUS_API_KEY") else "off"}


async def _post(url, **request):
    async with httpx.AsyncClient(timeout=8, trust_env=False, follow_redirects=False) as client:
        async with client.stream("POST", url, **request) as response:
            if response.status_code == 429:
                raise ToolError("tool_quota", False, "")
            if response.status_code in (401, 403):
                raise ToolError("tool_auth", False, "")
            response.raise_for_status()
            body = bytearray()
            async for chunk in response.aiter_bytes():
                body.extend(chunk)
                if len(body) > 2 * 1024 * 1024:
                    raise ValueError("响应超出限制。")
            result = json.loads(body)
            if not isinstance(result, dict):
                raise ValueError("响应格式错误。")
            return result


def _price(value):
    # The two source contracts do not state currency units. Never add these figures to costs.
    raw = str(value)
    if re.fullmatch(r"[0-9]{1,7}(\.[0-9]{1,2})?", raw) and float(raw) > 0:
        return raw


def _flight(query, row):
    origin, destination = CITIES[query.origin], CITIES[query.destination]
    if (row["departure"] not in AIRPORTS.get(origin, (origin,))
            or row["arrival"] not in AIRPORTS.get(destination, (destination,))
            or row["departureDate"] != query.date or type(row["transferNum"]) is not int
            or row["transferNum"] != 1 or row.get("segments")):
        return None
    return Reference(fromStation=row["departureName"], toStation=row["arrivalName"], number=row["flightNo"],
                     depart=f"{row['departureDate']} {row['departureTime']}",
                     arrive=f"{row['arrivalDate']} {row['arrivalTime']}", price=_price(row.get("ticketPrice")))


def _coach(query, row):
    if (row["startcity"].removesuffix("市") != query.origin or row["endcity"].removesuffix("市") != query.destination):
        return None
    return Reference(fromStation=row["startstation"], toStation=row["endstation"],
                     depart=row["starttime"], price=_price(row.get("price")))


async def _timetable(query, key):
    """Juhe and Jisu document schedules but no dated inventory. Never mint a selectable option."""
    flight = query.mode == "flight"
    source = "聚合数据" if flight else "极速数据"
    if flight:
        if query.origin not in CITIES or query.destination not in CITIES:
            return {"status": "unknown_station"}
        payload = await _post(FLIGHTS, data={"key": key, "departure": CITIES[query.origin],
            "arrival": CITIES[query.destination], "departureDate": query.date, "maxSegments": "1"})
        code = str(payload.get("error_code"))
    else:
        payload = await _post(COACHES, data={"appkey": key, "start": query.origin, "end": query.destination})
        code = str(payload.get("status"))
    if code in (("10011", "10012", "10013") if flight else ("104", "106")):
        return {"status": "quota"}
    if code != "0":
        return {"status": "empty" if not flight and code == "203" else "unavailable", "source": source}
    rows = payload.get("result")
    if flight:
        rows = rows.get("flightInfo") if isinstance(rows, dict) else None
    if not isinstance(rows, list) or len(rows) > 500:
        return {"status": "unverified"}
    if not rows:
        return {"status": "empty", "source": source}
    references = []
    for row in rows:
        try:
            item = _flight(query, row) if flight else _coach(query, row)
            if item:
                references.append(item)
        except (KeyError, ValueError, AttributeError, TypeError):
            continue
    return {"source": source, "status": "reference" if references else "unverified", "references": references}


async def lookup(query: Query, settings: dict):
    def outcome(status):
        return {**query.model_dump(), "status": status}

    if query.date < datetime.now(BEIJING).date().isoformat():
        return outcome("past")
    provider = configuration(settings)[query.mode]
    if provider in ("off", "invalid"):
        return outcome("not_configured")
    try:
        async with asyncio.timeout(10):
            if provider == "gateway":
                # Explicit gateway configuration never falls back to a second, possibly metered source.
                headers = {"Authorization": f"Bearer {settings['STA_INTERCITY_TOKEN']}"}
                raw = await _post(settings["STA_INTERCITY_URL"], headers=headers, json=query.model_dump())
            else:
                key = settings["JUHE_FLIGHT_API_KEY" if query.mode == "flight" else "JISU_BUS_API_KEY"]
                raw = {**query.model_dump(), **await _timetable(query, key)}
            return Reply.for_query(query, raw).model_dump(exclude_none=True)
    except ToolError as exc:
        return outcome("quota" if exc.code == "tool_quota" else "unavailable")
    except (TimeoutError, httpx.HTTPError, httpx.InvalidURL):
        return outcome("unavailable")
    except (ValueError, OverflowError, RecursionError):
        return outcome("unverified")
