"""Reviewed and online place photos with isolated HTTP transport."""
import asyncio
from base64 import b64encode
from dataclasses import replace
from datetime import date
from hashlib import sha256
from io import BytesIO
from unittest.mock import Mock
from urllib.parse import urlsplit

from fastapi import Request
from fastapi.testclient import TestClient
import httpx
from PIL import Image
import pytest

from supertravel_server import place_photos as photos
from .test_trip_api import app, AUTH, create

QUERY = "/api/place-photos/query"
PREVIEW = "/api/place-photos/preview"
SEARCH = "/api/place-photos/search"
TEMPLE = {"city": "杭州市", "provider": "amap", "place_id": "amap:B023B02842", "name": "灵隐寺"}
SHOP = {"city": "杭州", "provider": "amap", "place_id": "amap:B0I67ANJ5X", "name": "四灶儿·地道杭帮菜(湖墅南路店)"}


@pytest.fixture
def transport(monkeypatch):
    requests = []
    original = httpx.AsyncClient

    def install(handler):
        def record(request):
            requests.append(request)
            return handler(request)

        def client(**kwargs):
            assert not kwargs["trust_env"] and not kwargs["follow_redirects"]
            return original(transport=httpx.MockTransport(record), **kwargs)
        monkeypatch.setattr(httpx, "AsyncClient", client)
        return requests

    install(lambda _: pytest.fail("Unexpected remote request"))
    return install


def test_reviewed_photos_are_local_and_bound_to_city_provider_and_exact_place(app, transport):
    with TestClient(app) as client:
        assert client.post(QUERY, json=TEMPLE).status_code == 401
        for city, uid, name, count in [("杭州", "B023B02842", "灵隐寺", 1), ("杭州", "B023B1BGM6", "拱宸桥", 1),
                                       ("成都", "B001C07VJ2", "武侯祠", 1), ("成都", "B001C8SBM0", "杜甫草堂", 2)]:
            place = dict(TEMPLE, city=city, place_id="amap:" + uid, name=name)
            rows = client.post(QUERY, json=place, headers=AUTH).json()
            assert len({item["digest"] for item in rows}) == len(rows) == count
            for row in rows:
                assert row["caption"] and row["checked_on"] and row["author"]
                assert row["source_url"].startswith("https://commons.wikimedia.org/wiki/File:")
                assert row["license_url"] == photos.LICENSES[row["license"]]
                assert "thumbnail" not in row
        for patch in ({"city": "成都"}, {"provider": "baidu"}, {"place_id": "amap:unknown"}, {"name": "灵隐寺售票处"}):
            assert client.post(QUERY, json={**TEMPLE, **patch}, headers=AUTH).json() == []
        assert client.post(QUERY, headers=AUTH, json={**TEMPLE, "url": "https://invalid.example"}).status_code == 422
        assert client.post(PREVIEW, headers=AUTH, json={**TEMPLE, "digest": rows[0]["digest"]}).status_code == 404


def test_branch_isolation_unverified_license_and_three_photo_limit(monkeypatch):
    work = photos.PhotoPlace(**TEMPLE).matches()[0]
    key = ("杭州", SHOP["place_id"], SHOP["name"])
    monkeypatch.setitem(photos.PHOTOS, key, (replace(work, license="未知"), replace(work, checked_on=""),
                                           replace(work, license="CC BY-SA 3.0"),  # online only
                                           *(replace(work, digest=str(i)) for i in range(4))))
    assert [p.digest for p in photos.PhotoPlace(**SHOP).matches()] == ["0", "1", "2"]
    for patch in ({"name": "四灶儿·地道杭帮菜(西湖景区·吴山广场店)"}, {"place_id": "amap:B0G0AZTG34"}):
        assert not photos.PhotoPlace(**{**SHOP, **patch}).matches()


def jpeg(color="white"):
    data = BytesIO()
    Image.new("RGB", (960, 640), color).save(data, format="JPEG")
    return data.getvalue()


