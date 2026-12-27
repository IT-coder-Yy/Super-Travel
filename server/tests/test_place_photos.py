"""Static photo matching and isolated thumbnail transport. No external requests."""
from base64 import b64encode
from dataclasses import replace
from hashlib import sha256
from urllib.parse import urlsplit

from fastapi.testclient import TestClient
import httpx
import pytest

from supertravel_server import place_photos as photos
from .test_trip_api import app, AUTH, create

QUERY = "/api/place-photos/query"
PREVIEW = "/api/place-photos/preview"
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
                                           *(replace(work, digest=str(i)) for i in range(4))))
    assert [p.digest for p in photos.PhotoPlace(**SHOP).matches()] == ["0", "1", "2"]
    for patch in ({"name": "四灶儿·地道杭帮菜(西湖景区·吴山广场店)"}, {"place_id": "amap:B0G0AZTG34"}):
        assert not photos.PhotoPlace(**{**SHOP, **patch}).matches()


@pytest.mark.parametrize("scenario", ["ok", "timeout", "offline", "redirect", "refused", "oversized", "replaced", "wrong_type"])
def test_single_thumbnail_never_forwards_user_fields_or_changes_a_trip(app, transport, monkeypatch, scenario):
    sample = b"fixture bytes; browser decoding tested separately"
    item = replace(photos.PhotoPlace(**TEMPLE).matches()[0], digest=sha256(sample).hexdigest())
    monkeypatch.setitem(photos.PHOTOS, ("杭州", TEMPLE["place_id"], TEMPLE["name"]), (item,))

    def respond(request):
        if scenario == "timeout":
            raise httpx.ReadTimeout("slow")
        if scenario == "offline":
            raise httpx.ConnectError("offline")
        if scenario == "redirect":
            return httpx.Response(302, headers={"location": "https://other.invalid/image.jpg"})
        body = {"oversized": b"x" * 2097153, "replaced": b"another file"}.get(scenario, sample)
        return httpx.Response(403 if scenario == "refused" else 200, content=body,
                              headers={"content-type": "text/html" if scenario == "wrong_type" else "image/jpeg"})

    calls = transport(respond)
    with TestClient(app) as client:
        before = create(client)
        payload = {**TEMPLE, "digest": item.digest}
        assert client.post(PREVIEW, json=payload).status_code == 401
        assert client.post(PREVIEW, headers=AUTH, json={**payload, "url": "https://other.invalid"}).status_code == 422
        response = client.post(PREVIEW, headers=AUTH, json=payload)
        request, = calls
        assert request.method == "GET" and str(request.url) == item.thumbnail
        url = urlsplit(str(request.url))
        assert url.scheme == "https" and url.netloc == "thumb.wikimedia.org" and not url.query
        assert not request.content and not set(request.headers).intersection({"cookie", "referer", "authorization", "origin"})
        assert client.get("/api/conversations/" + before["id"], headers=AUTH).json() == before
        if scenario == "ok":
            assert response.json() == "data:image/jpeg;base64," + b64encode(sample).decode()
        else:
            assert response.status_code == 502
