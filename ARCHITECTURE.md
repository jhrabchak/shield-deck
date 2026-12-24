# Shield Deck — Architecture & Developer Handoff

This document captures the system architecture, hard-won Windows/Android engineering constraints, and extension contracts so future sessions or contributors can expand **Shield Deck** cleanly without regressions.

---

## 1. System Map

```text
shield_deck/
├── server.py                  # FastAPI + WebSocket (15Hz) + Stream Deck + Soundboard + DiscordMicBridge + Window Cast + Live Desk API
├── audio_worker.py            # Isolated single-threaded Windows COM/WASAPI subprocess (pycaw)
├── life_rpg.py                # Steam/PC library scanner, live desk buffs, shared meta-profile & per-game saves
├── deck_buttons.example.json  # Public template (copy to gitignored deck_buttons.json)
├── test_server.py             # Automated HTTP/endpoint/JPEG/Life-RPG verification suite
├── start_deck.ps1             # Local foreground launcher
├── Launch Shield Deck.vbs     # Hidden windowless launcher
├── android_kiosk/             # Zero-bar immersive landscape Android WebView APK (LAN + USB auto-retry)
│   ├── AndroidManifest.xml
│   ├── MainActivity.java
│   └── build_and_install.ps1
├── sounds/                    # 8 tracked synth starter WAVs (custom_*.wav gitignored)
├── saves/                     # Gitignored runtime JSON saves (starforge.json, desk_dungeon.json, life_profile.json)
├── docs/                      # README live screenshots
└── static/
    ├── index.html             # Unified Mixer + 4x4 SFX + Video Deck + Modular Living Desk Console shell
    ├── deck.css               # 3 theme palettes + GPU-accelerated faders + shared Game HUD styles
    ├── deck.js                # Multi-touch faders, context-aware Stream Deck, SFX board, auto game-theming, WS sync
    ├── buttons.html           # Browser Visual Stream Deck Button, Bank-Rule & Theme Editor (/buttons)
    ├── sounds.html            # Browser Soundboard Upload & Routing Manager (/sounds)
    ├── live_idle.js           # Modular Scene Registry Host (window.LiveIdle.registerScene) + Scenes 02/03/04
    ├── assets/                # 1920x1200 theme backdrops (nixie, ghibli, cyberpunk, wow, overwatch, warhammer)
    └── games/
        ├── starforge.js       # Scene 01: Mini-4X / RTS Space Empire
        ├── ai_telemetry.js    # Scene 06: Local AI (Ollama/llama.cpp/Sheldon) & GPU Telemetry
        └── desk_dungeon.js    # Scene 05: Life-Linked Roguelike Auto-Crawler
```

---

## 2. Power, Sleep & Reboot Lifecycle

- **Windows Hosting:** Run `pythonw.exe server.py` via a Windows Scheduled Task (`AtLogOn`, e.g., `HyperionShieldDeck`) with an inbound Private LAN firewall rule on TCP `8765`.
  - `server.py` redirects `sys.stdout`/`sys.stderr` to log files when `None` and passes `log_config=None` to `uvicorn.run` (required for `pythonw.exe`).
- **Tablet Power:** Old tablets (like the 2015 Shield Tablet K1) draw ~4.5–5W and slowly drain on standard 500 mA PC USB ports. Plugging the tablet into a **2A wall charger** and connecting over **Wi-Fi LAN** keeps it at 100% indefinitely.
- **When the PC Turns Off or Sleeps:**
  - All game progress is already persisted under `saves/*.json` (saved every 20s + on upgrades/floor clears). Starforge calculates capped offline accrual (up to 4 hours) on return.
  - The tablet's WebSocket dot turns red and quietly retries every `1.5s`; the clock and currently open idle game continue running in WebView. Press the tablet's power button to sleep the screen overnight if desired.
  - If the tablet reboots while the PC is off, `MainActivity.java` retries loading the saved LAN URL (alternating with USB `127.0.0.1:8765`) every `2.2s` until the PC boots back up.
  - When Windows logs back in, the Scheduled Task restarts `server.py`, `audio_worker.py`, and `DiscordMicBridge`, and the tablet reconnects automatically within ~2 seconds.

---

## 3. Critical Engineering Constraints (Do Not Regress)

