# Shield Deck

Turn an old Android tablet (tested on a 2015 **NVIDIA Shield Tablet K1**, Android 7.0) into a **zero-focus-steal Windows WASAPI volume mixer, Stream Deck, Discord soundboard, video deck, and 5-scene Life-Linked Living Desk Console** over Wi-Fi LAN or USB.

## Animated Mixer Themes

| Nixie Tube & Warm Analog Hi-Fi | Studio Ghibli Twilight Workshop | Cyberpunk OLED Synth Console |
| :---: | :---: | :---: |
| ![Nixie Theme](docs/theme_nixie.png) | ![Ghibli Theme](docs/theme_ghibli.png) | ![Cyberpunk Theme](docs/theme_cyberpunk.png) |

## Full-Page 4×4 Discord Soundboard

Tap **`SFX`** in the top bar for a dedicated full-screen 16-pad soundboard with a live tablet-side volume slider and **`■ STOP ALL`**. Sounds route simultaneously to your headphones and Discord (via VB-Cable mic bridge) without stealing game focus.

![Full-Page 4x4 SFX Soundboard](docs/sfx_soundboard.png)

## 5-Scene Living Desk Console (Auto-Idle & Interactive)

After 2.5 minutes of inactivity (or on-demand via **`IDLE SHOW`**), Shield Deck transitions into a unified 5-scene live dashboard with swipe navigation, a **`PIN`** lock button, and **`✕ MIXER`** 1-tap wake:

| `01 STARFORGE` — Mini-4X / RTS Space Empire | `05 DUNGEON` — Life-Linked Roguelike Auto-Crawler |
| :---: | :---: |
| ![Starforge RTS Space Empire](docs/scene_starforge.png) | ![Desk Dungeon Roguelike Crawler](docs/scene_dungeon.png) |
| Autonomous mining barges, patrol corvettes, orbital turrets, pirate waves, tap-to-rally & orbital strikes, and 5 visual Civ Tech Eras. | Dynamic Realms unlocked from your local Steam library, Diablo-style loot beams, Bosses every 5 floors with Slay-the-Spire 3-card Relic drafts, and Discord Party companions. |

| `02 TELEMETRY` — Flight Deck & WASAPI Oscilloscope | `03 EARTH + ISS` — Live Day/Night, ISS, Tiangong & Launches | `04 COMMAND` — Live Weather & 25 nm Flight Radar |
| :---: | :---: | :---: |
| ![Flight Deck Telemetry](docs/scene_telemetry.png) | ![Live Earth and ISS Orbit](docs/scene_earth_iss.png) | ![Calm Command Weather and Flight Radar](docs/scene_command.png) |

Also includes **`06 AI / GPU`**, a modular local AI & GPU telemetry scene monitoring live `nvidia-smi` metrics (temp, load, power/limit, VRAM, fan, clocks, compute apps) alongside local **Ollama**, **llama.cpp**, **Sheldon**, and active AI/coding agents. The **`03 EARTH + ISS`** map also supports toggleable layers for the **Chinese Space Station (Tiangong / CSS)** and **active/upcoming rocket launches** with animated rendezvous arcs for ISS- and Tiangong-bound missions.

### Life-Linked RPG Engine (`life_rpg.py`)
Both **Starforge** and **Desk Dungeon** react automatically to real-time signals from your PC and environment (stored privately in gitignored `saves/`):
- **Local Steam & PC Library Scan:** Dynamically unlocks themed Dungeon Realms based on games you own (e.g., *The Iron Crusade*, *Spire of Relics*, *Hellfire Sanctum*, *Frostheim Fjord*, *The Amber Frontier*).
- **Real-Time Live Buffs:** Active Discord voice spawns **Party Companions** & **Wingman Escorts**; active IDEs grant **Technomancer** (`+50% Science` / `+Crit`); high GPU load triggers **Reactor Overdrive**; local weather and late-night hours trigger **Frost / Storm** modifiers and **Blood Moon** (`2× Loot`).
- **Cross-Game Synergy:** Beating Desk Dungeon Bosses awards **Warp Relics** that permanently boost Starforge production, while advancing Starforge Tech Eras powers up Desk Dungeon's **`⚡ ORBITAL`** airstrike spell.

