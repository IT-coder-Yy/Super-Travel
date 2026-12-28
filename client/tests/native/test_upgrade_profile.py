"""Check the same v0.1.5 data used in the native installer rehearsals."""
import json
from pathlib import Path
import runpy

from fastapi.testclient import TestClient

from supertravel_server.app import create_app


def test_upgrade_keeps_draft_editable_and_legacy_preferences_inactive(tmp_path):
    upgrade = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/smoke-native-update.py"))
    snapshot = upgrade["make_profile"](tmp_path)
    config = next(path for path in snapshot if path.name == "desktop.json")
    root = Path(json.loads(snapshot[config])["dataDirectory"])
    saved = json.loads(next(data for path, data in snapshot.items() if path.parent.name == "conversations"))
    url = f"/api/conversations/{saved['id']}"
    headers = {"Authorization": "Bearer upgrade-test"}

    with TestClient(create_app(root, "upgrade-test"), headers=headers) as client:
        assert client.get(url).json() == saved
        assert client.get("/api/tools/settings").json()["baseUrl"] == "http://127.0.0.1:18080"
        profile = client.get("/api/travel-preferences").json()
        assert profile["revision"] == "missing"
        assert not profile["preferences"]["enabled"] and not profile["preferences"]["dietaryNotes"]
        upgrade["assert_profile"](snapshot)

        revision = {"expected_revision": saved["revision"]}
        exported = client.post(url + "/trip/export", json=revision).raise_for_status().json()
        assert "09:30" in exported["markdown"] and "10:15" not in exported["markdown"]
        applied = client.post(url + "/trip/apply", json=revision).raise_for_status().json()
        assert applied["data"]["days"] == saved["data"]["draft"]
        assert applied["data"]["previousTrip"]["days"] == saved["data"]["days"]

    with TestClient(create_app(root, "upgrade-test"), headers=headers) as client:
        assert client.get(url).json() == applied
        restored = client.post(url + "/trip/restore", json={"expected_revision": applied["revision"]}).raise_for_status().json()
        assert restored["data"]["days"] == saved["data"]["days"]
        assert restored["data"]["favorites"] == saved["data"]["favorites"]
        assert restored["data"]["messages"] == saved["data"]["messages"]
        assert not (root / "travel-profile.json").exists()
        for path, original in snapshot.items():
            if path.name.startswith("travel-preferences.json"):
                assert path.read_bytes() == original
