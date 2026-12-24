"""Quick self-check for Hyperion Shield Deck server."""
import json
import urllib.request

BASE = "http://127.0.0.1:8765"


def _get(path: str):
    with urllib.request.urlopen(BASE + path, timeout=5) as resp:
        assert resp.status == 200, f"{path} returned {resp.status}"
        return resp.read()


def main():
    html = _get("/").decode("utf-8")
    assert "Hyperion Shield Deck" in html
    assert "live_idle.js" in html and "starforge.js" in html and "desk_dungeon.js" in html and "ai_telemetry.js" in html
    for js in ("live_idle.js", "games/starforge.js", "games/desk_dungeon.js", "games/ai_telemetry.js"):
        assert len(_get(f"/static/{js}")) > 6_000, f"{js} unexpectedly small"
    for asset in ("nixie_bg.jpg", "ghibli_bg.jpg", "cyberpunk_bg.jpg", "wow_bg.jpg", "overwatch_bg.jpg", "warhammer_bg.jpg"):
        data = _get(f"/static/assets/{asset}")
        assert len(data) > 50_000, f"{asset} unexpectedly small"
    btn_html = _get("/buttons").decode("utf-8")
    assert "Stream Deck Button Editor" in btn_html
    deck_cfg = json.loads(_get("/api/deck/config").decode("utf-8"))
    assert "buttons" in deck_cfg and "bank_rules" in deck_cfg and "game_themes" in deck_cfg
    ai_tele = json.loads(_get("/api/ai_telemetry").decode("utf-8"))
    assert "gpus" in ai_tele and "ollama" in ai_tele and "ai_procs" in ai_tele
    state = json.loads(_get("/api/state").decode("utf-8"))
    ids = [c["id"] for c in state["channels"]]
    assert ids == ["master", "discord", "game", "media", "mic"], f"Bad channels: {ids}"
    assert isinstance(state.get("telemetry", {}).get("desk_awake"), bool), f"Missing desk_awake: {state.get('telemetry')}"
    # Verify foreign browser origins are rejected while local display & extension origins work
    for ok_origin in ("http://192.168.1.50:8765", "chrome-extension://abcdefghijklmnop"):
        req = urllib.request.Request(BASE + "/api/state", headers={"Origin": ok_origin})
        with urllib.request.urlopen(req, timeout=5) as resp:
            assert resp.status == 200 and resp.headers.get("access-control-allow-origin") == ok_origin
    bad_req = urllib.request.Request(BASE + "/api/state", headers={"Origin": "https://evil.example"})
    try:
        urllib.request.urlopen(bad_req, timeout=5)
        raise AssertionError("Foreign Origin was not blocked!")
    except urllib.error.HTTPError as exc:
        assert exc.code == 403, f"Expected 403 for foreign origin, got {exc.code}"
    live = json.loads(_get("/api/live_desk").decode("utf-8"))
    assert "iss" in live and "tiangong" in live and "launches" in live and "weather" in live and "flights" in live, f"Bad live_desk: {live.keys()}"
    assert "metar" in live and "mbta" in live, f"Missing metar/mbta: {live.keys()}"
    if live.get("flights") and live["flights"].get("aircraft"):
        ac0 = live["flights"]["aircraft"][0]
        assert "airline" in ac0 and "model" in ac0 and "baro_rate" in ac0, f"Unenriched aircraft: {ac0}"
    life = json.loads(_get("/api/life_rpg").decode("utf-8"))
    assert "realms" in life and len(life["realms"]) >= 1, f"Bad life_rpg: {life.keys()}"
    assert "ledger" in life and len(life["ledger"]) >= 6, f"Bad life ledger: {life.keys()}"
    assert "discord_in_voice" in life["flags"] and "discord_status" in life["flags"], f"Bad discord flags: {life['flags']}"
    assert isinstance(json.loads(_get("/api/game/starforge").decode("utf-8")), dict)
    assert isinstance(json.loads(_get("/api/game/desk_dungeon").decode("utf-8")), dict)
    wins = json.loads(_get("/api/windows").decode("utf-8"))["windows"]
    assert isinstance(wins, list)
    frame_info = "none"
    if wins:
        jpg = _get(f"/api/window_frame/{wins[0]['hwnd']}")
        assert jpg[:2] == b"\xff\xd8" and len(jpg) > 5_000, "Invalid JPEG frame"
        frame_info = f"{wins[0]['title'][:24]!r} ({len(jpg)//1024} KB JPEG)"
    w_temp = live["weather"]["temp_f"] if live.get("weather") else "?"
    fl_cnt = live["flights"]["count"] if live.get("flights") else "?"
    m_cat = live["metar"]["flt_cat"] if live.get("metar") else "?"
    print(f"OK: {len(ids)} channels, output={state['output_name']!r}, {len(wins)} windows, sample={frame_info}, weather={w_temp}F, metar={m_cat}, flights={fl_cnt}, realms={len(life['realms'])}, buffs={len(life['buffs'])}, disc={life['flags']['discord_status']}")


if __name__ == "__main__":
    main()
