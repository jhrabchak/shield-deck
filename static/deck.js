/* Hyperion Shield Deck — Animated 3-Theme Multi-Touch Mixer & Window Cast Engine
   ES6-safe for Chrome 119 and legacy WebView compatibility. */
(function () {
  "use strict";

  var THEMES = ["nixie", "ghibli", "cyberpunk", "wow", "overwatch", "warhammer"];
  var currentTheme = localStorage.getItem("shield_deck_theme") || "nixie";
  if (THEMES.indexOf(currentTheme) === -1) currentTheme = "nixie";
  var autoThemeEnabled = localStorage.getItem("shield_auto_theme") !== "0";
  var lastAutoGame = "";
  var customGameThemes = {};

  var DEFAULT_GAME_THEMES = {
    wow: ["wow", "warcraft", "world of warcraft"],
    overwatch: ["overwatch", "ow2"],
    warhammer: ["warhammer", "dawn of war", "dow", "space marine", "darktide", "rogue trader"],
    cyberpunk: ["helldivers", "squadrons", "no man", "deadlock", "cyberpunk", "valorant", "halo", "destiny", "risk of rain", "stellaris", "starfield", "apex", "cs2", "counter-strike", "league"],
    ghibli: ["runescape", "dragonwilds", "manor lords", "northgard", "enshrouded", "palworld", "tavern", "eldegarde", "skyrim", "baldur", "valheim", "elden", "stardew", "minecraft", "terraria", "pummel", "shape of dreams"],
    nixie: ["diablo", "slay the spire", "7 days", "7days", "factorio", "rimworld", "civ", "path of exile", "doom", "fallout", "tarkov"]
  };
  var IGNORED_AUTO_PROCS = ["standby", "steam", "battle.net", "epicgameslauncher", "riotclientservices", "ea", "ubisoft"];

  var autoBankEnabled = localStorage.getItem("shield_auto_bank") !== "0";
  var bankRules = [];
  var bankNames = [];
  var lastAutoBankContext = "";
  var DEFAULT_BANK_RULES = [
    { bank: 1, name: "CODING", match: ["code", "antigravity", "cursor", "devenv", "pycharm", "idea64", "windowsterminal", "wt", "rider"] },
    { bank: 2, name: "MEDIA", match: ["chrome", "msedge", "firefox", "brave", "spotify", "vlc", "mpv", "obs64"] }
  ];

  var CHANNELS = [
    { id: "master", name: "MASTER", sub: "SPEAKERS", volume: 0.8, muted: false, peak: 0, active: true },
    { id: "discord", name: "DISCORD", sub: "STANDBY", volume: 1.0, muted: false, peak: 0, active: false },
    { id: "game", name: "GAME", sub: "STANDBY", volume: 1.0, muted: false, peak: 0, active: false },
    { id: "media", name: "MEDIA", sub: "WEB / MUSIC", volume: 1.0, muted: false, peak: 0, active: false },
    { id: "mic", name: "MIC", sub: "LIVE INPUT", volume: 1.0, muted: false, peak: 0, active: true }
  ];

  var channelMap = {};
  var channelDom = {}; // Cached DOM refs + rail heights (zero layout queries during touchmove!)
  var lastVis = {};    // Dirty-check cache so we skip redundant DOM writes
  var peakHolds = {};
  var draggingChannels = {}; // id -> { lastSent, vol }
  var activeDragCount = 0;
  var ws = null;
  var wsConnected = false;
  var deskPowerSave = false;
  var fxLoopRunning = false;
  var wsDisconnectTimer = null;
  var manualWakeUntil = 0;

  // Native YouTube PiP state (zero mirroring, switchable Tablet <-> Focusrite PC audio)
  var ytSession = null;
  var ytAudioMode = "tablet";
  var ytPaused = false;
  var ytSyncTimer = null;
  var ytLastSnapAt = 0;
  var ytScrubbing = false;
  var ytLastPcClock = null;
  var castHwnd = null;
  var castFull = false;
  var castActive = false;
  var currentMode = "mixer"; // "mixer" | "sfx" | "video"
  var deckButtons = [];
  var sfxButtons = [];
  var sfxVolume = 0.42;
  var currentBank = 0; // 0 = B1, 1 = B2, 2 = B3...
  var BANK_SIZE = 9;
  var lastDeckSwipeTs = 0;
  var lastOutputLabel = "SPEAKERS";
  var sheldonOnline = null;
  var discordBridgeActive = false;
  var discordBridgeMuted = false;
  var voiceAgyStatus = "idle";
  var activeSnapBtn = null;
  var snapTimer = null;
  var toastTimer = null;
  var castMode = "window"; // "window" or "youtube"
  var castCrop = "yt"; // "yt" | "theater" | "chromeless" | "none"
  var castFill = true;
  var castOverlayTimer = null;
  var castLoopActive = false;
  var castFramePending = false;

  var ICON_PATHS = {
    gamepad: "M6 9h4v2H8v2H6v-2H4V9h2zm11 1a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm-2.5-2a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zM5.5 6h13A4.5 4.5 0 0 1 23 10.5l-1 5.5a3 3 0 0 1-5.2 1.5L15 15.5H9l-1.8 2A3 3 0 0 1 2 16l-1-5.5A4.5 4.5 0 0 1 5.5 6z",
    speaker: "M3 9v6h4l5 5V4L7 9H3zm13.5 3a4.5 4.5 0 0 0-2.5-4.03v8.05A4.47 4.47 0 0 0 16.5 12zM14 3.23v2.06a7 7 0 0 1 0 13.42v2.06a9 9 0 0 0 0-17.54z",
    film: "M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V4h-4z",
    headset: "M12 3a9 9 0 0 0-9 9v7a2 2 0 0 0 2 2h3v-8H5v-1a7 7 0 0 1 14 0v1h-3v8h3a2 2 0 0 0 2-2v-7a9 9 0 0 0-9-9z",
    mic: "M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z",
    sparkles: "M12 2l2.2 6.2L20.5 10l-6.3 1.8L12 18l-2.2-6.2L3.5 10l6.3-1.8L12 2zm7 13l1.1 2.9L23 19l-2.9 1.1L19 23l-1.1-2.9L15 19l2.9-1.1L19 15z",
    globe: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm6.9 6h-3a15.6 15.6 0 0 0-1.4-3.6A8 8 0 0 1 18.9 8zM12 4c.8 1.2 1.5 2.5 1.9 4h-3.8c.4-1.5 1.1-2.8 1.9-4zM4.3 14a8 8 0 0 1 0-4h3.4a16.5 16.5 0 0 0 0 4H4.3zm.8 2h3a15.6 15.6 0 0 0 1.4 3.6A8 8 0 0 1 5.1 16zm3-8h-3a8 8 0 0 1 4.4-3.6A15.6 15.6 0 0 0 8.1 8zm3.9 12c-.8-1.2-1.5-2.5-1.9-4h3.8c-.4 1.5-1.1 2.8-1.9 4zm2.3-6H9.7a14.7 14.7 0 0 1 0-4h4.6a14.7 14.7 0 0 1 0 4zm.3 5.6A15.6 15.6 0 0 0 16 16h3a8 8 0 0 1-4.4 3.6zM16.3 14a16.5 16.5 0 0 0 0-4h3.4a8 8 0 0 1 0 4h-3.4z",
    terminal: "M4 5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H4zm2.5 4.2l3.8 2.8-3.8 2.8V13l1.6-1-1.6-1V9.2zM12 14h5v1.6h-5V14z",
    cpu: "M9 2v2H7a3 3 0 0 0-3 3v2H2v2h2v2H2v2h2v2a3 3 0 0 0 3 3h2v2h2v-2h2v2h2v-2h2a3 3 0 0 0 3-3v-2h2v-2h-2v-2h2V9h-2V7a3 3 0 0 0-3-3h-2V2h-2v2h-2V2H9zm-1 6h8v8H8V8z",
    power: "M11 3h2v10h-2V3zm4.8 2.4l-1.4 1.4A6 6 0 1 1 9.6 6.8L8.2 5.4A8 8 0 1 0 15.8 5.4z",
    camera: "M9 4L7.2 6H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-3.2L15 4H9zm3 5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9z",
    home: "M12 3l9 8h-3v9h-5v-6h-2v6H6v-9H3l9-8z",
    layers: "M12 2L2 7l10 5 10-5-10-5zm0 8.5L4.5 6.8 2 8l10 5 10-5-2.5-1.2L12 10.5zm0 4.5L4.5 11.3 2 12.5l10 5 10-5-2.5-1.2L12 15z",
    play: "M3 5l9 7-9 7V5zM14 5h2.5v14H14V5zM18.5 5H21v14h-2.5V5z",
    next: "M16 6h2v12h-2zm-10 0l8.5 6L6 18V6z",
    mute: "M16.5 12a4.5 4.5 0 0 0-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a9 9 0 0 0 3.69-1.81L19.73 21 21 19.73 4.27 3z",
    lock: "M18 10h-1V7a5 5 0 0 0-10 0v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zm-9-3a3 3 0 0 1 6 0v3H9V7z"
  };

  // Animation state
  var masterPeak = 0;
  var micPeak = 0;
  var discordPeak = 0;
  var gamePeak = 0;
  var waveHistory = [];
  for (var wi = 0; wi < 96; wi++) waveHistory.push(0);

  // Ghibli fireflies & drifting clouds
  var fireflies = [];
  for (var fi = 0; fi < 38; fi++) {
    fireflies.push({
      x: Math.random(),
      y: 0.12 + Math.random() * 0.78,
      vx: (Math.random() - 0.5) * 0.00028,
      vy: (Math.random() - 0.5) * 0.00022 - 0.00008,
      r: 1.6 + Math.random() * 2.8,
      phase: Math.random() * Math.PI * 2,
      speed: 1.2 + Math.random() * 2.2,
      warm: Math.random() > 0.25
    });
  }
  var clouds = [];
  for (var ci = 0; ci < 7; ci++) {
    clouds.push({
      x: Math.random() * 1.4 - 0.2,
      y: 0.08 + Math.random() * 0.34,
      w: 0.16 + Math.random() * 0.18,
      h: 0.04 + Math.random() * 0.03,
      speed: 0.00005 + Math.random() * 0.00008,
      alpha: 0.05 + Math.random() * 0.07
    });
  }

  // Nixie warm floating motes
  var motes = [];
  for (var mi = 0; mi < 26; mi++) {
    motes.push({
      x: Math.random(),
      y: Math.random(),
      vy: -(0.00012 + Math.random() * 0.00024),
      r: 1.0 + Math.random() * 2.0,
      phase: Math.random() * Math.PI * 2
    });
  }

  // Cyberpunk circuit pulse packets
  var packets = [];
  for (var pi = 0; pi < 18; pi++) {
    packets.push({
      t: Math.random(),
      speed: 0.0018 + Math.random() * 0.0028,
      edge: pi % 4,
      magenta: pi % 3 === 0
    });
  }

  // ==================== DOM BUILDERS ====================
  function buildFaders() {
    var bank = document.getElementById("faderBank");
    var mini = document.getElementById("miniFaders");
    bank.innerHTML = "";
    mini.innerHTML = "";

    for (var i = 0; i < CHANNELS.length; i++) {
      var ch = CHANNELS[i];
      channelMap[ch.id] = ch;
      peakHolds[ch.id] = { val: 0, ts: 0 };

      // Full vertical fader strip
      var strip = document.createElement("div");
      strip.className = "channel-strip" + (ch.active ? "" : " standby");
      strip.id = "strip-" + ch.id;
      strip.setAttribute("data-ch", ch.id);

      strip.innerHTML =
        '<div class="ch-name">' + ch.name + "</div>" +
        '<div class="ch-sub" id="sub-' + ch.id + '">' + ch.sub + "</div>" +
        '<div class="ch-pct" id="pct-' + ch.id + '">' + Math.round(ch.volume * 100) + "%</div>" +
        '<div class="fader-stage" id="stage-' + ch.id + '" data-ch="' + ch.id + '">' +
          '<div class="fader-ticks">' +
            '<i class="major"></i><i></i><i></i><i class="major"></i><i></i><i></i><i class="major"></i><i></i><i></i><i class="major"></i>' +
          "</div>" +
          '<div class="fader-rail" id="rail-' + ch.id + '">' +
            '<div class="fader-fill" id="fill-' + ch.id + '"></div>' +
            '<div class="fader-knob" id="knob-' + ch.id + '"></div>' +
          "</div>" +
          '<div class="vu-column">' +
            '<div class="vu-bar" id="vu-' + ch.id + '"></div>' +
            '<div class="vu-peak-cap" id="vup-' + ch.id + '"></div>' +
          "</div>" +
        "</div>" +
        '<button class="mute-btn" id="mute-' + ch.id + '" data-mute="' + ch.id + '">MUTE</button>';

      bank.appendChild(strip);

      // Compact horizontal fader row for Split Video Cast mode (with mute toggle!)
      var mrow = document.createElement("div");
      mrow.className = "mini-row";
      mrow.innerHTML =
        '<div class="mini-row-top">' +
          "<span>" + ch.name + "</span>" +
          '<div><span id="mpct-' + ch.id + '">' + Math.round(ch.volume * 100) + "%</span>" +
          '<button class="mini-mute-chip" id="mmute-' + ch.id + '" data-mute="' + ch.id + '">MUTE</button></div>' +
        "</div>" +
        '<div class="mini-slider-track" id="mtrack-' + ch.id + '" data-mch="' + ch.id + '">' +
          '<div class="mini-slider-fill" id="mfill-' + ch.id + '"></div>' +
        "</div>";
      mini.appendChild(mrow);
    }

    cacheChannelDom();
    bindFaderTouch();
    bindButtons();
    renderAllChannels();
  }

  function cacheChannelDom() {
    for (var i = 0; i < CHANNELS.length; i++) {
      var id = CHANNELS[i].id;
      var rail = document.getElementById("rail-" + id);
      var vuCol = rail ? rail.parentNode.querySelector(".vu-column") : null;
      channelDom[id] = {
        strip: document.getElementById("strip-" + id),
        sub: document.getElementById("sub-" + id),
        pct: document.getElementById("pct-" + id),
        rail: rail,
        railH: rail ? rail.clientHeight : 280,
        vuH: vuCol ? vuCol.clientHeight : 280,
        fill: document.getElementById("fill-" + id),
        knob: document.getElementById("knob-" + id),
        mute: document.getElementById("mute-" + id),
        vu: document.getElementById("vu-" + id),
        vup: document.getElementById("vup-" + id),
        mpct: document.getElementById("mpct-" + id),
        mfill: document.getElementById("mfill-" + id),
        mmute: document.getElementById("mmute-" + id)
      };
    }
  }

  // ==================== MULTI-TOUCH FADER ENGINE (ZERO-LAYOUT-FLUSH) ====================
  function calcVerticalFromRect(rect, clientY) {
    if (!rect || rect.height <= 0) return 0.5;
    var pct = 1.0 - (clientY - rect.top) / rect.height;
    return Math.max(0, Math.min(1, pct));
  }

  function calcHorizontalFromRect(rect, clientX) {
    if (!rect || rect.width <= 0) return 0.5;
    var pct = (clientX - rect.left) / rect.width;
    return Math.max(0, Math.min(1, pct));
  }

  function applyLocalVolume(id, vol, forceSend) {
    var ch = channelMap[id];
    if (!ch) return;
    ch.volume = vol;
    if (ch.muted && vol > 0.02) {
      ch.muted = false;
    }
    updateChannelVisual(ch);

    var now = Date.now();
    var drag = draggingChannels[id] || { lastSent: 0 };
    if (forceSend || now - drag.lastSent >= 45) {
      drag.lastSent = now;
      sendCommand({ action: "set_volume", id: id, volume: Number(vol.toFixed(3)) });
    }
    drag.vol = vol;
    draggingChannels[id] = drag;
  }

  function bindFaderTouch() {
    var activeTouches = {}; // touchId -> { chId, mode, rect, strip }

    // Vertical Fader Stages
    var stages = document.querySelectorAll(".fader-stage");
    for (var i = 0; i < stages.length; i++) {
      (function (stage) {
        var chId = stage.getAttribute("data-ch");
        var rail = document.getElementById("rail-" + chId);
        var strip = document.getElementById("strip-" + chId);

        stage.addEventListener("touchstart", function (e) {
          e.preventDefault();
          e.stopPropagation();
          strip.classList.add("dragging");
          var rect = rail.getBoundingClientRect();
          if (channelDom[chId] && rect.height > 20) channelDom[chId].railH = rect.height;
          for (var j = 0; j < e.changedTouches.length; j++) {
            var t = e.changedTouches[j];
            activeTouches[t.identifier] = { chId: chId, mode: "v", rect: rect, strip: strip };
            activeDragCount++;
            applyLocalVolume(chId, calcVerticalFromRect(rect, t.clientY), true);
          }
        }, { passive: false });

        // Mouse fallback for desktop preview/testing
        var mouseDown = false;
        var mouseRect = null;
        stage.addEventListener("mousedown", function (e) {
          mouseDown = true;
          mouseRect = rail.getBoundingClientRect();
          if (channelDom[chId] && mouseRect.height > 20) channelDom[chId].railH = mouseRect.height;
          strip.classList.add("dragging");
          activeDragCount++;
          applyLocalVolume(chId, calcVerticalFromRect(mouseRect, e.clientY), true);
        });
        window.addEventListener("mousemove", function (e) {
          if (!mouseDown) return;
          applyLocalVolume(chId, calcVerticalFromRect(mouseRect, e.clientY), false);
        });
        window.addEventListener("mouseup", function () {
          if (!mouseDown) return;
          mouseDown = false;
          activeDragCount = Math.max(0, activeDragCount - 1);
          strip.classList.remove("dragging");
          var d = draggingChannels[chId];
          if (d) applyLocalVolume(chId, d.vol, true);
          delete draggingChannels[chId];
        });
      })(stages[i]);
    }

    // Horizontal Mini Sliders (Cast Split Mode)
    var mtracks = document.querySelectorAll(".mini-slider-track");
    for (var k = 0; k < mtracks.length; k++) {
      (function (track) {
        var chId = track.getAttribute("data-mch");
        track.addEventListener("touchstart", function (e) {
          e.preventDefault();
          e.stopPropagation();
          var rect = track.getBoundingClientRect();
          for (var j = 0; j < e.changedTouches.length; j++) {
            var t = e.changedTouches[j];
            activeTouches[t.identifier] = { chId: chId, mode: "h", rect: rect, strip: null };
            activeDragCount++;
            applyLocalVolume(chId, calcHorizontalFromRect(rect, t.clientX), true);
          }
        }, { passive: false });

        var md = false;
        var mRect = null;
        track.addEventListener("mousedown", function (e) {
          md = true;
          mRect = track.getBoundingClientRect();
          activeDragCount++;
          applyLocalVolume(chId, calcHorizontalFromRect(mRect, e.clientX), true);
        });
        window.addEventListener("mousemove", function (e) {
          if (!md) return;
          applyLocalVolume(chId, calcHorizontalFromRect(mRect, e.clientX), false);
        });
        window.addEventListener("mouseup", function () {
          if (!md) return;
          md = false;
          activeDragCount = Math.max(0, activeDragCount - 1);
          var d = draggingChannels[chId];
          if (d) applyLocalVolume(chId, d.vol, true);
          delete draggingChannels[chId];
        });
      })(mtracks[k]);
    }

    window.addEventListener("touchmove", function (e) {
      var handled = false;
      for (var j = 0; j < e.changedTouches.length; j++) {
        var t = e.changedTouches[j];
        var info = activeTouches[t.identifier];
        if (!info) continue;
        handled = true;
        var v = info.mode === "v"
          ? calcVerticalFromRect(info.rect, t.clientY)
          : calcHorizontalFromRect(info.rect, t.clientX);
        applyLocalVolume(info.chId, v, false);
      }
      if (handled) e.preventDefault();
    }, { passive: false });

    function endTouch(e) {
      for (var j = 0; j < e.changedTouches.length; j++) {
        var t = e.changedTouches[j];
        var info = activeTouches[t.identifier];
        if (!info) continue;
        activeDragCount = Math.max(0, activeDragCount - 1);
        if (info.strip) info.strip.classList.remove("dragging");
        var d = draggingChannels[info.chId];
        if (d) applyLocalVolume(info.chId, d.vol, true);
        delete draggingChannels[info.chId];
        delete activeTouches[t.identifier];
      }
    }

    window.addEventListener("touchend", endTouch, { passive: true });
    window.addEventListener("touchcancel", endTouch, { passive: true });
  }

  // ==================== BUTTONS & SWIPE THEME SWITCHING ====================
  function setTheme(themeName) {
    if (THEMES.indexOf(themeName) === -1) return;
    currentTheme = themeName;
    localStorage.setItem("shield_deck_theme", themeName);
    var wasFs = document.body.classList.contains("video-fullscreen");
    document.body.className = "theme-" + themeName + (wasFs ? " video-fullscreen" : "");

    var bgs = document.querySelectorAll(".bg-img");
    for (var i = 0; i < bgs.length; i++) {
      bgs[i].classList.toggle("active", bgs[i].classList.contains("bg-" + themeName));
    }
    var pills = document.querySelectorAll(".theme-pill");
    for (var j = 0; j < pills.length; j++) {
      pills[j].classList.toggle("active", pills[j].getAttribute("data-theme") === themeName);
    }
    var dots = document.querySelectorAll(".t-dot[data-theme]");
    for (var k = 0; k < dots.length; k++) {
      dots[k].classList.toggle("active", dots[k].getAttribute("data-theme") === themeName);
    }
  }

  function stepTheme(dir) {
    var idx = THEMES.indexOf(currentTheme);
    var next = (idx + dir + THEMES.length) % THEMES.length;
    setTheme(THEMES[next]);
  }

  function resolveGameTheme(gameName) {
    var low = String(gameName || "").toLowerCase().trim();
    if (!low || IGNORED_AUTO_PROCS.indexOf(low) !== -1) return null;
    for (var k in customGameThemes) {
      if (Object.prototype.hasOwnProperty.call(customGameThemes, k) && low.indexOf(k.toLowerCase()) !== -1) {
        return customGameThemes[k];
      }
    }
    for (var tName in DEFAULT_GAME_THEMES) {
      var list = DEFAULT_GAME_THEMES[tName];
      for (var i = 0; i < list.length; i++) {
        if (low.indexOf(list[i]) !== -1) return tName;
      }
    }
    return null;
  }

  function syncAutoThemePill() {
    var btn = document.getElementById("btnAutoTheme");
    if (btn) btn.classList.toggle("active", autoThemeEnabled);
  }

  function bindButtons() {
    // Theme pills & dots (exclude AUTO button which toggles game-based auto-theming)
    var clickables = document.querySelectorAll(".theme-pill, .t-dot[data-theme]");
    for (var i = 0; i < clickables.length; i++) {
      clickables[i].addEventListener("click", function () {
        setTheme(this.getAttribute("data-theme"));
      });
    }
    var autoBtn = document.getElementById("btnAutoTheme");
    if (autoBtn) {
      syncAutoThemePill();
      autoBtn.addEventListener("click", function () {
        autoThemeEnabled = !autoThemeEnabled;
        localStorage.setItem("shield_auto_theme", autoThemeEnabled ? "1" : "0");
        lastAutoGame = "";
        syncAutoThemePill();
        showToast("AUTO GAME THEME " + (autoThemeEnabled ? "ON" : "OFF"));
      });
    }

    var autoBankBtn = document.getElementById("btnAutoBank");
    if (autoBankBtn) {
      autoBankBtn.classList.toggle("active", autoBankEnabled);
      autoBankBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        autoBankEnabled = !autoBankEnabled;
        localStorage.setItem("shield_auto_bank", autoBankEnabled ? "1" : "0");
        lastAutoBankContext = "";
        autoBankBtn.classList.toggle("active", autoBankEnabled);
        showToast("AUTO DECK BANK " + (autoBankEnabled ? "ON" : "OFF"));
      });
    }

    // 1-Tap Direct Idle Game & Command Shortcuts + Settings Popover
    var popEl = document.getElementById("settingsPopover");
    var setBtn = document.getElementById("btnSettings");
    function closeSettings() {
      if (popEl) popEl.classList.add("hidden");
      if (setBtn) setBtn.classList.remove("active");
    }
    if (setBtn && popEl) {
      setBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        var open = popEl.classList.contains("hidden");
        popEl.classList.toggle("hidden", !open);
        setBtn.classList.toggle("active", open);
      });
      popEl.addEventListener("click", function (e) { e.stopPropagation(); });
      document.addEventListener("click", closeSettings);
    }

    var rotPills = document.querySelectorAll(".rot-pill[data-rot]");
    for (var rp = 0; rp < rotPills.length; rp++) {
      rotPills[rp].addEventListener("click", function () {
        var mode = this.getAttribute("data-rot");
        if (window.LiveIdle && window.LiveIdle.setRotateMode) {
          window.LiveIdle.setRotateMode(mode);
          showToast("IDLE ROTATION: " + this.textContent);
        }
      });
    }
    var jumpPills = document.querySelectorAll(".scene-jump-pill[data-scene-id]");
    for (var jp = 0; jp < jumpPills.length; jp++) {
      jumpPills[jp].addEventListener("click", function () {
        closeSettings();
        var sid = this.getAttribute("data-scene-id");
        if (window.LiveIdle && window.LiveIdle.enterById) window.LiveIdle.enterById(sid);
      });
    }
    var qForge = document.getElementById("btnQuickForge");
    if (qForge) qForge.addEventListener("click", function () {
      closeSettings();
      if (window.LiveIdle && window.LiveIdle.enterById) window.LiveIdle.enterById("starforge");
    });
    var qDungeon = document.getElementById("btnQuickDungeon");
    if (qDungeon) qDungeon.addEventListener("click", function () {
      closeSettings();
      if (window.LiveIdle && window.LiveIdle.enterById) window.LiveIdle.enterById("dungeon");
    });
    var teleEl = document.getElementById("teleStrip");
    if (teleEl) teleEl.addEventListener("click", function () {
      closeSettings();
      if (window.LiveIdle && window.LiveIdle.enterById) window.LiveIdle.enterById("command");
    });

    // Channel mute buttons (both full mixer & split-mode mini rows)
    var mutes = document.querySelectorAll("[data-mute]");
    for (var m = 0; m < mutes.length; m++) {
      mutes[m].addEventListener("click", function (e) {
        e.stopPropagation();
        sendCommand({ action: "toggle_mute", id: this.getAttribute("data-mute") });
      });
    }

    // Tap GAME sub chip to cycle active games/apps
    var gameSub = document.getElementById("sub-game");
    if (gameSub) {
      gameSub.addEventListener("click", function () {
        sendCommand({ action: "cycle_game" });
      });
    }

    // Media transport
    var mBtns = document.querySelectorAll("[data-media]");
    for (var b = 0; b < mBtns.length; b++) {
      mBtns[b].addEventListener("click", function () {
        sendCommand({ action: "media_key", key: this.getAttribute("data-media") });
      });
    }

    // Full-Page SFX Soundboard toggle button (MIXER <-> SFX)
    document.getElementById("btnSfxToggle").addEventListener("click", function () {
      setMode(currentMode === "sfx" ? "mixer" : "sfx");
    });

    // Stop All SFX button
    document.getElementById("btnStopAllSfx").addEventListener("click", function () {
      var stopBtn = sfxButtons.find ? sfxButtons.find(function (b) { return b.file === "__stop__"; }) : null;
      var targetId = stopBtn ? stopBtn.id : "sfx_stop";
      fetch("/api/deck/trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: targetId })
      }).then(function () { showToast("STOPPED ALL SFX"); }).catch(function () {});
    });

    // Tablet-side live SFX Volume slider inside Full-Page Soundboard
    (function bindSfxVolSlider() {
      var track = document.getElementById("sfxVolTrack");
      if (!track) return;
      var rect = null;
      var lastSent = 0;
      function updateSfxVol(clientX, commit) {
        if (!rect || rect.width <= 0) return;
        var v = Math.max(0.05, Math.min(1.0, (clientX - rect.left) / rect.width));
        sfxVolume = v;
        renderSfxVolume();
        var now = Date.now();
        if (commit || now - lastSent > 120) {
          lastSent = now;
          fetch("/api/sounds/routing", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ primary: "", secondary: "", volume: Number(v.toFixed(2)), keep_devices: true })
          }).catch(function () {});
        }
      }
      track.addEventListener("touchstart", function (e) {
        e.preventDefault(); e.stopPropagation();
        rect = track.getBoundingClientRect();
        if (e.changedTouches.length) updateSfxVol(e.changedTouches[0].clientX, false);
      }, { passive: false });
      track.addEventListener("touchmove", function (e) {
        e.preventDefault(); e.stopPropagation();
        if (e.changedTouches.length) updateSfxVol(e.changedTouches[0].clientX, false);
      }, { passive: false });
      track.addEventListener("touchend", function (e) {
        if (e.changedTouches.length) updateSfxVol(e.changedTouches[0].clientX, true);
      }, { passive: true });
      var md = false;
      track.addEventListener("mousedown", function (e) {
        md = true; rect = track.getBoundingClientRect(); updateSfxVol(e.clientX, false);
      });
      window.addEventListener("mousemove", function (e) { if (md) updateSfxVol(e.clientX, false); });
      window.addEventListener("mouseup", function (e) { if (md) { md = false; updateSfxVol(e.clientX, true); } });
    })();

    // Unified Video toggle button (MIXER <-> VIDEO)
    document.getElementById("btnVideoToggle").addEventListener("click", function () {
      if (currentMode === "video") {
        stopCast();
      } else {
        openWindowPicker();
      }
    });

    // Stream Deck swipe target (swipe left/right directly on buttons to switch B1 / B2 / B3!)
    (function bindDeckSwipe() {
      var card = document.getElementById("deckPanelCard");
      if (!card) return;
      var sx = 0, sy = 0, swiping = false;
      function finishSwipe(endX, endY) {
        if (!swiping) return;
        swiping = false;
        var dx = endX - sx;
        var dy = endY - sy;
        if (Math.abs(dx) > 38 && Math.abs(dx) > Math.abs(dy) * 1.15) {
          lastDeckSwipeTs = Date.now();
          stepBank(dx < 0 ? 1 : -1);
        }
      }
      card.addEventListener("touchstart", function (e) {
        if (e.touches.length !== 1) return;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        swiping = true;
      }, { passive: true });
      card.addEventListener("touchend", function (e) {
        if (!e.changedTouches.length) return;
        finishSwipe(e.changedTouches[0].clientX, e.changedTouches[0].clientY);
      }, { passive: true });
      card.addEventListener("mousedown", function (e) {
        sx = e.clientX; sy = e.clientY; swiping = true;
      });
      window.addEventListener("mouseup", function (e) {
        finishSwipe(e.clientX, e.clientY);
      });
    })();

    // Live Snapshot Camera Modal controls
    document.getElementById("btnSnapClose").addEventListener("click", closeSnapshot);
    document.getElementById("btnSnapRefresh").addEventListener("click", refreshSnapshot);

    // Window Picker & Video Deck Controls
    document.getElementById("btnCloseModal").addEventListener("click", function () {
      document.getElementById("winModal").classList.add("hidden");
    });
    document.getElementById("btnRefreshWins").addEventListener("click", fetchWindows);
    document.getElementById("btnPlayClipboardYt").addEventListener("click", playClipboardYouTube);
    document.getElementById("btnCastPick").addEventListener("click", openWindowPicker);
    document.getElementById("btnCastClose").addEventListener("click", stopCast);
    document.getElementById("btnCropMode").addEventListener("click", function () {
      var order = ["yt", "theater", "chromeless", "none"];
      var labels = { yt: "CROP: YT", theater: "CROP: WIDE", chromeless: "CROP: CLEAN", none: "CROP: FULL" };
      castCrop = order[(order.indexOf(castCrop) + 1) % order.length];
      this.textContent = labels[castCrop];
    });
    document.getElementById("btnFitMode").addEventListener("click", function () {
      castFill = !castFill;
      document.getElementById("castStreamImg").classList.toggle("fill-mode", castFill);
      document.getElementById("ytNativeVideo").classList.toggle("fill-mode", castFill);
      this.textContent = castFill ? "FILL" : "FIT";
    });
    document.getElementById("btnCastFull").addEventListener("click", function () {
      castFull = !castFull;
      document.getElementById("castView").classList.toggle("fullscreen", castFull);
      document.body.classList.toggle("video-fullscreen", castFull);
      this.textContent = castFull ? "SPLIT" : "FULL";
      revealCastChrome();
    });
    document.getElementById("castVideoPane").addEventListener("click", function (e) {
      if (e.target && e.target.closest && (e.target.closest(".cast-overlay-bar") || e.target.closest(".yt-control-dock"))) {
        revealCastChrome();
        return;
      }
      var bar = document.getElementById("castOverlayBar");
      var dock = document.getElementById("ytControlDock");
      if (!bar.classList.contains("fade") && (castFull || castMode === "native_yt")) {
        bar.classList.add("fade");
        if (dock) dock.classList.add("fade");
        clearTimeout(castOverlayTimer);
      } else {
        revealCastChrome();
      }
    });

    // Native YouTube PiP Control Dock handlers
    document.getElementById("btnYtPlayPause").addEventListener("click", function (e) { e.stopPropagation(); ytTogglePlayPause(); });
    document.getElementById("btnYtBack10").addEventListener("click", function (e) { e.stopPropagation(); ytSeekDelta(-10); });
    document.getElementById("btnYtFwd10").addEventListener("click", function (e) { e.stopPropagation(); ytSeekDelta(10); });
    document.getElementById("btnYtAudioMode").addEventListener("click", function (e) { e.stopPropagation(); ytToggleAudioMode(); });
    document.getElementById("btnYtSendBack").addEventListener("click", function (e) { e.stopPropagation(); ytSendBackToPC(); });

    (function bindYtScrub() {
      var wrap = document.getElementById("ytScrubWrap");
      if (!wrap) return;
      function pctFromClientX(cx) {
        var r = wrap.getBoundingClientRect();
        return Math.max(0, Math.min(1, (cx - r.left) / Math.max(1, r.width)));
      }
      function previewPct(pct) {
        var fill = document.getElementById("ytScrubFill");
        var thumb = document.getElementById("ytScrubThumb");
        if (fill) fill.style.width = (pct * 100).toFixed(2) + "%";
        if (thumb) thumb.style.left = (pct * 100).toFixed(2) + "%";
        if (ytSession && ytSession.duration > 0) {
          document.getElementById("ytTimeTxt").textContent = fmtYtTime(pct * ytSession.duration) + " / " + fmtYtTime(ytSession.duration);
        }
      }
      function commitPct(pct) {
        if (!ytSession || !ytSession.duration || ytSession.is_live) return;
        ytSeekTo(pct * ytSession.duration);
      }
      wrap.addEventListener("touchstart", function (e) {
        if (!e.touches.length) return;
        e.stopPropagation();
        ytScrubbing = true;
        previewPct(pctFromClientX(e.touches[0].clientX));
      }, { passive: true });
      wrap.addEventListener("touchmove", function (e) {
        if (!ytScrubbing || !e.touches.length) return;
        e.stopPropagation();
        previewPct(pctFromClientX(e.touches[0].clientX));
      }, { passive: true });
      wrap.addEventListener("touchend", function (e) {
        if (!ytScrubbing || !e.changedTouches.length) return;
        e.stopPropagation();
        ytScrubbing = false;
        commitPct(pctFromClientX(e.changedTouches[0].clientX));
      }, { passive: true });
      wrap.addEventListener("click", function (e) {
        e.stopPropagation();
        var pct = pctFromClientX(e.clientX);
        previewPct(pct);
        commitPct(pct);
      });
    })();

    // Keyboard shortcuts (great for testing)
    window.addEventListener("keydown", function (e) {
      if (e.key === "ArrowRight") stepTheme(1);
      else if (e.key === "ArrowLeft") stepTheme(-1);
    });
  }

  // ==================== WINDOW CAST MODE ====================
  function openWindowPicker() {
    document.getElementById("winModal").classList.remove("hidden");
    fetchWindows();
  }

  function fetchWindows() {
    var listEl = document.getElementById("winList");
    listEl.innerHTML = '<div class="win-item"><span class="win-item-title">Scanning Hyperion windows...</span></div>';
    fetch("/api/windows")
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var wins = data.windows || [];
        listEl.innerHTML = "";
        if (!wins.length) {
          listEl.innerHTML = '<div class="win-item"><span class="win-item-title">No visible windows found</span></div>';
          return;
        }
        for (var i = 0; i < wins.length; i++) {
          (function (w) {
            var item = document.createElement("div");
            item.className = "win-item";
            item.innerHTML =
              '<span class="win-item-title">' + escapeHtml(w.title) + "</span>" +
              '<span class="win-item-proc">' + escapeHtml(w.proc || "") + " • " + w.width + "×" + w.height + "</span>";
            item.addEventListener("click", function () {
              startCast(w.hwnd, w.title);
            });
            listEl.appendChild(item);
          })(wins[i]);
        }
      })
      .catch(function () {
        listEl.innerHTML = '<div class="win-item"><span class="win-item-title">Could not reach Hyperion server</span></div>';
      });
  }

  function fmtYtTime(sec) {
    var s = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var r = s % 60;
    var rs = (r < 10 ? "0" : "") + r;
    if (h > 0) return h + ":" + (m < 10 ? "0" : "") + m + ":" + rs;
    return m + ":" + rs;
  }

  function revealCastChrome() {
    var bar = document.getElementById("castOverlayBar");
    var dock = document.getElementById("ytControlDock");
    if (bar) bar.classList.remove("fade");
    if (dock && castMode === "native_yt") dock.classList.remove("fade");
    clearTimeout(castOverlayTimer);
    if (castFull || castMode === "native_yt") {
      castOverlayTimer = setTimeout(function () {
        if (ytScrubbing) return;
        if (bar) bar.classList.add("fade");
        if (dock && !ytPaused) dock.classList.add("fade");
      }, 3800);
    }
  }

  function updateYtAudioBtn() {
    var btn = document.getElementById("btnYtAudioMode");
    if (!btn) return;
    var isPc = ytAudioMode === "pc";
    btn.textContent = isPc ? "🎧 FOCUSRITE" : "🔊 TABLET";
    btn.classList.toggle("pc-mode", isPc);
  }

  function updateYtDockUI() {
    if (!ytSession || castMode !== "native_yt") return;
    var vid = document.getElementById("ytNativeVideo");
    var dur = ytSession.duration || (vid && isFinite(vid.duration) ? vid.duration : 0);
    var cur = (ytAudioMode === "pc" && ytLastPcClock && ytLastPcClock.sid === ytSession.sid)
      ? ytLastPcClock.pos
      : (vid ? vid.currentTime : 0);
    if (!ytScrubbing) {
      var pct = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
      var fill = document.getElementById("ytScrubFill");
      var thumb = document.getElementById("ytScrubThumb");
      if (fill) fill.style.width = (pct * 100).toFixed(2) + "%";
      if (thumb) thumb.style.left = (pct * 100).toFixed(2) + "%";
      var tt = document.getElementById("ytTimeTxt");
      if (tt) tt.textContent = ytSession.is_live ? "● LIVE" : (fmtYtTime(cur) + " / " + fmtYtTime(dur));
    }
    var pp = document.getElementById("btnYtPlayPause");
    if (pp) pp.textContent = ytPaused ? "▶" : "❚❚";
  }

  function ytControlPost(payload) {
    return fetch("/api/yt/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json(); }).catch(function () { return {}; });
  }

  function startNativeYouTube(session) {
    if (!session || !session.video_src) return;
    if (window.LiveIdle && window.LiveIdle.isActive()) window.LiveIdle.exit();
    if (deskPowerSave) setDeskPowerSave(false);

    castLoopActive = false;
    castFramePending = false;
    castHwnd = null;
    castMode = "native_yt";
    ytSession = session;
    ytAudioMode = session.audio_mode === "pc" ? "pc" : "tablet";
    ytPaused = false;
    ytLastPcClock = null;
    ytLastSnapAt = 0;

    document.getElementById("winModal").classList.add("hidden");
    document.getElementById("castWinTitle").textContent = session.title || "YouTube PiP";
    var subEl = document.getElementById("castWinSub");
    if (subEl) subEl.textContent = session.channel || "";
    castFull = false;
    document.getElementById("castView").classList.remove("fullscreen");
    document.body.classList.remove("video-fullscreen");
    document.getElementById("btnCastFull").textContent = "FULL";
    document.getElementById("btnCropMode").style.display = "none";
    document.getElementById("btnFitMode").style.display = "inline-block";
    document.getElementById("btnFitMode").textContent = castFill ? "FILL" : "FIT";
    document.getElementById("castStreamImg").classList.add("hidden");
    document.getElementById("castStreamImg").removeAttribute("src");
    var iframe = document.getElementById("ytIframe");
    iframe.classList.add("hidden");
    iframe.src = "";

    var vid = document.getElementById("ytNativeVideo");
    var aud = document.getElementById("ytNativeAudio");
    var dock = document.getElementById("ytControlDock");
    vid.classList.remove("hidden");
    vid.classList.toggle("fill-mode", castFill);
    dock.classList.remove("hidden");
    updateYtAudioBtn();

    var badge = document.getElementById("ytMetaBadge");
    if (badge) {
      var q = (session.height ? session.height + "p" : "HD") + (session.fps > 35 ? session.fps : "");
      badge.textContent = q + " · NATIVE";
    }

    var startAt = session.is_live ? 0 : Math.max(0, Number(session.start || 0));
    vid.pause();
    aud.pause();
    vid.playbackRate = 1.0;
    vid.muted = (ytAudioMode === "pc") || !!session.split;
    vid.src = session.video_src;
    if (session.split && session.audio_src) {
      aud.src = session.audio_src;
      aud.muted = (ytAudioMode === "pc");
    } else {
      aud.removeAttribute("src");
      aud.load();
    }

    var vidSeeked = false;
    vid.onloadedmetadata = function () {
      if (!vidSeeked && startAt > 0.2 && !session.is_live) {
        vidSeeked = true;
        try { vid.currentTime = startAt; } catch (e) {}
      }
      if (!ytPaused) {
        var pv = vid.play();
        if (pv && pv.catch) pv.catch(function () {});
      }
    };
    if (session.split && session.audio_src) {
      var audSeeked = false;
      aud.onloadedmetadata = function () {
        if (!audSeeked && startAt > 0.2 && !session.is_live) {
          audSeeked = true;
          try { aud.currentTime = startAt; } catch (e) {}
        }
        if (ytAudioMode === "tablet" && !ytPaused) {
          var pa = aud.play();
          if (pa && pa.catch) pa.catch(function () {});
        }
      };
      aud.load();
    }
    vid.load();

    clearInterval(ytSyncTimer);
    ytSyncTimer = setInterval(runYtSyncTick, 140);
    toggleCastView(true);
    revealCastChrome();
    updateYtDockUI();
  }

  function runYtSyncTick() {
    if (castMode !== "native_yt" || !ytSession) return;
    var vid = document.getElementById("ytNativeVideo");
    var aud = document.getElementById("ytNativeAudio");
    updateYtDockUI();
    if (ytScrubbing || ytPaused || !vid || vid.readyState < 2) return;

    var now = Date.now();
    var badge = document.getElementById("ytMetaBadge");
    var q = (ytSession.height ? ytSession.height + "p" : "HD") + (ytSession.fps > 35 ? ytSession.fps : "");

    // Mode A: Native Tablet Speakers (audio element is master clock when split DASH)
    if (ytAudioMode === "tablet") {
      if (ytSession.split && aud && aud.readyState >= 2) {
        if (aud.paused) { var pa = aud.play(); if (pa && pa.catch) pa.catch(function () {}); }
        if (vid.paused) { var pv = vid.play(); if (pv && pv.catch) pv.catch(function () {}); }
        var drift = vid.currentTime - aud.currentTime;
        if (Math.abs(drift) > 0.75 && now - ytLastSnapAt > 1500) {
          ytLastSnapAt = now;
          vid.playbackRate = 1.0;
          try { vid.currentTime = aud.currentTime; } catch (e) {}
        } else if (Math.abs(drift) > 0.035) {
          vid.playbackRate = Math.max(0.92, Math.min(1.08, 1.0 - drift * 0.65));
        } else {
          vid.playbackRate = 1.0;
        }
      } else {
        vid.playbackRate = 1.0;
      }
      if (badge) badge.textContent = q + " · 0ms NATIVE";
      return;
    }

    // Mode B: Focusrite PC Audio (Hyperion sample-accurate audio clock is master)
    var clk = ytLastPcClock;
    if (!clk || clk.sid !== ytSession.sid || clk.mode !== "pc") return;
    if (clk.buffering || clk.paused) {
      if (!vid.paused) vid.pause();
      if (badge) badge.textContent = clk.buffering ? (q + " · SYNCING...") : (q + " · PAUSED");
      return;
    }
    if (clk.playing && vid.paused) {
      var pv2 = vid.play();
      if (pv2 && pv2.catch) pv2.catch(function () {});
    }
    var targetPos = Number(clk.pos || 0) + 0.025;
    var pDrift = vid.currentTime - targetPos;
    if (Math.abs(pDrift) > 0.90 && now - ytLastSnapAt > 1800) {
      ytLastSnapAt = now;
      vid.playbackRate = 1.0;
      try { vid.currentTime = targetPos; } catch (e) {}
      if (badge) badge.textContent = q + " · LOCKING";
    } else if (Math.abs(pDrift) > 0.045) {
      vid.playbackRate = Math.max(0.90, Math.min(1.10, 1.0 - pDrift * 0.55));
      if (badge) badge.textContent = q + " · " + Math.round(Math.abs(pDrift) * 1000) + "ms";
    } else {
      vid.playbackRate = 1.0;
      if (badge) badge.textContent = q + " · LOCKED";
    }
  }

  function ytTogglePlayPause() {
    if (castMode !== "native_yt" || !ytSession) return;
    var vid = document.getElementById("ytNativeVideo");
    var aud = document.getElementById("ytNativeAudio");
    ytPaused = !ytPaused;
    if (ytPaused) {
      vid.pause();
      aud.pause();
      ytControlPost({ action: "pause", pos: vid.currentTime });
    } else {
      var pv = vid.play(); if (pv && pv.catch) pv.catch(function () {});
      if (ytAudioMode === "tablet" && ytSession.split) {
        var pa = aud.play(); if (pa && pa.catch) pa.catch(function () {});
      }
      ytControlPost({ action: "play", pos: vid.currentTime });
    }
    updateYtDockUI();
    revealCastChrome();
  }

  function ytSeekTo(sec) {
    if (castMode !== "native_yt" || !ytSession || ytSession.is_live) return;
    var dur = ytSession.duration || 0;
    var target = Math.max(0, dur > 0 ? Math.min(dur - 0.5, sec) : sec);
    var vid = document.getElementById("ytNativeVideo");
    var aud = document.getElementById("ytNativeAudio");
    ytLastSnapAt = Date.now();
    try { vid.currentTime = target; } catch (e) {}
    if (ytAudioMode === "tablet" && ytSession.split) {
      try { aud.currentTime = target; } catch (e) {}
    } else if (ytAudioMode === "pc") {
      ytControlPost({ action: "seek", pos: target });
    }
    updateYtDockUI();
    revealCastChrome();
  }

  function ytSeekDelta(delta) {
    var vid = document.getElementById("ytNativeVideo");
    if (!vid) return;
    ytSeekTo((vid.currentTime || 0) + delta);
  }

  function ytToggleAudioMode() {
    if (castMode !== "native_yt" || !ytSession) return;
    if (ytSession.is_live) {
      showToast("Live streams use Tablet speakers");
      return;
    }
    var vid = document.getElementById("ytNativeVideo");
    var aud = document.getElementById("ytNativeAudio");
    var pos = vid ? (vid.currentTime || 0) : 0;
    var nextMode = ytAudioMode === "pc" ? "tablet" : "pc";
    ytAudioMode = nextMode;
    updateYtAudioBtn();
    if (nextMode === "pc") {
      vid.muted = true;
      aud.pause();
      aud.muted = true;
      showToast("Audio → Hyperion Focusrite (MEDIA fader)");
    } else {
      vid.muted = !!ytSession.split;
      vid.playbackRate = 1.0;
      if (ytSession.split) {
        aud.muted = false;
        try { aud.currentTime = pos; } catch (e) {}
        if (!ytPaused) { var pa = aud.play(); if (pa && pa.catch) pa.catch(function () {}); }
      }
      showToast("Audio → Shield Tablet Speakers (0ms)");
    }
    ytControlPost({ action: "audio_mode", mode: nextMode, pos: pos });
    revealCastChrome();
  }

  function ytSendBackToPC() {
    if (castMode !== "native_yt" || !ytSession) return;
    var vid = document.getElementById("ytNativeVideo");
    var pos = (ytAudioMode === "pc" && ytLastPcClock && ytLastPcClock.sid === ytSession.sid)
      ? ytLastPcClock.pos
      : (vid ? vid.currentTime : 0);
    showToast("Opening on PC @ " + fmtYtTime(pos));
    ytControlPost({ action: "send_back", pos: pos });
    stopNativeYouTubeLocal();
    toggleCastView(false);
  }

  function stopNativeYouTubeLocal() {
    clearInterval(ytSyncTimer);
    ytSyncTimer = null;
    ytSession = null;
    ytLastPcClock = null;
    ytPaused = false;
    var vid = document.getElementById("ytNativeVideo");
    var aud = document.getElementById("ytNativeAudio");
    var dock = document.getElementById("ytControlDock");
    if (vid) { vid.pause(); vid.removeAttribute("src"); vid.load(); vid.classList.add("hidden"); }
    if (aud) { aud.pause(); aud.removeAttribute("src"); aud.load(); }
    if (dock) dock.classList.add("hidden");
  }

  function playClipboardYouTube() {
    var btn = document.getElementById("btnPlayClipboardYt");
    btn.textContent = "RESOLVING NATIVE 60FPS STREAM...";
    fetch("/api/yt/handoff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from_clipboard: true })
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
      .then(function (res) {
        if (res.ok && res.data && res.data.session) {
          btn.textContent = "▶ PLAY YOUTUBE FROM CLIPBOARD (NATIVE 60FPS · NO LAG)";
          startNativeYouTube(res.data.session);
        } else {
          btn.textContent = "COPY A YOUTUBE LINK ON PC FIRST — THEN TAP HERE";
          setTimeout(function () {
            btn.textContent = "▶ PLAY YOUTUBE FROM CLIPBOARD (NATIVE 60FPS · NO LAG)";
          }, 2600);
        }
      })
      .catch(function () {
        btn.textContent = "COULD NOT RESOLVE YOUTUBE STREAM";
      });
  }

  function startDirectYouTube(videoId) {
    castLoopActive = false;
    castFramePending = false;
    castHwnd = null;
    castMode = "youtube";
    castFull = false;
    document.getElementById("winModal").classList.add("hidden");
    document.getElementById("castWinTitle").textContent = "YouTube Direct (" + videoId + ")";
    document.getElementById("castView").classList.remove("fullscreen");
    document.getElementById("btnCastFull").textContent = "FULL";
    document.getElementById("btnCropMode").style.display = "none";
    document.getElementById("btnFitMode").style.display = "none";
    document.getElementById("castStreamImg").classList.add("hidden");
    var iframe = document.getElementById("ytIframe");
    iframe.classList.remove("hidden");
    iframe.src = "https://www.youtube-nocookie.com/embed/" + encodeURIComponent(videoId) + "?autoplay=1&rel=0&modestbranding=1";
    document.getElementById("castOverlayBar").classList.remove("fade");
    toggleCastView(true);
  }

  function pumpCastFrame() {
    if (!castLoopActive || !castHwnd || castFramePending) return;
    castFramePending = true;
    var img = document.getElementById("castStreamImg");
    var loader = new Image();
    var targetHwnd = castHwnd;
    loader.onload = function () {
      if (castLoopActive && castHwnd === targetHwnd) {
        img.src = loader.src;
      }
      castFramePending = false;
      if (castLoopActive) setTimeout(pumpCastFrame, 50); // ~18-20 fps silky smooth
    };
    loader.onerror = function () {
      castFramePending = false;
      if (castLoopActive) setTimeout(pumpCastFrame, 350);
    };
    loader.src = "/api/window_frame/" + targetHwnd + "?max_w=1280&crop=" + castCrop + "&t=" + Date.now();
  }

  function startCast(hwnd, title) {
    if (castMode === "native_yt") {
      stopNativeYouTubeLocal();
      ytControlPost({ action: "stop" });
    }
    castHwnd = hwnd;
    castMode = "window";
    castFull = false;
    castLoopActive = true;
    castFramePending = false;
    // Auto-select smart crop: pure PiP needs no crop; YouTube Chrome defaults to YT Video Crop (zero tabs/comments/bars!)
    var low = String(title || "").toLowerCase();
    if (low.indexOf("picture-in-picture") !== -1 || low.indexOf("picture in picture") !== -1) {
      castCrop = "none";
      document.getElementById("btnCropMode").textContent = "CROP: FULL";
    } else if (low.indexOf("youtube") !== -1) {
      castCrop = "yt";
      document.getElementById("btnCropMode").textContent = "CROP: YT";
    } else {
      castCrop = "chromeless";
      document.getElementById("btnCropMode").textContent = "CROP: CLEAN";
    }
    castFill = true;
    var img = document.getElementById("castStreamImg");
    img.classList.remove("hidden");
    img.classList.toggle("fill-mode", castFill);
    document.getElementById("btnFitMode").textContent = "FILL";
    document.getElementById("btnCropMode").style.display = "inline-block";
    document.getElementById("btnFitMode").style.display = "inline-block";
    var iframe = document.getElementById("ytIframe");
    iframe.classList.add("hidden");
    iframe.src = "";

    document.getElementById("winModal").classList.add("hidden");
    document.getElementById("castWinTitle").textContent = title;
    document.getElementById("castView").classList.remove("fullscreen");
    document.getElementById("btnCastFull").textContent = "FULL";
    document.getElementById("castOverlayBar").classList.remove("fade");
    toggleCastView(true);
    pumpCastFrame();
  }

  function stopCast() {
    if (castMode === "native_yt") {
      stopNativeYouTubeLocal();
      ytControlPost({ action: "stop" });
    }
    castLoopActive = false;
    castFramePending = false;
    castHwnd = null;
    castFull = false;
    document.body.classList.remove("video-fullscreen");
    document.getElementById("castView").classList.remove("fullscreen");
    document.getElementById("castStreamImg").removeAttribute("src");
    document.getElementById("ytIframe").src = "";
    toggleCastView(false);
  }

  function setMode(mode) {
    currentMode = mode;
    if (mode !== "video") {
      castLoopActive = false;
      castFramePending = false;
      document.body.classList.remove("video-fullscreen");
    } else if (castHwnd && castMode === "window") {
      castLoopActive = true;
      pumpCastFrame();
    }
    document.getElementById("mixerView").style.display = mode === "mixer" ? "flex" : "none";
    document.getElementById("sfxView").classList.toggle("hidden", mode !== "sfx");
    document.getElementById("castView").classList.toggle("hidden", mode !== "video");

    var sBtn = document.getElementById("btnSfxToggle");
    if (sBtn) {
      sBtn.classList.toggle("active", mode === "sfx");
      document.getElementById("sfxBtnLbl").textContent = mode === "sfx" ? "MIXER" : "SFX";
    }
    var vBtn = document.getElementById("btnVideoToggle");
    if (vBtn) {
      vBtn.classList.toggle("active", mode === "video");
      document.getElementById("vidBtnIco").textContent = mode === "video" ? "☰" : "▶";
      document.getElementById("vidBtnLbl").textContent = mode === "video" ? "MIXER" : "VIDEO";
    }
  }

  function showToast(msg) {
    var toast = document.getElementById("deckToast");
    if (!toast) return;
    toast.textContent = String(msg || "");
    toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toast.classList.add("hidden");
    }, 2000);
  }

  function renderSfxVolume() {
    var fill = document.getElementById("sfxVolFill");
    var pct = document.getElementById("sfxVolPct");
    if (fill) fill.style.transform = "scaleX(" + sfxVolume.toFixed(3) + ")";
    if (pct) pct.textContent = Math.round(sfxVolume * 100) + "%";
  }

  function loadDeckButtons() {
    fetch("/api/deck/buttons")
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var all = data.buttons || [];
        customGameThemes = data.game_themes || {};
        bankRules = Array.isArray(data.bank_rules) ? data.bank_rules : [];
        bankNames = Array.isArray(data.bank_names) ? data.bank_names : [];
        deckButtons = [];
        sfxButtons = [];
        for (var i = 0; i < all.length; i++) {
          if (all[i].type === "sound") sfxButtons.push(all[i]);
          else deckButtons.push(all[i]);
        }
        var totalBanks = getTotalBanks();
        var bankWrap = document.getElementById("bankPills");
        if (bankWrap) bankWrap.style.display = totalBanks > 1 ? "flex" : "none";
        var autoBankEl = document.getElementById("btnAutoBank");
        if (autoBankEl) autoBankEl.style.display = totalBanks > 1 ? "inline-block" : "none";
        if (currentBank >= totalBanks) currentBank = 0;
        renderBankPills();
        renderDeckGrid();
        renderSfxFullGrid();
      })
      .catch(function () {});
    fetch("/api/sounds/devices")
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.volume != null) {
          sfxVolume = Number(d.volume);
          renderSfxVolume();
        }
      })
      .catch(function () {});
  }

  function renderSfxFullGrid() {
    var grid = document.getElementById("sfxFullGrid");
    if (!grid) return;
    grid.innerHTML = "";
    var playable = [];
    for (var i = 0; i < sfxButtons.length; i++) {
      if (sfxButtons[i].file !== "__stop__") playable.push(sfxButtons[i]);
    }
    for (var j = 0; j < playable.length; j++) {
      (function (btn) {
        var el = document.createElement("button");
        el.className = "sfx-pad";
        el.innerHTML =
          '<span class="sfx-pad-lbl">' + escapeHtml(btn.label || btn.id) + "</span>" +
          '<span class="sfx-pad-sub">' + escapeHtml(btn.sub || "MEME SFX") + "</span>";
        el.addEventListener("click", function () {
          triggerDeckButton(btn, el);
        });
        grid.appendChild(el);
      })(playable[j]);
    }
  }

  function getTotalBanks() {
    return Math.max(1, Math.ceil(deckButtons.length / BANK_SIZE));
  }

  function getBankLabel(idx) {
    var nm = bankNames[idx];
    if (nm && String(nm).trim()) return String(nm).trim().toUpperCase().slice(0, 12);
    for (var i = 0; i < bankRules.length; i++) {
      if (Number(bankRules[i].bank) === idx && bankRules[i].name) {
        return String(bankRules[i].name).trim().toUpperCase().slice(0, 12);
      }
    }
    return "B" + (idx + 1);
  }

  function updateDeckHeaderTitle() {
    var el = document.getElementById("deckCardTitle");
    if (!el) return;
    var lbl = getBankLabel(currentBank);
    el.textContent = lbl === ("B" + (currentBank + 1)) ? "STREAM DECK" : ("DECK · " + lbl);
  }

  function resolveContextBank(activeProc, activeGame) {
    var total = getTotalBanks();
    if (total <= 1) return null;
    var procLow = String(activeProc || "").toLowerCase().replace(/\.exe$/, "").trim();
    var gameLow = String(activeGame || "").toLowerCase().trim();
    var rules = bankRules.length ? bankRules : DEFAULT_BANK_RULES;

    for (var i = 0; i < rules.length; i++) {
      var r = rules[i];
      var targetBank = Number(r.bank);
      if (isNaN(targetBank) || targetBank < 0 || targetBank >= total) continue;
      var list = Array.isArray(r.match) ? r.match : [];
      for (var j = 0; j < list.length; j++) {
        var kw = String(list[j] || "").toLowerCase().replace(/\.exe$/, "").trim();
        if (!kw) continue;
        if ((procLow && procLow.indexOf(kw) !== -1) || (gameLow && gameLow !== "standby" && gameLow.indexOf(kw) !== -1)) {
          return { bank: targetBank, name: r.name || getBankLabel(targetBank) };
        }
      }
    }
    if (gameLow && gameLow !== "standby" && IGNORED_AUTO_PROCS.indexOf(gameLow) === -1) {
      return { bank: 0, name: getBankLabel(0) };
    }
    return null;
  }

  function renderBankPills() {
    var wrap = document.getElementById("bankPills");
    if (!wrap) return;
    var total = getTotalBanks();
    wrap.innerHTML = "";
    for (var i = 0; i < total; i++) {
      (function (idx) {
        var btn = document.createElement("button");
        btn.className = "bank-pill" + (idx === currentBank ? " active" : "");
        btn.setAttribute("data-bank", String(idx));
        btn.textContent = "B" + (idx + 1);
        btn.title = getBankLabel(idx);
        btn.addEventListener("click", function (e) {
          e.stopPropagation();
          setBank(idx, idx > currentBank ? 1 : -1);
        });
        wrap.appendChild(btn);
      })(i);
    }
    updateDeckHeaderTitle();
  }

  function setBank(idx, slideDir) {
    var total = getTotalBanks();
    if (total <= 1) return;
    var next = (idx + total) % total;
    if (next === currentBank) return;
    currentBank = next;
    var pills = document.querySelectorAll("#bankPills .bank-pill");
    for (var j = 0; j < pills.length; j++) {
      pills[j].classList.toggle("active", j === currentBank);
    }
    updateDeckHeaderTitle();
    renderDeckGrid(slideDir);
  }

  function stepBank(dir) {
    setBank(currentBank + dir, dir);
  }

  function renderDeckGrid(slideDir) {
    var grid = document.getElementById("deckGrid");
    if (!grid) return;
    grid.classList.remove("slide-left", "slide-right");
    grid.innerHTML = "";
    var start = currentBank * BANK_SIZE;
    var slice = deckButtons.slice(start, start + BANK_SIZE);
    for (var i = 0; i < slice.length; i++) {
      (function (btn) {
        var el = document.createElement("button");
        el.className = "deck-key";
        el.id = "dkey-" + btn.id;
        var path = ICON_PATHS[btn.icon] || ICON_PATHS.sparkles;
        el.innerHTML =
          '<span class="deck-key-dot"></span>' +
          '<svg class="deck-key-svg" viewBox="0 0 24 24"><path d="' + path + '"/></svg>' +
          '<span class="deck-key-lbl">' + escapeHtml(btn.label || btn.id) + "</span>" +
          '<span class="deck-key-sub" id="dsub-' + btn.id + '">' + escapeHtml(btn.sub || "") + "</span>";
        el.addEventListener("click", function () {
          if (Date.now() - lastDeckSwipeTs < 340) return;
          triggerDeckButton(btn, el);
        });
        grid.appendChild(el);
      })(slice[i]);
    }
    if (slideDir) {
      void grid.offsetWidth;
      grid.classList.add(slideDir > 0 ? "slide-left" : "slide-right");
    }
    syncDeckButtonBadges();
  }

  function syncDeckButtonBadges() {
    for (var i = 0; i < deckButtons.length; i++) {
      var b = deckButtons[i];
      var el = document.getElementById("dkey-" + b.id);
      var sub = document.getElementById("dsub-" + b.id);
      if (!el || !sub) continue;

      el.classList.remove("state-alert", "state-online", "state-sleep");
      if (b.id === "discord_mute" && channelMap.discord) {
        el.classList.toggle("state-alert", !!channelMap.discord.muted);
        sub.textContent = channelMap.discord.muted ? "MUTED" : (channelMap.discord.active ? "VOICE LIVE" : "STANDBY");
      } else if (b.id === "mic_mute" && channelMap.mic) {
        el.classList.toggle("state-alert", !!channelMap.mic.muted);
        sub.textContent = channelMap.mic.muted ? "MUTED" : "LIVE INPUT";
      } else if (b.id === "master_mute" && channelMap.master) {
        el.classList.toggle("state-alert", !!channelMap.master.muted);
        sub.textContent = channelMap.master.muted ? "SILENCED" : lastOutputLabel;
      } else if (b.id === "output_switch") {
        sub.textContent = lastOutputLabel;
      } else if (b.id === "discord_mic_mute") {
        if (discordBridgeActive) {
          el.classList.add(discordBridgeMuted ? "state-alert" : "state-online");
          sub.textContent = discordBridgeMuted ? "DISCORD MUTED" : "BRIDGE LIVE";
        } else {
          sub.textContent = "HOTKEY MODE";
        }
      } else if (b.id === "voice_agy") {
        if (voiceAgyStatus === "recording") {
          el.classList.add("state-online");
          sub.textContent = "LISTENING · STOP";
        } else if (voiceAgyStatus === "transcribing" || voiceAgyStatus === "sending") {
          el.classList.add("state-sleep");
          sub.textContent = voiceAgyStatus.toUpperCase() + "...";
        } else {
          sub.textContent = "TAP TO SPEAK";
        }
      } else if (b.id === "wake_sheldon" && sheldonOnline !== null) {
        el.classList.add(sheldonOnline ? "state-online" : "state-sleep");
        sub.textContent = sheldonOnline ? "SHELDON ONLINE" : "ASLEEP · TAP WAKE";
      }
    }
  }

  function triggerDeckButton(btn, el) {
    el.classList.add("firing");
    setTimeout(function () { el.classList.remove("firing"); }, 220);

    if (btn.type === "snapshot") {
      openSnapshot(btn);
      return;
    }
    if (btn.type === "idle_show") {
      enterIdleShowcase(true, typeof btn.scene === "number" ? btn.scene : undefined);
      return;
    }

    fetch("/api/deck/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: btn.id })
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        showToast((btn.label || "ACTION") + " — " + (res.message || "DONE"));
      })
      .catch(function () {
        showToast("FAILED TO TRIGGER " + (btn.label || btn.id));
      });
  }

  function openSnapshot(btn) {
    activeSnapBtn = btn;
    document.getElementById("snapTitle").textContent = btn.label || "CAMERA PEEK";
    document.getElementById("snapModal").classList.remove("hidden");
    refreshSnapshot();
    clearInterval(snapTimer);
    snapTimer = setInterval(refreshSnapshot, 3500);
  }

  function refreshSnapshot() {
    if (!activeSnapBtn) return;
    document.getElementById("snapImg").src = "/api/deck/snapshot/" + encodeURIComponent(activeSnapBtn.id) + "?t=" + Date.now();
  }

  function closeSnapshot() {
    activeSnapBtn = null;
    clearInterval(snapTimer);
    document.getElementById("snapModal").classList.add("hidden");
    document.getElementById("snapImg").removeAttribute("src");
  }

  function toggleCastView(show) {
    castActive = !!show;
    setMode(show ? "video" : "mixer");
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // ==================== WEBSOCKET + STATE SYNC ====================
  function sendCommand(payload) {
    if (ws && wsConnected && ws.readyState === 1) {
      ws.send(JSON.stringify(payload));
    } else {
      fetch("/api/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).catch(function () {});
    }
  }

  function updateChannelVisual(ch) {
    var dom = channelDom[ch.id];
    if (!dom || !dom.strip) return;

    var pct = Math.round(ch.volume * 100);
    var vol = ch.volume;
    var muted = !!ch.muted;
    var active = !!ch.active;
    var sub = ch.sub || "";
    var prev = lastVis[ch.id] || {};

    if (prev.muted !== muted) {
      dom.strip.classList.toggle("is-muted", muted);
      if (dom.mute) dom.mute.textContent = muted ? "MUTED" : "MUTE";
      if (dom.mmute) {
        dom.mmute.classList.toggle("muted", muted);
        dom.mmute.textContent = muted ? "MUTED" : "MUTE";
      }
    }
    if (prev.active !== active) {
      dom.strip.classList.toggle("standby", !active);
    }
    if (prev.sub !== sub && dom.sub) {
      dom.sub.textContent = sub;
    }
    if (prev.pct !== pct || prev.muted !== muted) {
      var txt = muted ? "MUTE" : pct + "%";
      if (dom.pct) dom.pct.textContent = txt;
      if (dom.mpct) dom.mpct.textContent = txt;
      if (dom.fill) dom.fill.style.transform = "scaleY(" + (1.0 - vol).toFixed(3) + ")";
      if (dom.knob) {
        var rh = dom.railH || 280;
        var yPx = ((1.0 - vol) * rh).toFixed(1);
        dom.knob.style.transform = "translate3d(0," + yPx + "px,0)";
      }
      if (dom.mfill) dom.mfill.style.transform = "scaleX(" + vol.toFixed(3) + ")";
    }

    // Live VU column + peak hold (pure GPU transform, only when mixer visible)
    var pk = Math.min(1, Math.max(0, ch.peak || 0));
    var now = Date.now();
    var hold = peakHolds[ch.id] || { val: 0, ts: 0 };
    if (pk >= hold.val) {
      hold.val = pk;
      hold.ts = now;
    } else if (now - hold.ts > 450) {
      hold.val = Math.max(pk, hold.val - 0.035);
    }
    peakHolds[ch.id] = hold;

    var pkQ = Math.round(pk * 100);
    var hdQ = Math.round(hold.val * 100);
    if (currentMode === "mixer") {
      if (prev.pkQ !== pkQ && dom.vu) {
        dom.vu.style.transform = "scaleY(" + (pkQ / 100).toFixed(2) + ")";
      }
      if (prev.hdQ !== hdQ && dom.vup) {
        var vh = dom.vuH || 280;
        var capY = ((1.0 - hdQ / 100) * (vh - 4)).toFixed(1);
        dom.vup.style.transform = "translate3d(0," + capY + "px,0)";
      }
    }

    lastVis[ch.id] = { muted: muted, active: active, sub: sub, pct: pct, pkQ: pkQ, hdQ: hdQ };
  }

  function renderAllChannels() {
    for (var i = 0; i < CHANNELS.length; i++) {
      updateChannelVisual(CHANNELS[i]);
    }
  }

  function applyServerState(state) {
    if (!state) return;
    var chs = state.channels || [];
    for (var i = 0; i < chs.length; i++) {
      var incoming = chs[i];
      var local = channelMap[incoming.id];
      if (!local) continue;
      local.sub = incoming.sub;
      local.active = incoming.active;
      local.peak = incoming.peak || 0;
      if (!draggingChannels[incoming.id]) {
        local.volume = incoming.volume;
        local.muted = incoming.muted;
      }
      updateChannelVisual(local);
    }

    masterPeak = channelMap.master ? channelMap.master.peak : 0;
    micPeak = channelMap.mic ? channelMap.mic.peak : 0;
    discordPeak = channelMap.discord ? channelMap.discord.peak : 0;
    gamePeak = channelMap.game ? channelMap.game.peak : 0;

    if (state.output_name) {
      lastOutputLabel = (channelMap.master && channelMap.master.sub) ? channelMap.master.sub : state.output_name.slice(0, 14).toUpperCase();
      var outEl = document.getElementById("outputName");
      if (outEl) outEl.textContent = lastOutputLabel;
    }

    var tele = state.telemetry || {};
    document.getElementById("teleCpu").textContent = (tele.cpu != null ? tele.cpu : "--") + "%";
    document.getElementById("teleGpu").textContent = tele.gpu_temp != null ? tele.gpu_temp + "°C" : "--°";
    if (tele.sheldon_online !== undefined) {
      sheldonOnline = tele.sheldon_online;
    }
    if (tele.discord_mic_bridge !== undefined) {
      discordBridgeActive = !!tele.discord_mic_bridge;
      discordBridgeMuted = !!tele.discord_mic_muted;
    }
    if (tele.voice_agy_status !== undefined) {
      voiceAgyStatus = tele.voice_agy_status;
    }
    var activeGameSub = (channelMap.game && channelMap.game.active && channelMap.game.sub) ? String(channelMap.game.sub) : "";
    var fgProc = tele.active_proc ? String(tele.active_proc) : "";

    if (autoThemeEnabled) {
      var themeCandidate = activeGameSub || fgProc;
      if (themeCandidate && themeCandidate !== lastAutoGame) {
        var matched = resolveGameTheme(themeCandidate);
        if (matched) {
          lastAutoGame = themeCandidate;
          if (matched !== currentTheme) {
            setTheme(matched);
            showToast("AUTO THEME: " + matched.toUpperCase() + " (" + themeCandidate.replace(/\.exe$/i, "").toUpperCase() + ")");
          }
        }
      }
    }

    if (autoBankEnabled && getTotalBanks() > 1) {
      var ctxKey = fgProc + "|" + activeGameSub;
      if (ctxKey !== lastAutoBankContext) {
        lastAutoBankContext = ctxKey;
        var ctxMatch = resolveContextBank(fgProc, activeGameSub);
        if (ctxMatch && ctxMatch.bank !== currentBank) {
          setBank(ctxMatch.bank, ctxMatch.bank > currentBank ? 1 : -1);
          showToast("AUTO BANK: B" + (ctxMatch.bank + 1) + " · " + String(ctxMatch.name || "").toUpperCase());
        }
      }
    }

    if (state.yt_state) {
      ytLastPcClock = state.yt_state;
    }
    if (window.LiveIdle) {
      window.LiveIdle.updateData({
        theme: currentTheme,
        outputName: state.output_name || lastOutputLabel,
        activeGame: (channelMap.game && channelMap.game.active) ? channelMap.game.sub : "STANDBY",
        telemetry: tele,
        peaks: { master: masterPeak, game: gamePeak, discord: discordPeak, mic: micPeak }
      });
    }
    if (typeof tele.desk_awake === "boolean") {
      if (!tele.desk_awake) {
        if (Date.now() >= manualWakeUntil) setDeskPowerSave(true);
      } else {
        manualWakeUntil = 0;
        setDeskPowerSave(false);
      }
    }
    syncDeckButtonBadges();
  }

  function setDeskPowerSave(sleepNow) {
    var next = !!sleepNow;
    if (next === deskPowerSave) return;
    deskPowerSave = next;
    var curtain = document.getElementById("sleepCurtain");
    if (curtain) curtain.classList.toggle("hidden", !deskPowerSave);
    if (window.LiveIdle && window.LiveIdle.setPowerSave) {
      window.LiveIdle.setPowerSave(deskPowerSave);
    }
    try {
      if (window.AndroidDeck && typeof window.AndroidDeck.setAwake === "function") {
        window.AndroidDeck.setAwake(!deskPowerSave);
      }
    } catch (e) {}
    if (!deskPowerSave) {
      lastTouchTs = Date.now();
      lastFxFrame = 0;
      updateClock();
      if (!fxLoopRunning) {
        fxLoopRunning = true;
        requestAnimationFrame(drawFx);
      }
    }
  }
  window._setDeskPowerSave = setDeskPowerSave;

  function connectWS() {
    var proto = location.protocol === "https:" ? "wss://" : "ws://";
    ws = new WebSocket(proto + location.host + "/ws");
    var dot = document.getElementById("wsDot");
    ws.onopen = function () {
      wsConnected = true;
      dot.classList.add("online");
      if (wsDisconnectTimer) { clearTimeout(wsDisconnectTimer); wsDisconnectTimer = null; }
      setDeskPowerSave(false);
    };
    ws.onmessage = function (ev) {
      try {
        var data = JSON.parse(ev.data);
        if (data && data.event === "reload") {
          location.reload();
          return;
        }
        if (data && data.event === "yt_handoff" && data.session) {
          startNativeYouTube(data.session);
          showToast("▶ " + (data.session.title || "YouTube PiP").slice(0, 36));
          return;
        }
        if (data && data.event === "yt_stop") {
          if (castMode === "native_yt") {
            stopNativeYouTubeLocal();
            toggleCastView(false);
          }
          return;
        }
        applyServerState(data);
      } catch (e) {}
    };
    ws.onclose = function () {
      wsConnected = false;
      dot.classList.remove("online");
      if (!wsDisconnectTimer && !deskPowerSave) {
        wsDisconnectTimer = setTimeout(function () {
          wsDisconnectTimer = null;
          if (!wsConnected && Date.now() >= manualWakeUntil) setDeskPowerSave(true);
        }, 15000);
      }
      setTimeout(connectWS, deskPowerSave ? 8000 : 1500);
    };
    ws.onerror = function () {
      try { ws.close(); } catch (e) {}
    };
  }

  // ==================== CLOCK UPDATER ====================
  function updateClock() {
    if (deskPowerSave) return;
    var now = new Date();
    var h = now.getHours();
    var h12 = h % 12;
    if (h12 === 0) h12 = 12;
    var hs = (h12 < 10 ? "0" : "") + h12;
    var ms = (now.getMinutes() < 10 ? "0" : "") + now.getMinutes();
    var ss = (now.getSeconds() < 10 ? "0" : "") + now.getSeconds();

    document.getElementById("nx0").textContent = hs[0];
    document.getElementById("nx1").textContent = hs[1];
    document.getElementById("nx2").textContent = ms[0];
    document.getElementById("nx3").textContent = ms[1];
    document.getElementById("nx4").textContent = ss[0];
    document.getElementById("nx5").textContent = ss[1];

    var gnIds = ["gn0", "gn1", "gn2", "gn3", "gn4", "gn5"];
    var gDigits = [hs[0], hs[1], ms[0], ms[1], ss[0], ss[1]];
    for (var gi = 0; gi < 6; gi++) {
      var ge = document.getElementById(gnIds[gi]);
      if (ge) ge.textContent = gDigits[gi];
    }

    document.getElementById("clockTime").textContent = hs + ":" + ms;
    document.getElementById("clockSec").textContent = ":" + ss;

    var days = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
    var months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
    var dateStr = days[now.getDay()] + " • " + months[now.getMonth()] + " " + now.getDate();
    document.getElementById("clockDate").textContent = dateStr;
    if (window.LiveIdle) {
      window.LiveIdle.updateClock(hs + ":" + ms, dateStr);
    }
  }

  // ==================== OPTIMIZED 30FPS SPRITE-BASED CANVAS ENGINE ====================
  var fxCanvas = document.getElementById("fxCanvas");
  var fxCtx = fxCanvas.getContext("2d");
  var gCanvas = document.getElementById("gaugeCanvas");
  var gCtx = gCanvas.getContext("2d");
  var fxW = 960;
  var fxH = 600;
  var lastFxFrame = 0;
  var lastTouchTs = Date.now();

  function enterIdleShowcase(manual, targetScene) {
    if (currentMode === "video" || !window.LiveIdle) return;
    window.LiveIdle.enter(!!manual, targetScene);
  }

  function markActive() {
    lastTouchTs = Date.now();
  }
  window.addEventListener("touchstart", markActive, { passive: true });
  window.addEventListener("mousedown", markActive, { passive: true });

  // Pre-bake tiny radial glow sprites ONCE at startup (eliminates 45+ createRadialGradient calls/frame!)
  function makeGlowSprite(size, inner, mid, outer) {
    var c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    var ctx = c.getContext("2d");
    var r = size * 0.5;
    var g = ctx.createRadialGradient(r, r, 0.5, r, r, r);
    g.addColorStop(0, inner);
    g.addColorStop(0.45, mid);
    g.addColorStop(1, outer);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    return c;
  }

  var sprWarm = makeGlowSprite(32, "rgba(255,248,195,0.95)", "rgba(246,200,95,0.45)", "rgba(246,200,95,0)");
  var sprMint = makeGlowSprite(32, "rgba(215,255,238,0.92)", "rgba(110,231,183,0.42)", "rgba(110,231,183,0)");
  var sprAmber = makeGlowSprite(28, "rgba(255,215,130,0.9)", "rgba(255,120,25,0.38)", "rgba(255,100,15,0)");
  var sprArcane = makeGlowSprite(32, "rgba(220,245,255,0.95)", "rgba(56,189,248,0.46)", "rgba(56,189,248,0)");
  var sprCrimson = makeGlowSprite(28, "rgba(255,190,170,0.92)", "rgba(224,49,49,0.45)", "rgba(224,49,49,0)");
  var sprLantern = makeGlowSprite(96, "rgba(255,218,118,0.72)", "rgba(255,175,55,0.26)", "rgba(255,160,40,0)");
  var sprCloud = makeGlowSprite(64, "rgba(195,228,238,0.34)", "rgba(195,228,238,0.13)", "rgba(195,228,238,0)");

  // Pre-baked vertical gradient strips (1x128) — 1 drawImage = 0.05ms, lush full-width glow!
  function makeVStrip(h, c0, c1, c2) {
    var c = document.createElement("canvas");
    c.width = 2; c.height = h;
    var ctx = c.getContext("2d");
    var g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, c0); g.addColorStop(0.5, c1); g.addColorStop(1, c2);
    ctx.fillStyle = g; ctx.fillRect(0, 0, 2, h);
    return c;
  }
  var sprNixieTop = makeVStrip(128, "rgba(255,115,20,0.78)", "rgba(255,95,15,0.22)", "rgba(255,95,15,0)");
  var sprNixieBot = makeVStrip(128, "rgba(255,95,15,0)", "rgba(255,95,15,0.22)", "rgba(255,110,18,0.72)");
  var sprCyberScan = makeVStrip(96, "rgba(0,240,255,0)", "rgba(0,240,255,0.45)", "rgba(0,240,255,0)");
  var sprOwScan = makeVStrip(80, "rgba(249,158,26,0)", "rgba(249,158,26,0.38)", "rgba(249,158,26,0)");
  var sprAuspexScan = makeVStrip(88, "rgba(74,222,128,0)", "rgba(74,222,128,0.30)", "rgba(74,222,128,0)");

  function resizeCanvases() {
    // Ambient FX at 0.75x CSS res = 4x less pixel fillrate on Tegra K1 while soft glows look identical!
    var fxScale = 0.75;
    fxW = window.innerWidth;
    fxH = window.innerHeight;
    fxCanvas.width = Math.floor(fxW * fxScale);
    fxCanvas.height = Math.floor(fxH * fxScale);
    fxCtx.setTransform(fxScale, 0, 0, fxScale, 0, 0);

    var gr = gCanvas.getBoundingClientRect();
    if (gr.width > 0 && gr.height > 0) {
      gCanvas.width = Math.floor(gr.width);
      gCanvas.height = Math.floor(gr.height);
      gCtx.setTransform(1, 0, 0, 1, 0, 0);
    }

    // Re-measure rail heights cleanly on resize
    for (var i = 0; i < CHANNELS.length; i++) {
      var id = CHANNELS[i].id;
      var dom = channelDom[id];
      if (dom && dom.rail && dom.rail.clientHeight > 20) {
        dom.railH = dom.rail.clientHeight;
        var vuCol = dom.rail.parentNode.querySelector(".vu-column");
        if (vuCol && vuCol.clientHeight > 20) dom.vuH = vuCol.clientHeight;
      }
      delete lastVis[id];
    }
    renderAllChannels();
  }

  function drawFx(t) {
    if (deskPowerSave) {
      fxLoopRunning = false;
      return;
    }
    fxLoopRunning = true;
    requestAnimationFrame(drawFx);

    // Pause ambient canvas while dragging faders so touch tracking gets 100% of Tegra K1 @ 60fps!
    if (activeDragCount > 0 || currentMode === "video") return;

    // Auto-launch 4-Scene Living Desk Console after 2.5 minutes of inactivity!
    var idleActive = window.LiveIdle && window.LiveIdle.isActive();
    var idleMs = Date.now() - lastTouchTs;
    if (idleMs > 150000 && !idleActive) {
      enterIdleShowcase(false);
      idleActive = true;
    }

    if (t - lastFxFrame < 33) return;
    lastFxFrame = t;

    var breath = 0.08 + 0.05 * Math.sin(t * 0.0022) + 0.03 * Math.sin(t * 0.0053);
    var energy = Math.max(breath, masterPeak * 0.95 + discordPeak * 0.3 + gamePeak * 0.35);

    if (idleActive) {
      window.LiveIdle.tick(t, energy);
      return;
    }

    var w = fxW;
    var h = fxH;
    fxCtx.clearRect(0, 0, w, h);

    waveHistory.push(energy);
    if (waveHistory.length > 72) waveHistory.shift();

    if (currentTheme === "nixie") {
      // Lush breathing warm-amber vacuum-tube underglow via pre-baked 1-draw sprite strips!
      var glow = 0.42 + energy * 0.48 + 0.1 * Math.sin(t * 0.0038);
      fxCtx.globalAlpha = Math.min(1, glow);
      fxCtx.drawImage(sprNixieTop, 0, 0, w, 130);
      fxCtx.drawImage(sprNixieBot, 0, h - 120, w, 120);

      // Rising incandescent ember motes via pre-baked sprite (all 26!)
      for (var i = 0; i < motes.length; i++) {
        var m = motes[i];
        m.y += m.vy * (1.5 + energy * 2.4);
        if (m.y < -0.02) { m.y = 1.02; m.x = Math.random(); }
        var mx = m.x * w + Math.sin(t * 0.0012 + m.phase) * 18;
        var my = m.y * h;
        var sz = m.r * (8.5 + energy * 3);
        fxCtx.globalAlpha = 0.42 + 0.52 * (0.5 + 0.5 * Math.sin(t * 0.0032 + m.phase));
        fxCtx.drawImage(sprAmber, mx - sz * 0.5, my - sz * 0.5, sz, sz);
      }
      fxCtx.globalAlpha = 1;
    } else if (currentTheme === "ghibli") {
      // Drifting painted clouds via pre-baked sprite
      for (var c = 0; c < clouds.length; c++) {
        var cl = clouds[c];
        cl.x += cl.speed * 1.8;
        if (cl.x > 1.2) cl.x = -0.25;
        fxCtx.globalAlpha = cl.alpha * 2.6;
        fxCtx.drawImage(sprCloud, (cl.x - cl.w * 0.5) * w, (cl.y - cl.h) * h, cl.w * w, cl.h * h * 2.3);
      }

      // Warm flickering corner lantern halos via pre-baked sprite
      fxCtx.globalAlpha = 0.65 + 0.18 * Math.sin(t * 0.007) + 0.09 * Math.sin(t * 0.019) + energy * 0.25;
      fxCtx.drawImage(sprLantern, w * 0.06 - 140, h * 0.87 - 140, 280, 280);
      fxCtx.drawImage(sprLantern, w * 0.94 - 140, h * 0.87 - 140, 280, 280);

      // All 38 glowing golden & mint fireflies via pre-baked sprites (zero gradients!)
      for (var f = 0; f < fireflies.length; f++) {
        var ff = fireflies[f];
        ff.x += (ff.vx + Math.sin(t * 0.0009 + ff.phase) * 0.00022) * 1.6;
        ff.y += ff.vy * (1.6 + energy * 2.6);
        if (ff.x < -0.02) ff.x = 1.02;
        if (ff.x > 1.02) ff.x = -0.02;
        if (ff.y < 0.05) { ff.y = 0.94; ff.x = Math.random(); }
        if (ff.y > 0.96) ff.y = 0.08;

        fxCtx.globalAlpha = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * 0.003 * ff.speed + ff.phase));
        var fsz = ff.r * (7.5 + energy * 6);
        fxCtx.drawImage(ff.warm ? sprWarm : sprMint, ff.x * w - fsz * 0.5, ff.y * h - fsz * 0.5, fsz, fsz);
      }
      fxCtx.globalAlpha = 1;
    } else if (currentTheme === "cyberpunk") {
      // Holographic cyan scanline sweep via pre-baked 1-draw sprite!
      var scanY = ((t * 0.06) % (h + 110)) - 96;
      fxCtx.globalAlpha = 0.22 + energy * 0.28;
      fxCtx.drawImage(sprCyberScan, 0, scanY, w, 96);
      fxCtx.globalAlpha = 1;

      // All 18 sleek perimeter fiber-optic tracer streaks with bright glowing tips
      var pad = 16;
      fxCtx.lineWidth = 2.4;
      for (var p = 0; p < packets.length; p++) {
        var pk = packets[p];
        pk.t = (pk.t + pk.speed * (1.6 + energy * 1.8)) % 1;
        var px = 0, py = 0, tx = 0, ty = 0;
        var tail = 36;
        if (pk.edge === 0) { px = pad + pk.t * (w - pad * 2); py = pad; tx = px - tail; ty = py; }
        else if (pk.edge === 1) { px = w - pad; py = pad + pk.t * (h - pad * 2); tx = px; ty = py - tail; }
        else if (pk.edge === 2) { px = w - pad - pk.t * (w - pad * 2); py = h - pad; tx = px + tail; ty = py; }
        else { px = pad; py = h - pad - pk.t * (h - pad * 2); tx = px; ty = py + tail; }

        fxCtx.strokeStyle = pk.magenta ? "rgba(255, 42, 133, 0.85)" : "rgba(0, 240, 255, 0.85)";
        fxCtx.beginPath();
        fxCtx.moveTo(tx, ty);
        fxCtx.lineTo(px, py);
        fxCtx.stroke();

        fxCtx.fillStyle = "#ffffff";
        fxCtx.fillRect(px - 2, py - 2, 4, 4);
      }
    } else if (currentTheme === "wow") {
      // World of Warcraft: drifting golden & arcane blue rune motes
      for (var wi2 = 0; wi2 < motes.length; wi2++) {
        var wm = motes[wi2];
        wm.y += wm.vy * (1.2 + energy * 2.0);
        if (wm.y < -0.02) { wm.y = 1.02; wm.x = Math.random(); }
        var wmx = wm.x * w + Math.sin(t * 0.0014 + wm.phase) * 22;
        var wmy = wm.y * h;
        var wsz = wm.r * (9 + energy * 4);
        fxCtx.globalAlpha = 0.36 + 0.54 * (0.5 + 0.5 * Math.sin(t * 0.0028 + wm.phase));
        fxCtx.drawImage((wi2 % 2 === 0) ? sprWarm : sprArcane, wmx - wsz * 0.5, wmy - wsz * 0.5, wsz, wsz);
      }
      fxCtx.globalAlpha = 1;
    } else if (currentTheme === "overwatch") {
      // Overwatch: clean amber tactical scan sweep + corner pulse chevrons
      var owY = ((t * 0.05) % (h + 100)) - 80;
      fxCtx.globalAlpha = 0.16 + energy * 0.24;
      fxCtx.drawImage(sprOwScan, 0, owY, w, 80);
      fxCtx.globalAlpha = 1;

      var opad = 14;
      fxCtx.lineWidth = 2.2;
      for (var op = 0; op < packets.length; op++) {
        var opk = packets[op];
        opk.t = (opk.t + opk.speed * (1.4 + energy * 1.5)) % 1;
        var opx = 0, opy = 0, otx = 0, oty = 0;
        var otail = 30;
        if (opk.edge === 0) { opx = opad + opk.t * (w - opad * 2); opy = opad; otx = opx - otail; oty = opy; }
        else if (opk.edge === 1) { opx = w - opad; opy = opad + opk.t * (h - opad * 2); otx = opx; oty = opy - otail; }
        else if (opk.edge === 2) { opx = w - opad - opk.t * (w - opad * 2); opy = h - opad; otx = opx + otail; oty = opy; }
        else { opx = opad; opy = h - opad - opk.t * (h - opad * 2); otx = opx; oty = opy + otail; }
        fxCtx.strokeStyle = opk.magenta ? "rgba(56, 217, 255, 0.8)" : "rgba(249, 158, 26, 0.85)";
        fxCtx.beginPath();
        fxCtx.moveTo(otx, oty);
        fxCtx.lineTo(opx, opy);
        fxCtx.stroke();
      }
    } else if (currentTheme === "warhammer") {
      // Warhammer 40K: auspex green scanline + rising crimson forge embers
      var whY = ((t * 0.038) % (h + 100)) - 88;
      fxCtx.globalAlpha = 0.18 + energy * 0.22;
      fxCtx.drawImage(sprAuspexScan, 0, whY, w, 88);
      for (var wh = 0; wh < motes.length; wh++) {
        var whm = motes[wh];
        whm.y += whm.vy * (1.5 + energy * 2.5);
        if (whm.y < -0.02) { whm.y = 1.02; whm.x = Math.random(); }
        var whx = whm.x * w + Math.sin(t * 0.0018 + whm.phase) * 14;
        var why = whm.y * h;
        var whsz = whm.r * (8 + energy * 3.5);
        fxCtx.globalAlpha = 0.4 + 0.5 * (0.5 + 0.5 * Math.sin(t * 0.0036 + whm.phase));
        fxCtx.drawImage((wh % 3 === 0) ? sprAmber : sprCrimson, whx - whsz * 0.5, why - whsz * 0.5, whsz, whsz);
      }
      fxCtx.globalAlpha = 1;
    }

    if (currentMode === "mixer") {
      drawGauge(t, energy);
    }
  }

  // ==================== SIDEBAR LIVE ANIMATED GAUGE ====================
  function drawGauge(t, energy) {
    var gr = gCanvas.getBoundingClientRect();
    var gw = gr.width;
    var gh = gr.height;
    if (gw <= 0 || gh <= 0) return;

    gCtx.clearRect(0, 0, gw, gh);

    if (currentTheme === "nixie") {
      // Dual Analog Needle VU Meter (Warm Amber Backlit Studio Dial)
      var bg = gCtx.createRadialGradient(gw * 0.5, gh * 1.1, 10, gw * 0.5, gh * 0.8, gw * 0.7);
      bg.addColorStop(0, "rgba(255, 145, 45, 0.34)");
      bg.addColorStop(1, "rgba(24, 14, 7, 0.92)");
      gCtx.fillStyle = bg;
      gCtx.fillRect(0, 0, gw, gh);

      // Curved scale arc
      var cx = gw * 0.5;
      var cy = gh * 1.08;
      var rad = Math.min(gw * 0.44, gh * 0.88);
      gCtx.lineWidth = 2;
      for (var i = 0; i <= 14; i++) {
        var frac = i / 14;
        var ang = Math.PI + 0.35 + frac * (Math.PI - 0.7);
        var r1 = rad - (i % 2 === 0 ? 11 : 6);
        gCtx.strokeStyle = frac > 0.75 ? "#ff453a" : "rgba(255, 212, 148, 0.75)";
        gCtx.beginPath();
        gCtx.moveTo(cx + Math.cos(ang) * r1, cy + Math.sin(ang) * r1);
        gCtx.lineTo(cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad);
        gCtx.stroke();
      }

      // Animated Master Needle (zero shadowBlur for fast Tegra K1 rendering)
      var needleVal = Math.min(1, Math.max(0.05, masterPeak * 1.15 + 0.04 * Math.sin(t * 0.005)));
      var nAng = Math.PI + 0.35 + needleVal * (Math.PI - 0.7);
      gCtx.strokeStyle = "rgba(255, 123, 28, 0.38)";
      gCtx.lineWidth = 6;
      gCtx.beginPath();
      gCtx.moveTo(cx, cy);
      gCtx.lineTo(cx + Math.cos(nAng) * (rad - 6), cy + Math.sin(nAng) * (rad - 6));
      gCtx.stroke();
      gCtx.strokeStyle = "#ffd694";
      gCtx.lineWidth = 2.2;
      gCtx.beginPath();
      gCtx.moveTo(cx, cy);
      gCtx.lineTo(cx + Math.cos(nAng) * (rad - 6), cy + Math.sin(nAng) * (rad - 6));
      gCtx.stroke();

      // Secondary Mic Ghost Needle
      var mVal = Math.min(1, Math.max(0.03, micPeak * 1.1));
      var mAng = Math.PI + 0.35 + mVal * (Math.PI - 0.7);
      gCtx.strokeStyle = "rgba(255, 130, 50, 0.45)";
      gCtx.lineWidth = 1.5;
      gCtx.beginPath();
      gCtx.moveTo(cx, cy);
      gCtx.lineTo(cx + Math.cos(mAng) * (rad - 14), cy + Math.sin(mAng) * (rad - 14));
      gCtx.stroke();

      // Label
      gCtx.fillStyle = "rgba(255, 210, 150, 0.72)";
      gCtx.font = "bold 10px Consolas, monospace";
      gCtx.textAlign = "center";
      gCtx.fillText("VU  dB", cx, gh * 0.56);
    } else if (currentTheme === "ghibli") {
      // Painterly Spirit Resonance Wave + Floating Orbs
      var grad = gCtx.createLinearGradient(0, 0, gw, gh);
      grad.addColorStop(0, "rgba(18, 44, 58, 0.75)");
      grad.addColorStop(1, "rgba(12, 26, 38, 0.85)");
      gCtx.fillStyle = grad;
      gCtx.fillRect(0, 0, gw, gh);

      // Gentle glowing wave ribbons
      for (var layer = 0; layer < 2; layer++) {
        gCtx.beginPath();
        for (var x = 0; x <= gw; x += 4) {
          var idx = Math.floor((x / gw) * (waveHistory.length - 1));
          var amp = (8 + waveHistory[idx] * 30) * (layer === 0 ? 1 : 0.65);
          var y = gh * 0.55 + Math.sin(x * 0.045 + t * 0.003 * (layer + 1)) * amp;
          if (x === 0) gCtx.moveTo(x, y);
          else gCtx.lineTo(x, y);
        }
        gCtx.strokeStyle = layer === 0 ? "rgba(246, 201, 103, 0.85)" : "rgba(142, 240, 194, 0.65)";
        gCtx.lineWidth = layer === 0 ? 2.4 : 1.6;
        gCtx.stroke();
      }

      // Cute bouncing Soot-Sprites (Susuwatari) via pre-baked glow sprite (zero per-frame gradients!)
      for (var o = 0; o < 5; o++) {
        var ox = gw * (0.14 + o * 0.18);
        var oy = gh * 0.52 + Math.sin(t * 0.0035 + o * 1.4) * (9 + energy * 18);
        var orad = 5 + energy * 4.5;
        var gsz = orad * 5.2;
        gCtx.drawImage(sprWarm, ox - gsz * 0.5, oy - gsz * 0.5, gsz, gsz);

        // Fuzzy dark soot-sprite body + two blinking white eyes
        gCtx.fillStyle = "#161a24";
        gCtx.beginPath();
        gCtx.arc(ox, oy, orad * 0.95, 0, Math.PI * 2);
        gCtx.fill();
        var blink = Math.sin(t * 0.0018 + o * 2.7) > -0.92;
        if (blink) {
          gCtx.fillStyle = "#fffdf5";
          gCtx.beginPath();
          gCtx.arc(ox - orad * 0.32, oy - 1, 1.7, 0, Math.PI * 2);
          gCtx.arc(ox + orad * 0.32, oy - 1, 1.7, 0, Math.PI * 2);
          gCtx.fill();
          gCtx.fillStyle = "#111";
          gCtx.beginPath();
          gCtx.arc(ox - orad * 0.3, oy - 1, 0.7, 0, Math.PI * 2);
          gCtx.arc(ox + orad * 0.34, oy - 1, 0.7, 0, Math.PI * 2);
          gCtx.fill();
        }
      }
    } else if (currentTheme === "cyberpunk") {
      // Cyberpunk Neon Spectrum Bars + Oscilloscope
      gCtx.fillStyle = "rgba(6, 10, 18, 0.88)";
      gCtx.fillRect(0, 0, gw, gh);

      // Faint grid
      gCtx.strokeStyle = "rgba(0, 240, 255, 0.09)";
      gCtx.lineWidth = 1;
      for (var gy = 18; gy < gh; gy += 18) {
        gCtx.beginPath();
        gCtx.moveTo(0, gy);
        gCtx.lineTo(gw, gy);
        gCtx.stroke();
      }

      // 20 reactive spectrum bars
      var bars = 20;
      var bw = (gw - 16) / bars;
      for (var b = 0; b < bars; b++) {
        var hIdx = Math.floor((b / bars) * (waveHistory.length - 1));
        var wave = 0.25 + 0.75 * Math.abs(Math.sin(t * 0.005 + b * 0.55));
        var bh = Math.max(5, Math.min(gh - 12, (waveHistory[hIdx] * wave * 1.35 + 0.08) * (gh - 14)));
        var bx = 8 + b * bw;
        var barGrad = gCtx.createLinearGradient(0, gh - 6, 0, gh - 6 - bh);
        barGrad.addColorStop(0, "#00f0ff");
        barGrad.addColorStop(0.65, "#a855f7");
        barGrad.addColorStop(1, "#ff2a85");
        gCtx.fillStyle = barGrad;
        gCtx.fillRect(bx + 1, gh - 6 - bh, bw - 3, bh);
      }

      // Glowing cyan trace line
      gCtx.beginPath();
      for (var sx = 0; sx <= gw; sx += 4) {
        var si = Math.floor((sx / gw) * (waveHistory.length - 1));
        var sy = gh * 0.38 + Math.sin(sx * 0.07 - t * 0.008) * (4 + waveHistory[si] * 22);
        if (sx === 0) gCtx.moveTo(sx, sy);
        else gCtx.lineTo(sx, sy);
      }
      gCtx.strokeStyle = "#00f0ff";
      gCtx.lineWidth = 1.8;
      gCtx.stroke();
    }

    if (currentTheme === "wow") {
      // Azeroth Arcane & Gold Rune Dial
      gCtx.fillStyle = "rgba(8, 12, 24, 0.90)";
      gCtx.fillRect(0, 0, gw, gh);
      var wcx = gw * 0.5, wcy = gh * 0.52, wr = Math.min(gw, gh) * 0.36;
      gCtx.strokeStyle = "rgba(240, 180, 41, 0.38)";
      gCtx.lineWidth = 2;
      gCtx.beginPath();
      gCtx.arc(wcx, wcy, wr, 0, Math.PI * 2);
      gCtx.stroke();
      gCtx.strokeStyle = "#38bdf8";
      gCtx.lineWidth = 3;
      var wSpan = Math.max(0.2, Math.min(1, masterPeak * 1.2 + 0.12)) * Math.PI * 2;
      gCtx.beginPath();
      gCtx.arc(wcx, wcy, wr - 6, -Math.PI * 0.5 + t * 0.001, -Math.PI * 0.5 + t * 0.001 + wSpan);
      gCtx.stroke();
      gCtx.strokeStyle = "#f0b429";
      gCtx.lineWidth = 2;
      gCtx.beginPath();
      for (var wx = 12; wx <= gw - 12; wx += 4) {
        var wIdx = Math.floor((wx / gw) * (waveHistory.length - 1));
        var wy = wcy + Math.sin(wx * 0.06 + t * 0.004) * (5 + waveHistory[wIdx] * 20);
        if (wx === 12) gCtx.moveTo(wx, wy); else gCtx.lineTo(wx, wy);
      }
      gCtx.stroke();
      gCtx.fillStyle = "#fdf6e3";
      gCtx.font = "800 10px Consolas, monospace";
      gCtx.textAlign = "center";
      gCtx.fillText("AZEROTH · " + Math.round(masterPeak * 100) + "%", wcx, gh - 8);
    } else if (currentTheme === "overwatch") {
      // Overwatch Tactical Ultimate Meter + Audio Bars
      gCtx.fillStyle = "rgba(11, 16, 26, 0.90)";
      gCtx.fillRect(0, 0, gw, gh);
      var ocx = gw * 0.28, ocy = gh * 0.52, orad = Math.min(gw * 0.2, gh * 0.36);
      var ultPct = Math.min(1, Math.max(0.08, masterPeak * 1.15 + 0.15));
      gCtx.strokeStyle = "rgba(255,255,255,0.12)";
      gCtx.lineWidth = 5;
      gCtx.beginPath(); gCtx.arc(ocx, ocy, orad, 0, Math.PI * 2); gCtx.stroke();
      gCtx.strokeStyle = "#f99e1a";
      gCtx.beginPath(); gCtx.arc(ocx, ocy, orad, -Math.PI * 0.5, -Math.PI * 0.5 + ultPct * Math.PI * 2); gCtx.stroke();
      gCtx.fillStyle = "#f4f8fc";
      gCtx.font = "800 13px Consolas, monospace";
      gCtx.textAlign = "center";
      gCtx.fillText(Math.round(ultPct * 100) + "%", ocx, ocy + 5);
      // Right-side tactical equalizer bars
      var obars = 12, ox0 = gw * 0.52, obw = (gw * 0.43) / obars;
      for (var ob = 0; ob < obars; ob++) {
        var oIdx = Math.floor((ob / obars) * (waveHistory.length - 1));
        var obh = Math.max(5, Math.min(gh - 18, (waveHistory[oIdx] * 1.4 + 0.1) * (gh - 20)));
        gCtx.fillStyle = (ob % 3 === 0) ? "#38d9ff" : "#f99e1a";
        gCtx.fillRect(ox0 + ob * obw, gh - 10 - obh, obw - 2.5, obh);
      }
    } else if (currentTheme === "warhammer") {
      // Warhammer 40K Auspex Radar + Vox Waveform
      gCtx.fillStyle = "rgba(10, 8, 8, 0.92)";
      gCtx.fillRect(0, 0, gw, gh);
      var rcx = gw * 0.26, rcy = gh * 0.52, rrad = Math.min(gw * 0.2, gh * 0.38);
      gCtx.strokeStyle = "rgba(74, 222, 128, 0.25)";
      gCtx.lineWidth = 1;
      gCtx.beginPath(); gCtx.arc(rcx, rcy, rrad, 0, Math.PI * 2); gCtx.stroke();
      gCtx.beginPath(); gCtx.arc(rcx, rcy, rrad * 0.55, 0, Math.PI * 2); gCtx.stroke();
      var sweep = (t * 0.0022) % (Math.PI * 2);
      gCtx.strokeStyle = "#4ade80";
      gCtx.lineWidth = 2;
      gCtx.beginPath(); gCtx.moveTo(rcx, rcy); gCtx.lineTo(rcx + Math.cos(sweep) * rrad, rcy + Math.sin(sweep) * rrad); gCtx.stroke();
      // Right-side Imperial Vox-Caster trace
      gCtx.strokeStyle = "#e03131";
      gCtx.lineWidth = 2;
      gCtx.beginPath();
      var vx0 = gw * 0.5;
      for (var vx = vx0; vx <= gw - 10; vx += 4) {
        var vIdx = Math.floor(((vx - vx0) / (gw - vx0)) * (waveHistory.length - 1));
        var vy = gh * 0.52 + Math.sin(vx * 0.09 - t * 0.01) * (4 + waveHistory[vIdx] * 24);
        if (vx === vx0) gCtx.moveTo(vx, vy); else gCtx.lineTo(vx, vy);
      }
      gCtx.stroke();
      gCtx.fillStyle = "#d9a441";
      gCtx.font = "800 9.5px Consolas, monospace";
      gCtx.textAlign = "right";
      gCtx.fillText("AUSPEX // VOX", gw - 10, 16);
    }
  }

  // ==================== INIT ====================
  if (window.LiveIdle) {
    window.LiveIdle.init(function () { lastTouchTs = Date.now(); });
  }
  buildFaders();
  loadDeckButtons();
  setTheme(currentTheme);
  setMode("mixer");
  updateClock();
  setInterval(updateClock, 500);
  resizeCanvases();
  window.addEventListener("resize", resizeCanvases);
  var sleepCurtainEl = document.getElementById("sleepCurtain");
  if (sleepCurtainEl) {
    sleepCurtainEl.addEventListener("click", function () {
      manualWakeUntil = Date.now() + 30000;
      setDeskPowerSave(false);
    });
  }
  connectWS();
  fxLoopRunning = true;
  requestAnimationFrame(drawFx);
})();
