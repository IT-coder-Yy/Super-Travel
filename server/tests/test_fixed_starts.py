from copy import deepcopy
import asyncio

from fastapi.testclient import TestClient

from supertravel_server.app import create_app
from .test_candidate_agents import run_service, saved_conversation
from .test_candidates import fake_routes, insert, park, slots
from .test_trip_api import AUTH, app, save
from .test_trip_identity import submission
from .test_trip_mutations import document, move, post


def test_fixed_start_survives_application_restart_and_restore(app, tmp_path):
    with TestClient(app) as client:
        original = document(client)
        data = deepcopy(original["data"])
        stop = data["draft"][0]["activities"][1]
        stop["fixedStart"] = True
        marked = save(client, original, data).json()
        assert marked["data"] == data and marked["data"]["days"] == original["data"]["days"]
        assert save(client, original, data).status_code == 409
        for invalid in (None, 1, "false"):
            stop["fixedStart"] = invalid
            assert save(client, marked, data).status_code == 422
        applied = post(client, marked, "apply").json()
        assert applied["data"]["days"] == marked["data"]["draft"]

    with TestClient(create_app(tmp_path, "trip-api-fixture")) as client:
        assert client.get(f"/api/conversations/{applied['id']}", headers=AUTH).json() == applied
        data = deepcopy(applied["data"])
        data["draft"] = deepcopy(data["days"])
        data["draft"][0]["activities"][1]["fixedStart"] = False
        unlocked = save(client, applied, data).json()
        legacy = deepcopy(unlocked["data"])
        del legacy["days"][0]["activities"][1]["fixedStart"]
        del legacy["draft"][0]["activities"][1]["fixedStart"]
        legacy["draft"][0]["activities"][1]["description"] = "旧客户端的备注"
        saved = save(client, unlocked, legacy).json()
        assert saved["data"]["days"][0]["activities"][1]["fixedStart"] is True
        assert saved["data"]["draft"][0]["activities"][1]["fixedStart"] is False
        discarded = post(client, saved, "discard").json()
        restored = post(client, discarded, "restore").json()
        assert restored["data"]["days"] == original["data"]["days"]
        assert restored["data"]["favorites"] == original["data"]["favorites"]


def test_park_old_client_save_and_reinsert_keep_same_fixed_visit(app, monkeypatch):
    fake_routes(monkeypatch)
    with TestClient(app) as client:
        original = document(client, change=lambda data: data["days"][0]["activities"][1].update(fixedStart=True))
        parked = post(client, park(client, original), "apply").json()
        legacy = deepcopy(parked["data"])
        legacy["draftCandidates"] = deepcopy(legacy["candidates"])
        for candidate in (legacy["candidates"][0], legacy["draftCandidates"][0], legacy["previousTrip"]["days"][0]["activities"][1]):
            del candidate["fixedStart"]
        kept = save(client, parked, legacy).json()
        assert kept["data"]["candidates"][0]["fixedStart"] is True
        assert kept["data"]["draftCandidates"][0]["fixedStart"] is True
        assert kept["data"]["previousTrip"] == parked["data"]["previousTrip"]
        option = next(item for item in slots(client, kept).json()["options"] if item["position"] == 1)
        result = insert(client, kept, option, "11:00").json()
        visit = result["data"]["draft"][0]["activities"][1]
        assert visit["id"] == "b" and visit["fixedStart"] is True
        assert visit["cost"] == parked["data"]["candidates"][0]["cost"]
        moved = move(client, result).json()
        target = moved["data"]["draft"][1]["activities"][1]
        assert target["id"] == visit["id"] and target["fixedStart"] is True
        discarded = post(client, moved, "discard").json()
        assert post(client, discarded, "restore").json()["data"]["days"] == original["data"]["days"]


def test_chat_rebuild_preserves_user_fixed_start(app):
    identifier, trip, _ = saved_conversation(app)
    app.state.store.mutate(identifier, lambda data: data["days"][0]["activities"][0].update(fixedStart=True))
    planned = submission(trip, identifiers=True)
    planned["days"][0]["activities"][0]["description"] = "只改备注"
    planned["days"][0]["activities"][0]["replace_description"] = True

    async def chat():
        state, _ = await run_service(app, identifier, planned, content="只改第一项的备注")
        assert state["status"] == "completed", state
        await app.state.agents.stop()

    asyncio.run(chat())
    data = app.state.store.get(identifier).data
    visit = data["draft"][0]["activities"][0]
    assert visit["id"] == data["days"][0]["activities"][0]["id"]
    assert visit["fixedStart"] is True and visit["description"] == "只改备注"
