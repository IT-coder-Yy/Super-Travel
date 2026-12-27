"""Prefer reviewed photos and look up one credited Commons thumbnail per place."""
import asyncio
from base64 import b64encode
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import date
from hashlib import sha256
from html import unescape
from io import BytesIO
import json
from math import cos, hypot, radians
import re
from typing import Annotated, Literal
from urllib.parse import quote, unquote, urlsplit
from weakref import WeakValueDictionary

from fastapi import APIRouter, HTTPException, Request
import httpx
from PIL import Image
from pydantic import Field, model_validator

from supertravel_server.trips import StrictModel


router = APIRouter(prefix="/api/place-photos")
WIKIPEDIA = "https://zh.wikipedia.org/w/api.php"
COMMONS = "https://commons.wikimedia.org/w/api.php"
MAX_DISTANCE_METRES = 500
THUMBNAIL_WIDTH = 960
Name = Annotated[str, Field(min_length=1, max_length=200, pattern=r"^[\w ·•（）()【】、&＆'’-]+$")]
PlaceID = Annotated[str, Field(pattern=r"^(baidu|amap):[A-Za-z0-9_-]{1,180}$")]
ADDRESS_DIGIT = r"[\d零〇一二三四五六七八九十百千两]"
STREET_CN = r"(?:[巷弄]|街道|大道|[胡衚][同衕]|小区)"
STREET_SUFFIX = r"\b(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd)\b"
LICENSES = {
    "CC BY-SA 4.0": "https://creativecommons.org/licenses/by-sa/4.0/deed.en",
    "CC0 1.0": "https://creativecommons.org/publicdomain/zero/1.0/deed.en",
}
ONLINE_LICENSES = {**LICENSES, "CC BY-SA 3.0": "https://creativecommons.org/licenses/by-sa/3.0/deed.en"}


@dataclass(frozen=True)
class Photo:
    path: str
    caption: str
    author: str
    license: str
    checked_on: str
    digest: str

    @property
    def filename(self):
        return self.path.rsplit("/", 1)[-1]

    @property
    def thumbnail(self):
        return f"https://thumb.wikimedia.org/wikipedia/commons/thumb/{quote(self.path)}/{THUMBNAIL_WIDTH}px-{quote(self.filename)}"


# Match the provider's actual place, never an itinerary activity ID or a name alone.
PHOTOS = {
    ("杭州", "amap:B023B02842", "灵隐寺"): (
        Photo("e/e7/Lingyin_Temple_01_2020-03.jpg",
              "灵隐寺天王殿南面", "猫猫的日记本", "CC BY-SA 4.0", "2026-12-22",
              "91ed010d71f175c1d186933832fd355c3ad950d31c5c0ce51dedf3cbf05bb0d6"),
    ),
    ("杭州", "amap:B023B1BGM6", "拱宸桥"): (
        Photo("a/a3/20231122_Gongchen_Bridge_01.jpg",
              "京杭大运河上的拱宸桥", "Windmemories", "CC BY-SA 4.0", "2026-12-22",
              "34409e917bed13fa6402515302e728aed5a2ba1730f0b8dbd1d05de508fd0400"),
    ),
    ("成都", "amap:B001C07VJ2", "武侯祠"): (
        Photo("0/0c/Pond_pavilion_-_Wuhou_Shrine_-_Chengdu,_China_-_DSC05439.jpg",
              "武侯祠水榭的圆门和长廊", "Daderot", "CC0 1.0", "2026-12-22",
              "fa1dd6d44cb236b69dcf7e594947a4522db131de82b484622782aeca59587877"),
    ),
    ("成都", "amap:B001C8SBM0", "杜甫草堂"): (
        Photo("f/f5/Entry_-_Du_Fu_Thatched_Cottage_-_Chengdu,_Sichuan,_China_-_DSC04875.jpg",
              "杜甫草堂入口与石狮", "Daderot", "CC0 1.0", "2026-12-22",
              "7b0afcab30e205056342e18bab4ac018f1378114781eba83cdc66cd5e4b4a527"),
        Photo("2/2c/Cottage_-_Du_Fu_Thatched_Cottage_-_Chengdu,_Sichuan,_China_-_DSC04953.jpg",
              "杜甫草堂园内的茅屋", "Daderot", "CC0 1.0", "2026-12-22",
              "4b09d3f55702f0aa17a9ae711ecf0da98862546d458196a6d4a22c2a0501d4ec"),
    ),
}