@pytest.mark.parametrize("path", [PREVIEW, SEARCH])
@pytest.mark.parametrize("scenario", ["ok", "timeout", "offline", "redirect", "refused", "oversized", "replaced", "wrong_type"])
def test_reviewed_photo_only_fetches_its_thumbnail_and_never_changes_a_trip(app, transport, monkeypatch, scenario, path):
    sample = jpeg()
    item = replace(photos.PhotoPlace(**TEMPLE).matches()[0], digest=sha256(sample).hexdigest())
    monkeypatch.setitem(photos.PHOTOS, ("杭州", TEMPLE["place_id"], TEMPLE["name"]), (item,))

    def respond(request):
        if scenario == "timeout":
            raise httpx.ReadTimeout("slow")
        if scenario == "offline":
            raise httpx.ConnectError("offline")
        if scenario == "redirect":
            return httpx.Response(302, headers={"location": "https://other.invalid/image.jpg"})
        body = {"oversized": b"x" * 2097153, "replaced": jpeg("black")}.get(scenario, sample)
        return httpx.Response(403 if scenario == "refused" else 200, content=body,
                              headers={"content-type": "text/html" if scenario == "wrong_type" else "image/jpeg"})

    calls = transport(respond)
    with TestClient(app) as client:
        before = create(client)
        selection = ({"digest": item.digest} if path == PREVIEW else
                     {"latitude": 30.24, "longitude": 120.10, "coordinateSystem": "wgs84"})
        payload = {**TEMPLE, **selection}
        assert client.post(path, json=payload).status_code == 401
        assert client.post(path, headers=AUTH, json={**payload, "url": "https://other.invalid"}).status_code == 422
        response = client.post(path, headers=AUTH, json=payload)
        request, = calls
        assert request.method == "GET" and str(request.url) == item.thumbnail
        url = urlsplit(str(request.url))
        assert url.scheme == "https" and url.netloc == "thumb.wikimedia.org" and not url.query
        assert not request.content and not set(request.headers).intersection({"cookie", "referer", "authorization", "origin"})
        assert client.get("/api/conversations/" + before["id"], headers=AUTH).json() == before
        if scenario == "ok":
            src = "data:image/jpeg;base64," + b64encode(sample).decode()
            reviewed, = client.post(QUERY, json=TEMPLE, headers=AUTH).json()
            assert response.json() == (src if path == PREVIEW else {"src": src, "photo": reviewed})
        else:
            assert response.status_code == 502


PAGODA = {"city": "西安市", "provider": "baidu", "place_id": "baidu:private-id", "name": "大雁塔",
          "latitude": 34.219769, "longitude": 108.959336, "coordinateSystem": "wgs84"}
BRANCH = {**SHOP, "latitude": 30.285847, "longitude": 120.148185, "coordinateSystem": "wgs84"}
ARTICLE = {"ns": 0, "pageid": 1, "title": "大雁塔", "extract": "大雁塔位于陕西省西安市。", "pageimage": "Pagoda.jpg",
           "coordinates": [{"lat": 34.21977, "lon": 108.95934, "primary": True, "globe": "earth"}]}
SOURCE = "https://commons.wikimedia.org/wiki/File:Pagoda.jpg"
THUMB = "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Pagoda.jpg/960px-Pagoda.jpg"
CREDIT = {"Artist": {"value": "<b>摄影师甲</b>"}, "LicenseShortName": {"value": "CC BY-SA 4.0"},
          "LicenseUrl": {"value": "https://creativecommons.org/licenses/by-sa/4.0"}}


def pages(*items):
    return httpx.Response(200, json={"query": {"pages": items}},
                          headers={"Set-Cookie": "tracking=1; Domain=.wikimedia.org; Path=/"})


