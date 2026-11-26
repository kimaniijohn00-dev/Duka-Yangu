"""Origin-gate tests over the real ASGI app, in-process (no server).

Every state-changing POST endpoint is exercised through Starlette's
TestClient (httpx ASGI transport: the request travels the full
middleware -> routing -> dependency -> handler stack of appmod.app,
with no listening socket and no uvicorn). For each endpoint: NO Origin
header (and no Referer), a foreign Origin, and an Origin of "null" must
return 403, and the rejected requests must leave usage_counters and the
database byte-identical in counts. The correct Origin must pass the
gate (downstream status asserted per endpoint). A same-site Referer
with no Origin is the one documented fallback and must pass.

The session cookie is passed explicitly (the app sets Secure cookies
outside development mode, so a cookie jar over http would drop it).
"""
import pytest
from fastapi.testclient import TestClient

import app as appmod
import db
from services import auth as authmod

ORIGIN = "http://testserver"
EVIL = "https://evil.example"
PHONE = "0711111111"
PIN = "482917"


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "origin-asgi.db")
    db.init_db()
    monkeypatch.setenv("DUKA_SESSION_SECRET", "test-secret-origin-asgi")
    monkeypatch.setenv("DUKA_INVITE_CODE", "test-invite-origin-asgi")
    monkeypatch.delenv("DUKA_ENV", raising=False)
    monkeypatch.delenv("DUKA_ALLOWED_ORIGINS", raising=False)
    authmod._ip_hits.clear()
    appmod._rate_limit_hits.clear()
    appmod._api_rate_limit_hits.clear()
    monkeypatch.setattr(
        appmod, "parse_entry",
        lambda text: {"type": "sale", "item": "sugar", "quantity": 1,
                      "unit": "pcs", "amount_kes": 500, "counterparty": None},
    )
    monkeypatch.setattr(
        appmod, "transcribe_audio", lambda data, name: "sold sugar")
    client = TestClient(appmod.app, base_url="http://testserver")
    resp = client.post(
        "/api/auth/register",
        json={"phone": PHONE, "pin": PIN, "shop_name": "Amina's Duka",
              "invite_code": "test-invite-origin-asgi"},
        headers={"Origin": ORIGIN},
    )
    assert resp.status_code == 200, resp.text
    cookie = resp.headers["set-cookie"].split(";")[0]
    shop_id = resp.json()["shop_id"]
    return {"client": client, "cookie": cookie, "shop_id": shop_id}


def snapshot():
    with db.get_connection() as conn:
        return (
            conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM shops").fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM users").fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM passports").fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM audit_log").fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM login_attempts").fetchone()[0],
            conn.execute(
                "SELECT COALESCE(SUM(count), 0) FROM usage_counters"
            ).fetchone()[0],
        )


def headers(cookie=None, origin="missing", referer=None):
    out = {}
    if cookie is not None:
        out["Cookie"] = cookie
    if origin not in (None, "missing"):
        out["Origin"] = origin
    if referer is not None:
        out["Referer"] = referer
    return out


BAD = ["missing", EVIL, "null"]


def post(env, path, origin, **kwargs):
    return env["client"].post(
        path, headers=headers(env["cookie"], origin), **kwargs)


def seed_draft(shop_id):
    with db.get_connection() as conn:
        cur = conn.execute(
            """INSERT INTO transactions
               (shop_id, type, item, quantity, unit, amount_kes,
                counterparty, raw_text, source, confirmed,
                occurred_at, created_at)
               VALUES (?, 'sale', 'sugar', 1, 'pcs', 500, NULL,
                       'origin probe', 'smoke', 0, '2026-03-01', '2026-03-01')""",
            (shop_id,),
        )
        return cur.lastrowid


def assert_rejected(env, path, **kwargs):
    before = snapshot()
    for bad in BAD:
        resp = post(env, path, bad, **kwargs)
        assert resp.status_code == 403, (path, bad, resp.status_code, resp.text)
    assert snapshot() == before


def test_asgi_entry_origin(env):
    assert_rejected(env, "/api/entry", json={"text": "sold sugar"})
    foreign_referer = env["client"].post(
        "/api/entry", json={"text": "sold sugar"},
        headers=headers(env["cookie"], "missing",
                        referer="https://evil.example/page"))
    assert foreign_referer.status_code == 403
    ok = post(env, "/api/entry", ORIGIN, json={"text": "sold sugar"})
    assert ok.status_code == 200, ok.text
    assert ok.json()["shop_id"] == env["shop_id"]
    via_referer = env["client"].post(
        "/api/entry", json={"text": "sold sugar"},
        headers=headers(env["cookie"], "missing",
                        referer="http://testserver/entries"))
    assert via_referer.status_code == 200, via_referer.text