class PhotoPlace(StrictModel):
    city: str
    provider: Literal["amap", "baidu"]
    place_id: str
    name: str

    @property
    def city_name(self):
        return self.city.removesuffix("市")

    def matches(self):
        if not self.place_id.startswith(self.provider + ":"):
            return []
        works = PHOTOS.get((self.city_name, self.place_id, self.name), ())
        return [p for p in works if p.license in LICENSES and p.author and p.checked_on and p.digest][:3]


def _source_url(filename):
    return "https://commons.wikimedia.org/wiki/File:" + quote(filename, safe=",")


def _credit(photo: Photo):
    return {"digest": photo.digest, "caption": photo.caption, "author": photo.author, "checked_on": photo.checked_on,
            "license": photo.license, "license_url": LICENSES[photo.license],
            "source_url": _source_url(photo.filename)}


@router.post("/query")
def query(place: PhotoPlace):
    return [_credit(photo) for photo in place.matches()]


class Preview(PhotoPlace):
    digest: str


class PhotoSearch(PhotoPlace):
    city: str = Field(min_length=1, max_length=60, pattern=r"^[\p{L} ·'’-]+$")
    name: Name
    place_id: PlaceID
    latitude: float = Field(ge=-85, le=85)
    longitude: float = Field(ge=-180, le=180)
    coordinateSystem: Literal["wgs84"]

    @model_validator(mode="after")
    def check_target(self):
        if not self.place_id.startswith(self.provider + ":"):
            raise ValueError("地点编号与地图来源不符")
        # The trip destination is free text. Reject address-like input before building article titles.
        city = self.city_name
        if (re.search(rf"[市街号號室栋棟幢座]|.路|单元|{STREET_CN}|{ADDRESS_DIGIT}$", city.replace(" ", ""))
                or re.search(rf" {STREET_SUFFIX}", city, re.I)):
            raise ValueError("请只填写城市名称")
        # Ignore only the alley count in names like 三街两巷. Still check any trailing address.
        name = re.sub(rf"(?<={ADDRESS_DIGIT}街){ADDRESS_DIGIT}+(?=巷)", "", self.name.replace(" ", ""))
        if (re.search(rf"(?:[路街村]|{STREET_CN})[甲乙丙丁]?{ADDRESS_DIGIT}"
                      rf"|(?:[座栋棟幢]|单元)-?{ADDRESS_DIGIT}"
                      rf"|{ADDRESS_DIGIT}(?:[号號](?!坑|馆|展厅|(?:旅游)?公路)|栋|棟|幢|单元|室)", name)
                or re.search(rf"\d+[a-z]?\s+.*{STREET_SUFFIX}", self.name, re.I)):
            raise ValueError("请使用地点名称，不要包含门牌号")
        for term in (city, self.name):
            if not any(c.isalnum() for c in term) or re.search(r"(?:^|\s)(?:-|(?:AND|OR|NOT)\b)", term):
                raise ValueError("请使用城市和地点全名")
        return self


# Only active and queued requests keep their event loop's semaphore alive.
_photo_slots = WeakValueDictionary()


@asynccontextmanager
async def _photo_request():
    slots = _photo_slots.setdefault(asyncio.get_running_loop(), asyncio.Semaphore(2))
    try:
        async with asyncio.timeout(10), slots:
            yield
    except (httpx.HTTPError, TimeoutError, ValueError, OSError, RecursionError, Image.DecompressionBombError):
        raise HTTPException(502, "实景照片暂时不可用。") from None