def commons(filename="Pagoda.jpg", **patch):
    info = {"url": f"https://upload.wikimedia.org/wikipedia/commons/a/ab/{filename}?utm_content=original",
            "descriptionurl": SOURCE.replace("Pagoda.jpg", filename),
            "thumburl": THUMB.replace("Pagoda.jpg", filename) + "?utm_content=thumbnail",
            "mime": "image/jpeg", "thumbmime": "image/jpeg", "width": 1920, "height": 1280,
            "thumbwidth": 960, "thumbheight": 640, "extmetadata": CREDIT, **patch}
    return pages({"ns": 6, "title": "File:" + filename, "imageinfo": [info]})


def lookup(app, transport, *replies, target=PAGODA):
    calls = transport(Mock(side_effect=replies))
    with TestClient(app) as client:
        result = client.post(SEARCH, json=target, headers=AUTH)
    assert len(calls) == len(replies)
    return result, calls


@pytest.mark.parametrize(("host", "license_name", "license_url"), [
    ("thumb", "CC BY-SA 3.0", "http://creativecommons.org/licenses/by-sa/3.0/"),
    ("thumb", "CC BY-SA 4.0", "https://creativecommons.org/licenses/by-sa/4.0"),
    ("upload", "CC0 1.0", "https://creativecommons.org/publicdomain/zero/1.0/"),
    ("thumb", "CC0", "http://creativecommons.org/publicdomain/zero/1.0/deed.en"),
])
def test_exact_article_leads_to_one_credited_thumbnail_without_private_fields(app, transport, host, license_name, license_url):
    credit = {**CREDIT, "LicenseShortName": {"value": license_name}, "LicenseUrl": {"value": license_url}}
    thumbnail = THUMB.replace("upload.", host + ".")
    file = commons(thumburl=thumbnail + "?utm_content=thumbnail", extmetadata=credit)
    data = jpeg()
    image = httpx.Response(200, content=data, headers={"Content-Type": "image/jpeg"})
    candidates = pages({**ARTICLE, "title": "大雁塔站", "pageid": 2, "pageimage": "Station.jpg"},
                       {"ns": 0, "title": "西安大雁塔", "missing": True}, ARTICLE)
    result, calls = lookup(app, transport, candidates, file, image)
    assert result.status_code == 200
    photo = result.json()["photo"]
    assert "大雁塔" in photo.pop("caption")
    assert date.fromisoformat(photo.pop("retrieved_on"))
    canonical = license_url.replace("http:", "https:").removesuffix("deed.en").rstrip("/") + "/deed.en"
    expected = "CC0 1.0" if license_name == "CC0" else license_name
    assert photo == {"author": "摄影师甲", "license": expected, "license_url": canonical,
                     "source_url": SOURCE, "digest": sha256(data).hexdigest()}
    assert result.json()["src"] == "data:image/jpeg;base64," + b64encode(data).decode()
    article, work, thumb = calls
    assert str(article.url).split("?")[0] == "https://zh.wikipedia.org/w/api.php"
    assert article.url.params["titles"] == "大雁塔|西安大雁塔|大雁塔 (西安)"
    assert set(article.url.params["prop"].split("|")) == {"pageimages", "coordinates", "pageprops", "extracts"}
    assert str(work.url).split("?")[0] == "https://commons.wikimedia.org/w/api.php"
    assert work.url.params["titles"] == "File:Pagoda.jpg" and work.url.params["prop"] == "imageinfo"
    assert work.url.params["iiurlwidth"] == "960" and str(thumb.url) == thumbnail
    for request in calls:
        assert request.method == "GET" and not request.content
        assert not set(request.headers).intersection({"cookie", "referer", "authorization", "origin"})
        sent = str(request.url) + str(request.headers)
        assert all(str(PAGODA[k]) not in sent for k in ("latitude", "longitude", "provider", "place_id", "coordinateSystem"))