1. **COM / WASAPI Isolation (`audio_worker.py`):**
   - Never import `pycaw`/`comtypes` inside `server.py`. Windows COM objects garbage-collected on uvicorn's asyncio thread cause hard access violations. All WASAPI work lives in `audio_worker.py` with `gc.disable()` and manual `gc.collect()` strictly on the COM thread.
   - `audio_worker.py` samples audio peaks *before* refreshing sessions (every `2.5s`), applies a logarithmic `pos^1.8` fader taper on app channels, demotes launchers (`steam.exe`, `battle.net.exe`), and restricts `cycle_output` to `{0.0.0.*` playback endpoints (excluding virtual cables/capture cards).
2. **Zero-Focus-Steal Window Switching & Capture:**
   - Window focus/raise uses `SetWindowPos(HWND_TOPMOST -> HWND_NOTOPMOST, SWP_NOACTIVATE)` — never `SetForegroundWindow` (which alt-tabs fullscreen games).
   - 64-bit GDI `PrintWindow` requires explicit `ctypes` `.argtypes` and `.restype = wintypes.HDC / HBITMAP / c_void_p` to avoid 32-bit pointer truncation crashes.
3. **Discord Mic Bridge & Soundboard (`DiscordMicBridge` in `server.py`):**
   - Keep the physical audio interface (e.g. Focusrite Scarlett Solo) as Windows default playback & recording device.
   - `DiscordMicBridge` sums input `ch0 + ch1` (covers XLR mic on channel 2 of Focusrite Solo 4th Gen) at `44.1 kHz`, `blocksize=1024`, `latency="high"` into `CABLE Input` (VB-Cable), while Discord uses `CABLE Output` as its Input Device.
   - Soundboard clips mix simultaneously into headphones + `CABLE Input`. Disable Discord Echo Cancellation and set Noise Suppression to None/Standard so soundboard clips aren't gated.
4. **Old Tablet GPU / Canvas Budget (Tegra K1 @ 1920×1200):**
   - Never use `ctx.shadowBlur`, per-frame `createRadialGradient()`, CSS `filter: drop-shadow`, or `height`/`bottom` DOM mutations during touch drags.
   - Use GPU `transform: translate3d / scaleY`, cache `getBoundingClientRect()` on `touchstart`, pause ambient canvas FX while dragging faders, and pre-bake offscreen glow sprites at startup.

---

## 4. Extension Contracts (How to Keep Building)

### A. Add a New Idle Game or Live Scene
Create `static/games/<my_game>.js`, add `<script src="/static/games/<my_game>.js"></script>` to `static/index.html`, and register with `window.LiveIdle`:

```javascript
window.LiveIdle.registerScene({
  id: "my_game",
  order: 60,
  tab: "06 MY GAME",
  init: function (host) {
    // host provides: pal(), escapeHtml(), getStage(), getSize(), getSys(),
    // getWorld(), getLife(), loadGame(id, cb), saveGame(id, data),
    // emitEvent(name, val), renderBuffBar(el)
  },
  onEnter: function () {},
  onExit: function () {},
  onLifeUpdate: function (life) {},
  onTap: function (x, y) {},
  tick: function (ctx, cw, ch, t, dt, energy) {}
});
```

Saves persist automatically via `GET/POST /api/game/<id>` to gitignored `saves/<id>.json`.

### B. Add a New Dungeon Realm
Append one entry to `REALM_CATALOG` in `life_rpg.py` with `id`, `name`, `subtitle`, `keywords` (matched dynamically against installed Steam/PC games), `palette`, `enemies`, `boss`, and `bonus`.

### C. Add a New Theme & Auto-Game-Theme Mapping
1. Add a `1920×1200` backdrop JPG to `static/assets/`.
2. Add a `body.theme-<name>` variable block in `static/deck.css` and a `.t-dot[data-theme="<name>"]` button in `static/index.html`.
3. Add `<name>` to `THEMES` and `DEFAULT_GAME_THEMES` in `static/deck.js` (or map specific games privately via `"game_themes": { "wow": "ghibli" }` in `deck_buttons.json`).

---

## 5. Future Project Roadmap Ideas
- **Starforge 2.0:** Multi-planet sector map, capturable moons, branching Civ Tech Tree choices, and Boss Dreadnought events.
- **Desk Dungeon 2.0:** Selectable Hero Classes (Space Marine / Arcanist / Viking), equipment inventory slots (Weapon / Armor / Trinket), and Tavern upgrades.
- **Always-On Fallback Host (24/7 Mini-PC):** Optionally mirror the read-only Living Desk scenes (Clock, Weather, Earth+ISS, Flight Radar, Starforge/Dungeon) on a low-power 24/7 home server when the gaming PC is powered off.