async def _fetch(url, params=None):
    # Separate clients keep both caller credentials and upstream cookies out of subsequent requests.
    mime = "application/json" if params else "image/jpeg"
    limit = 512 * 1024 if params else 2 * 1024 * 1024
    headers = {"User-Agent": "SuperTravelDesktop/0.1 (landmark photos; +https://github.com/IT-coder-Yy/Super-Travel)",
               "Accept": mime, "Accept-Encoding": "identity"}
    data = bytearray()
    async with httpx.AsyncClient(trust_env=False, follow_redirects=False, headers=headers, timeout=10) as client:
        async with client.stream("GET", url, params=params) as response:
            if response.status_code != 200 or response.headers.get("content-type", "").split(";")[0] != mime:
                raise ValueError
            async for chunk in response.aiter_bytes():
                if len(data) + len(chunk) > limit:
                    raise ValueError
                data.extend(chunk)
    return data


def _src(data):
    return "data:image/jpeg;base64," + b64encode(data).decode("ascii")


async def _reviewed(photo):
    data = await _fetch(photo.thumbnail)
    # A file on Commons can be replaced without changing its URL or attribution here.
    if sha256(data).hexdigest() != photo.digest:
        raise ValueError
    return _src(data)


@router.post("/preview")
async def preview(selection: Preview, request: Request):
    photo = next((p for p in selection.matches() if p.digest == selection.digest), None)
    if photo is None:
        raise HTTPException(404, "暂无已核实的实景照片。")
    async with _photo_request():
        if await request.is_disconnected():
            return None
        return await _reviewed(photo)


def _text(value):
    if isinstance(value, dict):  # Commons can return several translations per field.
        value = next((value[k] for k in ("zh-hans", "zh-cn", "zh", "zh-hant", "en") if k in value), "")
    return " ".join(unescape(re.sub(r"<[^<>]*>", "", value)).replace("\u200b", "").split())


async def _pages(url, **params):
    data = await _fetch(url, {"action": "query", "format": "json", "formatversion": 2, **params})
    payload = json.loads(data)
    if not isinstance(payload, dict) or "error" in payload or "errors" in payload:
        raise ValueError
    query = payload.get("query", {})
    if not isinstance(query, dict) or not isinstance(query.get("pages", []), list):
        raise ValueError
    return query.get("pages", [])


def _in_city(summary, city):
    # Consume the province before matching the city, even when they share a name.
    region = r"(?:中华人民共和国|中国)?\s*(?:[^\W\d_省市区县]{2,8}\s*(?:省|自治区))?\s*"
    location = re.search(r"(?:位于|地处|[坐座]落[在于]?)\s*(?:现?今\s*)?" + region, summary)
    city = re.escape(city)
    if not location:
        return re.search(rf"[是为]{region}{city}市(?!附近)", summary) is not None
    return re.match(rf"{city}(?![区县]|[东西南北中]?(?:[路街巷弄]|大街|大道|胡同)|市?附近)", summary[location.end():]) is not None


def _matches(page, place, titles):
    """Keep the full venue name (including branch) and verify the article's location locally."""
    summary = page.get("extract")
    if (page["ns"] != 0 or page["title"] not in titles or "missing" in page
            or "disambiguation" in page.get("pageprops", {})
            or not isinstance(summary, str) or not _in_city(summary, place.city_name)):
        return False
    point, = page["coordinates"]
    lat, lon = point["lat"], point["lon"]
    if (point.get("globe", "earth") != "earth" or not point.get("primary", True)
            or type(lat) not in (int, float) or type(lon) not in (int, float)
            or not (-90 <= lat <= 90 and -180 <= lon <= 180)):
        return False
    metres = 111_195 * hypot(lat - place.latitude, (lon - place.longitude) * cos(radians(place.latitude)))
    return metres <= MAX_DISTANCE_METRES


async def _main_image(place):
    city, name = place.city_name, place.name
    titles = (name, city + name, f"{name} ({city})")
    pages = await _pages(WIKIPEDIA, titles="|".join(titles), converttitles=1, variant="zh-cn",
                         prop="pageimages|coordinates|pageprops|extracts", piprop="name", pilimit=3,
                         ppprop="disambiguation", exintro=1, explaintext=1, exchars=450, exlimit=3)
    matches = []
    for page in pages:
        try:
            if _matches(page, place, titles):
                matches.append(page.get("pageimage"))
        except (KeyError, AttributeError, TypeError, ValueError):
            continue
    if len(matches) == 1 and isinstance(matches[0], str):
        filename = matches[0].replace(" ", "_")
        if re.fullmatch(r"[^/\\?#%:|\x00-\x1f]{1,250}\.jpe?g", filename, re.I):
            return filename