def test_invalid_search_never_makes_remote_requests(app, transport):
    with TestClient(app) as client:
        for patch in ({"city": ""}, {"city": "城" * 61}, {"name": " "}, {"name": "地" * 201},
                      {"city": "杭州市测试路123号"}, {"city": "杭州市西湖区龙井路"}, {"city": "杭州文三路一百号"},
                      {"city": "杭州文三路一百号二楼"}, {"city": "123 Main Street"}, {"name": "123 Main Street"},
                      {"city": "杭州文二路东段"}, {"city": "Hangzhou Test Road"}, {"name": "221B Baker Street"},
                      {"city": "北京西城区测试胡同八十八"}, {"city": "北京西城区测试胡同"}, {"city": "北京测试村八十八"},
                      {"name": "北京西城区测试胡同八十八"}, {"name": "测试胡同甲 八十八"}, {"name": "测试胡同８８"},
                      {"name": "测试胡 同88"}, {"name": "测试衚衕十八"}, {"name": "测试街道八十八"},
                      {"name": "测试路十八巷"}, {"name": "三街两巷八十八"}, {"name": "测试村八十八"},
                      {"name": "测试街一巷A座301"}, {"name": "测试街一巷东门"}, {"name": "三街两巷A座301"},
                      {"city": "测试花园A座三零一东门"}, {"name": "测试花园A座三零一东门"},
                      {"name": "测试胡同 B 座 ３０１"}, {"name": "测试小区乙栋三〇一"},
                      {"name": "太行一号旅游公路88号"}, {"name": "太行一号旅游公路A座301"},
                      {"name": "测试路八十八东门"}, {"name": "测试胡同一号院"}, {"name": "三街两巷八号"},
                      {"name": "测试路１２３号"}, {"name": "龙井路 88"}, {"name": "杭州市测试路一二三"},
                      {"city": "https://example.invalid"}, {"name": "大雁塔|其他"}, {"name": "大雁塔 intitle:其他"},
                      {"place_id": "baidu:"}, {"provider": "amap"}, {"latitude": 86}, {"longitude": -181},
                      {"coordinateSystem": "gcj02"}, {"address": "不能外发"}):
            assert client.post(SEARCH, json={**PAGODA, **patch}, headers=AUTH).status_code == 422, patch


@pytest.mark.parametrize("name", ["A&B 美术馆", "M＆M's 世界", "798艺术区", "三坊七巷", "中山路步行街",
                                  "太行1号旅游公路（晋城段）", "兵马俑一号坑", "三街两巷",
                                  "三街两巷历史文化街区", "秦始皇兵马俑2号坑", "史家胡同博物馆"])
def test_punctuation_and_numbers_in_names_stay_in_the_title_parameter(app, transport, name):
    result, calls = lookup(app, transport, pages(), target={**PAGODA, "name": name})
    assert result.status_code == 200 and result.json() is None
    assert calls[0].url.params["titles"] == f"{name}|西安{name}|{name} (西安)"


@pytest.mark.parametrize("candidates", [
    [], [{**ARTICLE, "pageimage": ""}], [{**ARTICLE, "pageimage": "Pagoda.svg"}],
    [{**ARTICLE, "coordinates": []}], [{**ARTICLE, "coordinates": [{"lat": 34.225, "lon": 108.95934}]}],
    [{**ARTICLE, "pageprops": {"disambiguation": ""}}], [{**ARTICLE, "title": "大雁塔站"}],
    [ARTICLE, {**ARTICLE, "title": "大雁塔 (西安)", "pageid": 2, "pageimage": "Other.jpg"}],
])
def test_no_unique_geolocated_article_with_jpeg_stops_before_commons(app, transport, candidates):
    result, _ = lookup(app, transport, pages(*candidates))
    assert result.status_code == 200 and result.json() is None