## Core Features
- **Zero-Focus-Steal Gaming Mixer:** Runs in a fullscreen Android WebView over Wi-Fi LAN (or USB `adb reverse`) — adjusting faders, switching windows on a side monitor, or firing Stream Deck macros never alt-tabs exclusive-fullscreen games.
- **Crash-Proof Isolated WASAPI Engine (`audio_worker.py`):** Single-threaded COM subprocess (`pycaw`) with logarithmic studio fader curves, sticky active-game detection (demoting launchers like Steam/Battle.net), and live peak VU meters for **Master**, **Discord**, **Game**, **Media**, and **Mic**.
- **2-Bank Stream Deck (`B1 | B2`) + Discord Mic Bridge:** Non-activating window switching, push-to-voice automation, live camera snapshots, and a low-latency `sounddevice` bridge summing audio interface channels into VB-Cable so you can mute Discord independently of Windows.
- **Video Deck Mode:** Native 60 fps YouTube clipboard playback or GDI window capture (`CROP: YT` / `WIDE` / `CLEAN` / `FULL`) beside compact volume sliders.
- **Auto-Switching Game Themes:** Dedicated skins for **World of Warcraft** (Elvish script clock & glowing mana-vial sliders), **Overwatch** (slanted HUD clock & segmented shield/armor bars), and **Warhammer 40K** (Auspex CRT clock & ribbed plasma-coil sliders) alongside Nixie, Ghibli, and Cyberpunk — automatically triggered by the active game or foreground process.
- **Context-Aware Stream Deck Banks & Visual Button Editor (`/buttons`):** Swipeable `B1 / B2 / B3` banks with an **`AUTO`** toggle that switches pages based on the active app/game (`bank_rules`), plus a drag-and-drop web editor at `/buttons` to customize buttons, macros, icons, bank rules, and game-theme mappings with live tablet reload.
- **Soundboard Web Manager (`/sounds`):** Drag-and-drop `.mp3 / .wav / .ogg / .m4a` clips from your desktop browser — auto-converts via `ffmpeg`, assigns to a pad, and live-reloads connected tablets.

## Quick Start (Windows 10/11)
1. Install Python dependencies:
   ```powershell
   pip install fastapi uvicorn pycaw comtypes websockets pillow psutil numpy sounddevice
   ```
2. Copy `deck_buttons.example.json` to `deck_buttons.json` and customize your Stream Deck buttons, SFX routing, and optional `desk_lat` / `desk_lon` / `desk_city` for local weather & flight radar.
3. Build & install the fullscreen Android kiosk APK (requires Android SDK `build-tools` + JDK):
   ```powershell
   .\android_kiosk\build_and_install.ps1
   ```
4. Launch the deck:
   ```powershell
   .\start_deck.ps1
   ```
   Or register a Windows logon scheduled task running `pythonw.exe server.py` silently in the background.

## Modular Architecture (Adding Games, Themes & Realms)
Preview and develop in any desktop browser at `http://127.0.0.1:8765` (set viewport to `960×600` to match the tablet's 16:10 display):
- **Add a new Living Desk scene or idle game:** Drop a self-contained JS module in `static/games/<your_game>.js` calling `window.LiveIdle.registerScene({ id, order, tab, init, onEnter, onExit, tick, onTap })` and add one `<script>` tag to `static/index.html`. Tabs, carousel rotation, `PIN` lock, theme colors, live life buffs, and persistent saves (`/api/game/<id>`) wire up automatically.
- **Add a new Dungeon Realm:** Append one entry to `REALM_CATALOG` in `life_rpg.py`.
- **Add a new Mixer Theme:** Drop a `1920×1200` JPG into `static/assets/`, define a `body.theme-*` palette in `static/deck.css`, and add ambient sprite particles in `static/deck.js` (runs at 30 fps @ `0.75×` resolution with pre-baked sprites for smooth performance on older tablets).