def _work(page, filename, place):
    if page["ns"] != 6 or page["title"].replace(" ", "_") != "File:" + filename:
        return None
    info, = page["imageinfo"]
    metadata = info["extmetadata"]
    description = _text(metadata.get("ImageDescription", {}).get("value", ""))
    if (info["mime"] != "image/jpeg" or info["thumbmime"] != "image/jpeg"
            or re.search(r"标志|标识|示意图|地图|平面图|logo|diagram|\bmap\b", filename.replace("_", " ") + " " + description, re.I)):
        return None
    author = _text(metadata["Artist"]["value"])
    license_name = metadata["LicenseShortName"]["value"]
    if license_name == "CC0":  # Commons omits the version in the label. Verify it against the URL below.
        license_name = "CC0 1.0"
    license_url = ONLINE_LICENSES.get(license_name)
    if (not license_url or not author or len(author) > 200 or not author.isprintable()
            or author.casefold() in ("unknown", "unknown author", "未知")):
        return None
    canonical = license_url.removesuffix("deed.en")
    # Some Commons records still identify the same license with an old HTTP link.
    reported = metadata["LicenseUrl"]["value"].replace("http://", "https://", 1)
    if reported not in (license_url, canonical, canonical.rstrip("/")):
        return None

    # Bind the work, original and thumbnail to the same file. Drop tracking parameters.
    original, source, thumb = (urlsplit(info[k]) for k in ("url", "descriptionurl", "thumburl"))
    folder = re.fullmatch(r"/wikipedia/commons/([a-f0-9]/[a-f0-9]{2})/([^/]+)", unquote(original.path))
    if (original.scheme != "https" or original.netloc != "upload.wikimedia.org" or not folder or folder[2] != filename
            or source.scheme != "https" or source.netloc != "commons.wikimedia.org"
            or unquote(source.path) != "/wiki/File:" + filename
            or thumb.scheme != "https" or thumb.netloc not in ("thumb.wikimedia.org", "upload.wikimedia.org")):
        return None
    path = f"/wikipedia/commons/thumb/{folder[1]}/{filename}/{THUMBNAIL_WIDTH}px-{filename}"
    if unquote(thumb.path) != path:
        return None
    photo = {"caption": f"{place.city_name} · {place.name}", "author": author, "license": license_name,
             "license_url": license_url, "source_url": _source_url(filename)}
    return f"https://{thumb.netloc}{quote(path)}", photo


async def _lookup(place, request):
    filename = await _main_image(place)
    if not filename or await request.is_disconnected():
        return None
    pages = await _pages(COMMONS, titles="File:" + filename, prop="imageinfo",
                         iiprop="url|size|mime|thumbmime|extmetadata", iiurlwidth=THUMBNAIL_WIDTH, iiextmetadatamultilang=1,
                         iiextmetadatafilter="Artist|LicenseShortName|LicenseUrl|ImageDescription")
    for page in pages:
        try:
            if match := _work(page, filename, place):
                return match
        except (KeyError, AttributeError, TypeError, ValueError):
            continue


@router.post("/search")
async def search(place: PhotoSearch, request: Request):
    async with _photo_request():
        if await request.is_disconnected():
            return None
        if reviewed := place.matches():
            return {"photo": _credit(reviewed[0]), "src": await _reviewed(reviewed[0])}
        match = await _lookup(place, request)
        if not match or await request.is_disconnected():
            return None
        url, photo = match
        data = await _fetch(url)
        with Image.open(BytesIO(data), formats=["JPEG"]) as image:
            if image.width != THUMBNAIL_WIDTH or image.height > 4096:
                raise ValueError
            image.load()
        photo.update(digest=sha256(data).hexdigest(), retrieved_on=date.today().isoformat())
        return {"photo": photo, "src": _src(data)}
