"""Match places locally and fetch only the requested, reviewed Commons thumbnail."""
import asyncio
from base64 import b64encode
from dataclasses import dataclass
from hashlib import sha256
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, HTTPException
import httpx

from supertravel_server.trips import StrictModel


router = APIRouter(prefix="/api/place-photos")
LICENSES = {
    "CC BY-SA 4.0": "https://creativecommons.org/licenses/by-sa/4.0/deed.en",
    "CC0 1.0": "https://creativecommons.org/publicdomain/zero/1.0/deed.en",
}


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
        return f"https://thumb.wikimedia.org/wikipedia/commons/thumb/{quote(self.path)}/960px-{quote(self.filename)}"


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

    def matches(self):
        if not self.place_id.startswith(self.provider + ":"):
            return []
        works = PHOTOS.get((self.city.removesuffix("市"), self.place_id, self.name), ())
        return [p for p in works if p.license in LICENSES and p.author and p.checked_on and p.digest][:3]


@router.post("/query")
def query(place: PhotoPlace):
    return [{"digest": p.digest, "caption": p.caption, "author": p.author, "checked_on": p.checked_on,
             "license": p.license, "license_url": LICENSES[p.license],
             "source_url": "https://commons.wikimedia.org/wiki/File:" + quote(p.filename, safe=",")}
            for p in place.matches()]


class Preview(PhotoPlace):
    digest: str


@router.post("/preview")
async def preview(selection: Preview):
    photo = next((p for p in selection.matches() if p.digest == selection.digest), None)
    if photo is None:
        raise HTTPException(404, "暂无已核实的实景照片。")
    # Fresh client: no caller headers, credentials, cookies, redirects or retries.
    headers = {"User-Agent": "SuperTravelDesktop/0.1 (landmark photo preview)", "Accept": "image/jpeg"}
    unavailable = HTTPException(502, "实景照片暂时不可用。")
    data = bytearray()
    try:
        async with asyncio.timeout(10), httpx.AsyncClient(trust_env=False, follow_redirects=False, headers=headers) as client:
            async with client.stream("GET", photo.thumbnail) as response:
                if response.status_code != 200 or response.headers.get("content-type", "").split(";")[0] != "image/jpeg":
                    raise unavailable
                async for chunk in response.aiter_bytes():
                    if len(data) + len(chunk) > 2 * 1024 * 1024:
                        raise unavailable
                    data.extend(chunk)
    except (httpx.HTTPError, TimeoutError):
        raise unavailable from None
    # A file on Commons can be replaced without changing its URL or attribution here.
    if sha256(data).hexdigest() != photo.digest:
        raise unavailable
    return "data:image/jpeg;base64," + b64encode(data).decode("ascii")