@pytest.mark.parametrize(("target", "title", "summary"), [
    (BRANCH, "四灶儿·地道杭帮菜", "位于杭州市。"), (BRANCH, "四灶儿·地道杭帮菜(西湖景区·吴山广场店)", "位于杭州市。"),
    ({**PAGODA, "city": "北京", "name": "故宫博物院", "latitude": 39.915556, "longitude": 116.390833}, "故宫博物院", "位于沈阳市。"),
    ({**PAGODA, "city": "北京市", "name": "北京路"}, "北京路", "位于廊坊市的北京路"),
    ({**PAGODA, "city": "北京", "name": "广场"}, "广场", "广场位于北京路与新华街交口。"),
    ({**PAGODA, "city": "北京", "name": "广场"}, "广场", "广场位于北京东路。"),
    ({**PAGODA, "city": "北京", "name": "广场"}, "广场", "广场位于河北省廊坊市，邻近北京市。"),
    ({**PAGODA, "city": "吉林市", "name": "人民广场"}, "人民广场", "位于吉林省长春市。"),
    ({**PAGODA, "city": "吉林", "name": "人民广场"}, "人民广场", "位于现今中国吉林省长春市，邻近吉林市。"),
    ({**PAGODA, "city": "吉林", "name": "人民广场"}, "人民广场", "位于吉林 省长春市。"),
    ({**PAGODA, "city": "朝阳市", "name": "公园"}, "公园", "位于朝阳区。"),
])
def test_nearby_coordinates_cannot_override_wrong_city_or_branch(app, transport, target, title, summary):
    other = {**ARTICLE, "title": title, "extract": summary,
             "coordinates": [{"lat": target["latitude"], "lon": target["longitude"]}]}
    result, calls = lookup(app, transport, pages(other), target=target)
    assert all(target["name"] in title for title in calls[0].url.params["titles"].split("|"))
    assert result.status_code == 200 and result.json() is None


@pytest.mark.parametrize(("city", "name", "summary"), [
    ("南宁", "三街两巷", "三街两巷位于广西壮族自治区南宁市。"),
    ("西安", "秦始皇兵马俑一号坑", "一号坑位于陕西省西安市。"),
    ("北京市", "故宫博物院", "故宫博物院是位于中华人民共和国北京紫禁城内的博物馆。"),
    ("北京", "博物馆", "博物馆是中国重点文物保护单位，位于北京市东城区。"),
    ("广州", "北京路", "北京路是中国广东省广州市越秀区的一条街道。"),
    ("吉林市", "人民广场", "人民广场位于吉林省吉林市。"),
    ("长春市", "人民广场", "人民广场位于吉林省长春市。"),
    ("长春市", "公园", "公园位于吉林省长春市省政府附近。"),
    ("杭州", "雷峰塔", "雷峰塔位于今中华人民共和国浙江省杭州市西湖区。"),
    ("北京", "圆明园", "圆明园位于现今北京市海淀区。"),
    ("晋城", "太行一号旅游公路", "太行一号旅游公路位于山西省晋城市。"),
])
def test_article_location_accepts_city_with_or_without_suffix(app, transport, city, name, summary):
    article = {**ARTICLE, "title": name, "extract": summary}
    image = httpx.Response(200, content=jpeg(), headers={"Content-Type": "image/jpeg"})
    result, _ = lookup(app, transport, pages(article), commons(), image, target={**PAGODA, "city": city, "name": name})
    assert result.json()["photo"]["caption"] == f"{city.removesuffix('市')} · {name}"