def test_asgi_confirm_origin(env):
    draft = seed_draft(env["shop_id"])
    assert_rejected(env, "/api/transactions/confirm", json={"id": draft})
    with db.get_connection() as conn:
        assert conn.execute(
            "SELECT confirmed FROM transactions WHERE id = ?", (draft,)
        ).fetchone()[0] == 0
    ok = post(env, "/api/transactions/confirm", ORIGIN, json={"id": draft})
    assert ok.status_code == 200, ok.text
    assert ok.json()["confirmed"] == 1


def test_asgi_transcribe_origin(env):
    files = {"audio": ("clip.wav", b"not-a-real-wav", "audio/wav")}
    assert_rejected(env, "/api/transcribe", files=files)
    ok = post(env, "/api/transcribe", ORIGIN,
              files={"audio": ("clip.wav", b"not-a-real-wav", "audio/wav")})
    assert ok.status_code == 200, ok.text
    assert ok.json() == {"text": "sold sugar"}


def test_asgi_passport_create_origin(env):
    body = {"lender_name": "Equity", "expires_in_days": 7}
    assert_rejected(env, "/api/passports", json=body)
    ok = post(env, "/api/passports", ORIGIN, json=body)
    assert ok.status_code == 200, ok.text
    assert ok.json()["share_path"] == f"/p/{ok.json()['token']}"


def test_asgi_passport_revoke_origin(env):
    created = post(env, "/api/passports", ORIGIN,
                   json={"lender_name": "KCB", "expires_in_days": 7})
    assert created.status_code == 200, created.text
    pid = created.json()["id"]
    assert_rejected(env, f"/api/passports/{pid}/revoke")
    with db.get_connection() as conn:
        assert conn.execute(
            "SELECT revoked_at FROM passports WHERE id = ?", (pid,)
        ).fetchone()[0] is None
    ok = post(env, f"/api/passports/{pid}/revoke", ORIGIN)
    assert ok.status_code == 200, ok.text
    assert ok.json()["status"] == "revoked"


def test_asgi_register_origin(env):
    before = snapshot()
    for i, bad in enumerate(BAD):
        resp = env["client"].post(
            "/api/auth/register",
            json={"phone": f"073333330{i}", "pin": "295184",
                  "shop_name": "C Duka", "invite_code": "test-invite-origin-asgi"},
            headers=headers(None, bad))
        assert resp.status_code == 403, (bad, resp.status_code, resp.text)
    assert snapshot() == before
    ok = env["client"].post(
        "/api/auth/register",
        json={"phone": "0744444444", "pin": "519384", "shop_name": "E Duka",
              "invite_code": "test-invite-origin-asgi"},
        headers=headers(None, ORIGIN))
    assert ok.status_code == 200, ok.text
    assert ok.json()["shop_name"] == "E Duka"


def test_asgi_login_origin(env):
    before = snapshot()
    for bad in BAD:
        resp = env["client"].post(
            "/api/auth/login", json={"phone": PHONE, "pin": PIN},
            headers=headers(None, bad))
        assert resp.status_code == 403, (bad, resp.status_code, resp.text)
    assert snapshot() == before
    ok = env["client"].post(
        "/api/auth/login", json={"phone": PHONE, "pin": PIN},
        headers=headers(None, ORIGIN))
    assert ok.status_code == 200, ok.text
    assert ok.json()["shop_id"] == env["shop_id"]


def test_asgi_logout_origin(env):
    login = env["client"].post(
        "/api/auth/login", json={"phone": PHONE, "pin": PIN},
        headers=headers(None, ORIGIN))
    assert login.status_code == 200, login.text
    cookie = login.headers["set-cookie"].split(";")[0]
    live = dict(env, cookie=cookie)
    before = snapshot()
    for bad in BAD:
        resp = live["client"].post(
            "/api/auth/logout", headers=headers(cookie, bad))
        assert resp.status_code == 403, (bad, resp.status_code, resp.text)
    assert snapshot() == before
    me = env["client"].get("/api/auth/me", headers={"Cookie": cookie})
    assert me.status_code == 200, me.text
    ok = env["client"].post(
        "/api/auth/logout", headers=headers(cookie, ORIGIN))
    assert ok.status_code == 200, ok.text
    me = env["client"].get("/api/auth/me", headers={"Cookie": cookie})
    assert me.status_code == 401