@pytest.mark.parametrize("patch", [
    {"filename": "Other.jpg"}, {"extmetadata": {}}, {"extmetadata": {**CREDIT, "Artist": {"value": "<span></span>"}}},
    {"extmetadata": {**CREDIT, "Artist": {"value": "Unknown author"}}}, {"extmetadata": {**CREDIT, "LicenseUrl": {}}},
    {"extmetadata": {**CREDIT, "ImageDescription": {"value": "大雁塔位置示意图"}}},
    {"extmetadata": {**CREDIT, "LicenseShortName": {"value": "CC BY-SA 4.0 extra"}}},
    {"extmetadata": {**CREDIT, "LicenseUrl": {"value": "http://creativecommons.org/licenses/by-sa/3.0/"}}},
    {"mime": "image/svg+xml"}, {"descriptionurl": SOURCE + ".other.jpg"},
    {"thumburl": THUMB.replace("https:", "http:")}, {"thumburl": THUMB.replace(".org/", ".org.invalid/")},
    {"thumburl": THUMB.replace(".org/", ".org:8443/")}, {"thumburl": THUMB.replace("/thumb/", "/other/")},
    {"thumburl": THUMB.replace("Pagoda.jpg", "Other.jpg")},
])
def test_unverified_work_skips_thumbnail(app, transport, patch):
    result, _ = lookup(app, transport, pages(ARTICLE), commons(**patch))
    assert result.status_code == 200 and result.json() is None


@pytest.mark.parametrize("failure", ["timeout", "redirect", "busy", "oversized_metadata", "corrupt", "oversized_photo"])
def test_online_failure_stops_without_retry(app, transport, failure):
    if failure == "timeout":
        replies = [httpx.ReadTimeout("slow")]
    elif failure == "redirect":
        replies = [pages(ARTICLE), httpx.Response(302, headers={"location": THUMB})]
    elif failure == "busy":
        replies = [httpx.Response(200, json={"error": {"code": "maxlag"}})]
    elif failure == "oversized_metadata":
        replies = [pages({**ARTICLE, "padding": "x" * (512 * 1024)})]
    else:
        data = b"not a JPEG" if failure == "corrupt" else jpeg().ljust(2 * 1024 * 1024 + 1, b"\0")
        replies = [pages(ARTICLE), commons(), httpx.Response(200, content=data, headers={"Content-Type": "image/jpeg"})]
    result, _ = lookup(app, transport, *replies)
    assert result.status_code == 502


@pytest.mark.parametrize("after", [1, 2])
def test_disconnected_search_does_not_start_next_request(app, transport, monkeypatch, after):
    calls = transport(Mock(side_effect=[pages(ARTICLE), commons()]))

    async def disconnected(_):
        return len(calls) >= after

    monkeypatch.setattr(Request, "is_disconnected", disconnected)
    with TestClient(app) as client:
        client.post(SEARCH, json=PAGODA, headers=AUTH)
    assert len(calls) == after


def test_search_and_preview_share_two_slots_across_day_changes(app, monkeypatch):
    data = jpeg()
    photo = replace(photos.PhotoPlace(**TEMPLE).matches()[0], digest=sha256(data).hexdigest())
    monkeypatch.setitem(photos.PHOTOS, ("杭州", TEMPLE["place_id"], TEMPLE["name"]), (photo,))

    async def scenario():
        calls, busy, release = [], asyncio.Event(), asyncio.Event()

        async def fetch(url, params=None):
            calls.append(url)
            if len(calls) == 2:
                busy.set()
            await release.wait()
            return pages(ARTICLE).content if params else data

        async def disconnected(request):
            return request.headers.get("day") == "old" and busy.is_set()

        monkeypatch.setattr(photos, "_fetch", fetch)
        monkeypatch.setattr(Request, "is_disconnected", disconnected)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture", headers=AUTH) as client:
            old = asyncio.gather(*(client.post(SEARCH, json=PAGODA, headers={"day": "old"}) for _ in range(2)))
            await asyncio.wait_for(busy.wait(), timeout=2)
            current = asyncio.gather(client.post(SEARCH, json=BRANCH),
                                     client.post(PREVIEW, json={**TEMPLE, "digest": photo.digest}))
            await asyncio.sleep(0)  # Let both new requests reach the occupied slots.
            before_release = len(calls)
            release.set()
            results = await old + await current
            assert before_release == 2 and calls == [photos.WIKIPEDIA] * 3 + [photo.thumbnail]
            assert all(result.status_code == 200 for result in results)

    asyncio.run(scenario())
    asyncio.run(scenario())  # A later event loop must not inherit a bound semaphore.
