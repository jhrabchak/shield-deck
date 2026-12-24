/* Hyperion Shield Deck — Modular Living Desk Console Host & Scene Registry
   Drop any new game or scene module under static/games/*.js and call
   window.LiveIdle.registerScene({ id, order, tab, init, onEnter, onExit, tick, onTap }).
   Built-in scenes (Flight Deck, Earth+ISS, Calm Command) use the exact same contract. */
(function () {
  "use strict";

  var scenes = [];
  var active = false;
  var initialized = false;
  var sceneIdx = 0;
  var ROTATE_MODES = ["off", "info2", "info5", "all1"];
  var ROTATE_LABELS = { off: "LOCKED", info2: "INFO 2M", info5: "INFO 5M", all1: "ALL 1M" };
  var ROTATE_MS = { off: 0, info2: 120000, info5: 300000, all1: 60000 };
  var GAME_SCENE_IDS = { starforge: true, dungeon: true };
  var rotateMode = "off";
  try {
    var savedRot = localStorage.getItem("shield_rotate_mode");
    if (savedRot && ROTATE_MODES.indexOf(savedRot) !== -1) rotateMode = savedRot;
  } catch (e) {}
  var lastInteractTs = Date.now();
  var lastSceneSwitchTs = Date.now();
  var rotateTimer = null;
  var pollTimer = null;
  var powerSaved = false;
  var onExitCb = null;

  var canvas = null;
  var ctx = null;
  var stageEl = null;
  var cw = 960;
  var ch = 540;
  var lastFrameT = 0;

  var sys = {
    theme: "nixie",
    outputName: "SPEAKERS",
    activeGame: "STANDBY",
    telemetry: {},
    peaks: { master: 0, game: 0, discord: 0, mic: 0 }
  };
  var world = {
    home: { lat: 42.3601, lon: -71.0589, city: "BOSTON" },
    iss: null,
    iss_trail: [],
    tiangong: null,
    tiangong_trail: [],
    launches: [],
    weather: null,
    flights: null,
    metar: null,
    mbta: null
  };
  var life = {
    buffs: [],
    ledger: [],
    flags: {
      discord_party: false, discord_in_voice: false, discord_status: "OFFLINE",
      coding_overclock: false, gaming_active: false,
      active_game: "", gpu_overdrive: false, blood_moon: false,
      weather_mod: "clear", sheldon_awake: false
    },
    realms: [],
    profile: { starforge_era: 0, bosses_slain: 0, warp_relics: 0, dungeon_best_floor: 1 }
  };

  // Rolling history for Flight Deck sparklines & oscilloscope
  var histGpuT = [], histCpu = [], histRam = [];
  var oscMaster = [], oscDiscord = [], specBars = [];
  for (var hi = 0; hi < 64; hi++) {
    histGpuT.push(35); histCpu.push(0); histRam.push(30);
    oscMaster.push(0); oscDiscord.push(0);
  }
  for (var sb = 0; sb < 32; sb++) specBars.push(0.05);
  var lastHistPush = 0;

  function pal() {
    if (sys.theme === "ghibli") {
      return { a1: "#f8d275", a2: "#6ee7b7", dim: "rgba(248,210,117,0.22)", bg: "#071119", txt: "#fbf8ec", mut: "#9bc2b8" };
    }
    if (sys.theme === "cyberpunk") {
      return { a1: "#00f0ff", a2: "#ff2a85", dim: "rgba(0,240,255,0.20)", bg: "#050912", txt: "#e8fcff", mut: "#7aa8bd" };
    }
    if (sys.theme === "wow") {
      return { a1: "#f0b429", a2: "#38bdf8", dim: "rgba(240,180,41,0.22)", bg: "#070b16", txt: "#fdf6e3", mut: "#a9b8d4" };
    }
    if (sys.theme === "overwatch") {
      return { a1: "#f99e1a", a2: "#38d9ff", dim: "rgba(249,158,26,0.22)", bg: "#0a0f18", txt: "#f4f8fc", mut: "#93a8c4" };
    }
    if (sys.theme === "warhammer") {
      return { a1: "#e03131", a2: "#4ade80", dim: "rgba(224,49,49,0.22)", bg: "#0b0808", txt: "#f6ebe1", mut: "#b09a88" };
    }
    return { a1: "#ff8c2e", a2: "#ffd085", dim: "rgba(255,140,46,0.22)", bg: "#080706", txt: "#fff1dc", mut: "#bba283" };
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // Shared Host API passed into every registered scene/game module
  var hostApi = {
    pal: pal,
    escapeHtml: escapeHtml,
    getStage: function () { return stageEl; },
    getSize: function () { return { w: cw, h: ch }; },
    getSys: function () { return sys; },
    getWorld: function () { return world; },
    getLife: function () { return life; },
    loadGame: function (gameId, cb) {
      try {
        var local = localStorage.getItem("shield_game_" + gameId);
        if (local) cb(JSON.parse(local));
      } catch (e) {}
      fetch("/api/game/" + encodeURIComponent(gameId))
        .then(function (r) { return r.json(); })
        .then(function (d) { if (d && Object.keys(d).length) cb(d); })
        .catch(function () {});
    },
    saveGame: function (gameId, payload) {
      try { localStorage.setItem("shield_game_" + gameId, JSON.stringify(payload)); } catch (e) {}
      fetch("/api/game/" + encodeURIComponent(gameId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).catch(function () {});
    },
    emitEvent: function (eventName, value) {
      fetch("/api/life_rpg/event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: eventName, value: value === undefined ? 1 : value })
      })
        .then(function (r) { return r.json(); })
        .then(function (d) { if (d && d.profile) life.profile = d.profile; })
        .catch(function () {});
    },
    renderBuffBar: function (el) {
      if (!el) return;
      var buffs = life.buffs || [];
      if (!buffs.length) {
        el.innerHTML = '<span class="life-pill muted">CALM DESK · STANDARD RATES</span>';
        return;
      }
      var html = "";
      for (var i = 0; i < Math.min(5, buffs.length); i++) {
        var b = buffs[i];
        html += '<span class="life-pill" style="border-color:' + b.col + ';color:' + b.col + '">' +
          escapeHtml(b.label) + ' <em>' + escapeHtml(b.effect) + '</em></span>';
      }
      el.innerHTML = html;
    }
  };

  function registerScene(def) {
    if (!def || !def.id) return;
    for (var i = 0; i < scenes.length; i++) {
      if (scenes[i].id === def.id) {
        scenes[i] = def;
        return;
      }
    }
    scenes.push(def);
    scenes.sort(function (a, b) { return (a.order || 99) - (b.order || 99); });
    if (initialized) {
      if (def.init) def.init(hostApi);
      rebuildTabs();
    }
  }

  // ==================== BUILT-IN SCENE 2: HYPERION FLIGHT DECK ====================
  function drawSparkline(c, x, y, w, h, arr, maxVal, col, fillCol) {
    c.fillStyle = "rgba(0,0,0,0.42)";
    c.fillRect(x, y, w, h);
    c.strokeStyle = "rgba(255,255,255,0.08)";
    c.lineWidth = 1;
    c.strokeRect(x, y, w, h);
    c.beginPath();
    for (var i = 0; i < arr.length; i++) {
      var px = x + (i / (arr.length - 1)) * w;
      var py = y + h - Math.min(1, Math.max(0, arr[i] / maxVal)) * (h - 6) - 3;
      if (i === 0) c.moveTo(px, py); else c.lineTo(px, py);
    }
    c.strokeStyle = col;
    c.lineWidth = 2;
    c.stroke();
    c.lineTo(x + w, y + h);
    c.lineTo(x, y + h);
    c.closePath();
    c.fillStyle = fillCol;
    c.fill();
  }

  registerScene({
    id: "telemetry",
    order: 20,
    tab: "02 TELEMETRY",
    tick: function (c, w, h, t, dt, energy) {
      var p = pal();
      var tele = sys.telemetry || {};
      oscMaster.push(sys.peaks.master || 0); if (oscMaster.length > 64) oscMaster.shift();
      oscDiscord.push(sys.peaks.discord || 0); if (oscDiscord.length > 64) oscDiscord.shift();
      for (var b = 0; b < 32; b++) {
        var shape = 0.3 + 0.7 * Math.abs(Math.sin(t * 0.0042 + b * 0.47));
        specBars[b] = specBars[b] * 0.65 + Math.min(1, energy * 1.35 * shape + 0.05) * 0.35;
      }

      c.fillStyle = "#05070c";
      c.fillRect(0, 0, w, h);
      var pad = 22, gap = 14, cardW = (w - pad * 2 - gap * 2) / 3, topY = 14, cardH = 195;
      var cards = [
        {
          title: "RTX 4090 · GPU",
          big: tele.gpu_temp != null ? tele.gpu_temp + "°C" : "--°C",
          sub: (tele.gpu_util != null ? tele.gpu_util + "% LOAD" : "--%") + "  ·  " +
               (tele.gpu_power != null ? tele.gpu_power + "W" : "--W") + "  ·  " +
               (tele.gpu_vram_used != null ? tele.gpu_vram_used + "/" + tele.gpu_vram_total + " GB" : "VRAM --"),
          arr: histGpuT, max: 90, col: p.a1, fill: p.dim
        },
        {
          title: "HYPERION · CPU & RAM",
          big: tele.cpu != null ? tele.cpu + "%" : "--%",
          sub: "RAM " + (tele.ram != null ? tele.ram + "%" : "--%") + "  ·  GAME: " + (sys.activeGame || "STANDBY"),
          arr: histCpu, max: 100, col: p.a2, fill: "rgba(110,231,183,0.16)"
        },
        {
          title: "LINK & INFRASTRUCTURE",
          big: tele.net_down_mbps != null ? tele.net_down_mbps + " Mbps" : "0.0 Mbps",
          sub: "UP " + (tele.net_up_mbps != null ? tele.net_up_mbps : "0.0") + " · SHELDON: " +
               (tele.sheldon_online === true ? "ON" : (tele.sheldon_online === false ? "SLEEP" : "--")) +
               " · DISC: " + (tele.discord_mic_muted ? "MUTED" : "LIVE"),
          arr: histRam, max: 100, col: "#38bdf8", fill: "rgba(56,189,248,0.15)"
        }
      ];

      for (var i = 0; i < 3; i++) {
        var cx = pad + i * (cardW + gap);
        c.fillStyle = "rgba(14, 19, 30, 0.85)";
        c.fillRect(cx, topY, cardW, cardH);
        c.strokeStyle = "rgba(255,255,255,0.11)";
        c.lineWidth = 1;
        c.strokeRect(cx, topY, cardW, cardH);
        c.textAlign = "left";
        c.fillStyle = p.mut;
        c.font = "800 10.5px Segoe UI, sans-serif";
        c.fillText(cards[i].title, cx + 14, topY + 22);
        c.fillStyle = cards[i].col;
        c.font = "700 34px Consolas, monospace";
        c.fillText(cards[i].big, cx + 14, topY + 62);
        c.fillStyle = p.txt;
        c.font = "700 10px Consolas, monospace";
        c.fillText(cards[i].sub.slice(0, 40), cx + 14, topY + 84);
        drawSparkline(c, cx + 12, topY + 98, cardW - 24, 84, cards[i].arr, cards[i].max, cards[i].col, cards[i].fill);
      }

      var scY = topY + cardH + 14, scH = h - scY - 18, scW = w - pad * 2;
      c.fillStyle = "rgba(6, 10, 16, 0.92)";
      c.fillRect(pad, scY, scW, scH);
      c.strokeStyle = p.a1;
      c.lineWidth = 1.2;
      c.strokeRect(pad, scY, scW, scH);
      c.strokeStyle = "rgba(255,255,255,0.06)";
      c.lineWidth = 1;
      for (var gx = pad + 60; gx < pad + scW; gx += 60) { c.beginPath(); c.moveTo(gx, scY); c.lineTo(gx, scY + scH); c.stroke(); }
      for (var gy = scY + 45; gy < scY + scH; gy += 45) { c.beginPath(); c.moveTo(pad, gy); c.lineTo(pad + scW, gy); c.stroke(); }

      c.textAlign = "left";
      c.fillStyle = p.mut;
      c.font = "800 10.5px Consolas, monospace";
      c.fillText("WASAPI LIVE OSCILLOSCOPE  ·  OUT: " + (sys.outputName || "SPEAKERS").slice(0, 34), pad + 14, scY + 20);

      var barW = (scW - 28) / 32;
      for (var sbIdx = 0; sbIdx < 32; sbIdx++) {
        var bh = specBars[sbIdx] * (scH * 0.48);
        c.fillStyle = sbIdx % 2 === 0 ? p.dim : "rgba(110,231,183,0.16)";
        c.fillRect(pad + 14 + sbIdx * barW + 2, scY + scH - 10 - bh, barW - 4, bh);
      }
      var midY = scY + scH * 0.52;
      c.beginPath();
      for (var m = 0; m < oscMaster.length; m++) {
        var mx = pad + 14 + (m / (oscMaster.length - 1)) * (scW - 28);
        var my = midY + Math.sin(m * 0.45 + t * 0.008) * (10 + oscMaster[m] * scH * 0.36);
        if (m === 0) c.moveTo(mx, my); else c.lineTo(mx, my);
      }
      c.strokeStyle = p.a1; c.lineWidth = 2.6; c.stroke();

      c.beginPath();
      for (var d = 0; d < oscDiscord.length; d++) {
        var dx = pad + 14 + (d / (oscDiscord.length - 1)) * (scW - 28);
        var dy = midY + Math.cos(d * 0.52 - t * 0.006) * (6 + oscDiscord[d] * scH * 0.32);
        if (d === 0) c.moveTo(dx, dy); else c.lineTo(dx, dy);
      }
      c.strokeStyle = p.a2; c.lineWidth = 1.8; c.stroke();
    }
  });

  // ==================== BUILT-IN SCENE 3: LIVE EARTH DAY/NIGHT + ISS ====================
  var CONTINENTS = [
    [[-168,65],[-140,70],[-95,69],[-78,62],[-55,52],[-66,44],[-75,35],[-81,25],[-97,25],[-105,20],[-85,10],[-79,9],[-90,15],[-110,24],[-118,33],[-124,48],[-135,58],[-160,60]],
    [[-80,9],[-62,10],[-50,1],[-35,-6],[-38,-15],[-48,-26],[-58,-38],[-67,-55],[-74,-48],[-72,-30],[-71,-18],[-81,-5]],
    [[-10,36],[0,43],[-4,48],[5,52],[10,56],[22,60],[30,70],[55,70],[60,55],[40,46],[28,41],[16,40],[10,44]],
    [[-17,15],[-6,36],[11,37],[32,31],[43,12],[51,11],[41,-5],[35,-25],[20,-35],[12,-18],[9,4],[-8,5]],
    [[32,31],[48,30],[58,22],[68,24],[77,8],[88,22],[100,14],[108,21],[121,31],[129,40],[142,52],[165,64],[140,72],[100,74],[60,70],[55,52],[40,42]],
    [[114,-22],[130,-12],[143,-11],[153,-26],[147,-38],[135,-35],[115,-34]],
    [[-52,60],[-42,60],[-20,72],[-25,82],[-55,81],[-68,76]]
  ];
  var WORLD_CITIES = [
    ["BOS",-71.06,42.36],["NYC",-74,40.7],["LA",-118.2,34],["LON",-0.1,51.5],["PAR",2.35,48.85],
    ["BER",13.4,52.5],["CAI",31.2,30],["DXB",55.3,25.2],["DEL",77.2,28.6],["SIN",103.8,1.35],
    ["TYO",139.7,35.7],["SYD",151.2,-33.8],["SAO",-46.6,-23.5],["MEX",-99.1,19.4]
  ];

  function sunSubsolar() {
    var now = new Date();
    var start = new Date(Date.UTC(now.getUTCFullYear(), 0, 0));
    var doy = Math.floor((now - start) / 86400000);
    var decl = -23.44 * Math.cos((2 * Math.PI / 365) * (doy + 10));
    var utcHrs = now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;
    var subLon = (12 - utcHrs) * 15;
    if (subLon > 180) subLon -= 360;
    if (subLon < -180) subLon += 360;
    return { lat: decl, lon: subLon };
  }

  var earthLayers = { iss: true, tiangong: true, launches: true, issOnly: false };
  try {
    var savedEL = localStorage.getItem("shield_earth_layers");
    if (savedEL) {
      var parsedEL = JSON.parse(savedEL);
      if (typeof parsedEL.iss === "boolean") earthLayers.iss = parsedEL.iss;
      if (typeof parsedEL.tiangong === "boolean") earthLayers.tiangong = parsedEL.tiangong;
      if (typeof parsedEL.launches === "boolean") earthLayers.launches = parsedEL.launches;
      if (typeof parsedEL.issOnly === "boolean") earthLayers.issOnly = parsedEL.issOnly;
    }
  } catch (e) {}
  var earthHits = [];
  var earthSelectedLaunchId = "";

  function saveEarthLayers() {
    try { localStorage.setItem("shield_earth_layers", JSON.stringify(earthLayers)); } catch (e) {}
  }

  function fmtTMinus(sec, inFlight) {
    if (inFlight) return "IN FLIGHT";
    if (sec == null) return "TBD";
    var abs = Math.abs(Math.round(sec));
    var sign = sec < 0 ? "T+" : "T-";
    var d = Math.floor(abs / 86400);
    var h = Math.floor((abs % 86400) / 3600);
    var m = Math.floor((abs % 3600) / 60);
    if (d > 0) return sign + d + "d " + h + "h";
    if (h > 0) return sign + h + "h " + (m < 10 ? "0" : "") + m + "m";
    return sign + m + "m";
  }

  function drawStationOrbit(c, projX, projY, st, trail, incDeg, col, dashCol, label, t) {
    var phase0 = Math.asin(Math.max(-0.99, Math.min(0.99, st.lat / incDeg)));
    c.strokeStyle = dashCol; c.lineWidth = 1.4; c.setLineDash([5, 5]);
    c.beginPath();
    var prevLon = null;
    for (var step = -40; step <= 80; step += 2) {
      var plon = st.lon + step * 3;
      while (plon > 180) plon -= 360;
      while (plon < -180) plon += 360;
      var plat = incDeg * Math.sin(phase0 + step * 0.052);
      var px2 = projX(plon), py2 = projY(plat);
      if (prevLon === null || Math.abs(plon - prevLon) > 40) c.moveTo(px2, py2); else c.lineTo(px2, py2);
      prevLon = plon;
    }
    c.stroke(); c.setLineDash([]);

    if (trail && trail.length > 1) {
      c.strokeStyle = col; c.lineWidth = 2.2; c.beginPath();
      for (var ti = 0; ti < trail.length; ti++) {
        var tx = projX(trail[ti][1]), ty = projY(trail[ti][0]);
        if (ti === 0 || Math.abs(trail[ti][1] - trail[ti - 1][1]) > 40) c.moveTo(tx, ty); else c.lineTo(tx, ty);
      }
      c.stroke();
    }
    var ix = projX(st.lon), iy = projY(st.lat);
    c.strokeStyle = col; c.lineWidth = 1.8;
    c.beginPath(); c.arc(ix, iy, 9 + ((t * 0.022) % 16), 0, Math.PI * 2); c.stroke();
    c.fillStyle = "#fff"; c.fillRect(ix - 5, iy - 1.5, 10, 3);
    c.fillStyle = col; c.fillRect(ix - 1.5, iy - 5, 3, 10);
    c.font = "800 10.5px Consolas, monospace"; c.textAlign = "left";
    c.fillText(label, ix + 12, iy + 4);
  }

  registerScene({
    id: "earth",
    order: 30,
    tab: "03 EARTH+ISS",
    onTap: function (x, y) {
      for (var i = 0; i < earthHits.length; i++) {
        var h = earthHits[i];
        if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) {
          if (h.kind === "toggle") {
            earthLayers[h.key] = !earthLayers[h.key];
            saveEarthLayers();
            return;
          }
          if (h.kind === "launch") {
            earthSelectedLaunchId = (earthSelectedLaunchId === h.id) ? "" : h.id;
            return;
          }
          if (h.kind === "clear_launch") {
            earthSelectedLaunchId = "";
            return;
          }
        }
      }
      earthSelectedLaunchId = "";
    },
    tick: function (c, w, h, t) {
      var p = pal();
      earthHits = [];
      c.fillStyle = "#040812"; c.fillRect(0, 0, w, h);
      var mapX = 24, mapY = 14, mapW = w - 48, mapH = h - 94;
      function projX(lon) { return mapX + ((lon + 180) / 360) * mapW; }
      function projY(lat) { return mapY + ((90 - lat) / 180) * mapH; }

      c.fillStyle = "#081426"; c.fillRect(mapX, mapY, mapW, mapH);
      c.strokeStyle = "rgba(120, 175, 230, 0.09)"; c.lineWidth = 1;
      for (var lon = -150; lon <= 150; lon += 30) { var lx = projX(lon); c.beginPath(); c.moveTo(lx, mapY); c.lineTo(lx, mapY + mapH); c.stroke(); }
      for (var lat = -60; lat <= 60; lat += 30) { var ly = projY(lat); c.beginPath(); c.moveTo(mapX, ly); c.lineTo(mapX + mapW, ly); c.stroke(); }

      c.fillStyle = "#162d47"; c.strokeStyle = "rgba(110, 195, 240, 0.35)"; c.lineWidth = 1.2;
      for (var i = 0; i < CONTINENTS.length; i++) {
        var poly = CONTINENTS[i];
        c.beginPath();
        for (var k = 0; k < poly.length; k++) {
          var px = projX(poly[k][0]), py = projY(poly[k][1]);
          if (k === 0) c.moveTo(px, py); else c.lineTo(px, py);
        }
        c.closePath(); c.fill(); c.stroke();
      }

      var sun = sunSubsolar();
      var declRad = sun.lat * Math.PI / 180;
      var termPts = [];
      for (var tLon = -180; tLon <= 180; tLon += 4) {
        var ha = (tLon - sun.lon) * Math.PI / 180;
        var tLat = Math.atan(-Math.cos(ha) / (Math.tan(declRad) || 0.001)) * 180 / Math.PI;
        termPts.push([projX(tLon), projY(tLat)]);
      }
      c.fillStyle = "rgba(2, 5, 14, 0.62)";
      c.beginPath(); c.moveTo(termPts[0][0], termPts[0][1]);
      for (var tp = 1; tp < termPts.length; tp++) c.lineTo(termPts[tp][0], termPts[tp][1]);
      var nightBot = sun.lat >= 0;
      c.lineTo(mapX + mapW, nightBot ? mapY + mapH : mapY);
      c.lineTo(mapX, nightBot ? mapY + mapH : mapY);
      c.closePath(); c.fill();

      c.strokeStyle = "rgba(255, 185, 90, 0.72)"; c.lineWidth = 2;
      c.beginPath();
      for (var tl = 0; tl < termPts.length; tl++) { if (tl === 0) c.moveTo(termPts[tl][0], termPts[tl][1]); else c.lineTo(termPts[tl][0], termPts[tl][1]); }
      c.stroke();

      var sx = projX(sun.lon), sy = projY(sun.lat);
      c.fillStyle = "rgba(255, 215, 90, 0.25)"; c.beginPath(); c.arc(sx, sy, 14, 0, Math.PI * 2); c.fill();
      c.fillStyle = "#ffe066"; c.beginPath(); c.arc(sx, sy, 5, 0, Math.PI * 2); c.fill();

      for (var ci = 0; ci < WORLD_CITIES.length; ci++) {
        var ct = WORLD_CITIES[ci], cx2 = projX(ct[1]), cy2 = projY(ct[2]), isHome = ct[0] === "BOS";
        c.fillStyle = isHome ? p.a1 : "#ffd085";
        c.beginPath(); c.arc(cx2, cy2, isHome ? 4 : 2.3, 0, Math.PI * 2); c.fill();
        if (isHome) {
          c.strokeStyle = p.a1; c.lineWidth = 1.4;
          c.beginPath(); c.arc(cx2, cy2, 7 + ((t * 0.015) % 14), 0, Math.PI * 2); c.stroke();
        }
      }

      var iss = world.iss;
      var tg = world.tiangong;
      if (earthLayers.iss && iss) {
        drawStationOrbit(c, projX, projY, iss, world.iss_trail, 51.6, "#00f0ff", "rgba(0, 240, 255, 0.32)", "ISS LIVE", t);
      }
      if (earthLayers.tiangong && tg) {
        drawStationOrbit(c, projX, projY, tg, world.tiangong_trail, tg.inc || 41.5, "#f59e0b", "rgba(245, 158, 11, 0.34)", "TIANGONG (CSS)", t);
      }

      // Active & Upcoming Rocket Launches + ISS / Tiangong Rendezvous Trajectories
      var allLaunches = world.launches || [];
      var visibleLaunches = [];
      if (earthLayers.launches) {
        for (var li = 0; li < allLaunches.length; li++) {
          var ln = allLaunches[li];
          if (earthLayers.issOnly && !ln.target_station) continue;
          visibleLaunches.push(ln);
        }
      }
      var selectedLaunch = null;
      for (var vl = 0; vl < visibleLaunches.length; vl++) {
        var lv = visibleLaunches[vl];
        if (lv.id === earthSelectedLaunchId) selectedLaunch = lv;
        var lx2 = projX(lv.lon), ly2 = projY(lv.lat);
        var isStationMission = !!lv.target_station;
        var lCol = lv.in_flight ? "#ff3b5c" : (lv.target_station === "ISS" ? "#4ade80" : (lv.target_station === "TIANGONG" ? "#fbbf24" : "#c084fc"));

        // Draw animated rendezvous trajectory arc to target station (ISS or Tiangong)!
        var targetObj = (lv.target_station === "ISS" && earthLayers.iss && iss) ? iss
          : ((lv.target_station === "TIANGONG" && earthLayers.tiangong && tg) ? tg : null);
        if (targetObj) {
          var tx2 = projX(targetObj.lon), ty2 = projY(targetObj.lat);
          var midX = (lx2 + tx2) * 0.5;
          var midY = Math.min(ly2, ty2) - 46;
          c.strokeStyle = lv.in_flight ? "rgba(255, 59, 92, 0.78)" : "rgba(74, 222, 128, 0.55)";
          c.lineWidth = lv.in_flight ? 2.2 : 1.5;
          c.setLineDash([4, 4]);
          c.beginPath();
          c.moveTo(lx2, ly2);
          c.quadraticCurveTo(midX, midY, tx2, ty2);
          c.stroke();
          c.setLineDash([]);

          // Animated rocket dot moving along the quadratic rendezvous arc
          var frac = ((t * (lv.in_flight ? 0.00045 : 0.00022)) + vl * 0.27) % 1;
          if (lv.direction && lv.direction.indexOf("FROM") === 0) frac = 1.0 - frac;
          var inv = 1.0 - frac;
          var rx2 = inv * inv * lx2 + 2 * inv * frac * midX + frac * frac * tx2;
          var ry2 = inv * inv * ly2 + 2 * inv * frac * midY + frac * frac * ty2;
          c.fillStyle = "#ffffff";
          c.beginPath(); c.arc(rx2, ry2, 3.2, 0, Math.PI * 2); c.fill();
          c.strokeStyle = lCol; c.lineWidth = 1.5;
          c.beginPath(); c.arc(rx2, ry2, 6, 0, Math.PI * 2); c.stroke();
        }

        // Launch pad triangle marker
        c.fillStyle = lCol;
        c.beginPath();
        c.moveTo(lx2, ly2 - 6);
        c.lineTo(lx2 + 5, ly2 + 4);
        c.lineTo(lx2 - 5, ly2 + 4);
        c.closePath();
        c.fill();
        if (lv.in_flight || lv.id === earthSelectedLaunchId) {
          c.strokeStyle = lCol; c.lineWidth = 1.6;
          c.beginPath(); c.arc(lx2, ly2, 8 + ((t * 0.025) % 10), 0, Math.PI * 2); c.stroke();
        }
        if (isStationMission || vl < 3 || lv.id === earthSelectedLaunchId) {
          c.fillStyle = lCol;
          c.font = "800 9.5px Consolas, monospace";
          c.textAlign = "left";
          var tag = (lv.target_station ? (lv.direction + " · ") : "") + fmtTMinus(lv.t_minus_s, lv.in_flight);
          c.fillText(tag, lx2 + 8, ly2 + 3);
        }
        earthHits.push({ kind: "launch", id: lv.id, x: lx2 - 14, y: ly2 - 14, w: 28, h: 28 });
      }

      // Interactive Top-Right Layer Toggle Pills inside Map
      var pills = [
        { key: "iss", lbl: (earthLayers.iss ? "● " : "○ ") + "ISS", on: earthLayers.iss, col: "#00f0ff" },
        { key: "tiangong", lbl: (earthLayers.tiangong ? "● " : "○ ") + "TIANGONG", on: earthLayers.tiangong, col: "#f59e0b" },
        { key: "launches", lbl: (earthLayers.launches ? "● " : "○ ") + "LAUNCHES (" + visibleLaunches.length + ")", on: earthLayers.launches, col: "#4ade80" },
        { key: "issOnly", lbl: (earthLayers.issOnly ? "● " : "○ ") + "STATION ONLY", on: earthLayers.issOnly, col: "#c084fc" }
      ];
      var pxCursor = mapX + mapW - 10;
      c.font = "800 10px Consolas, monospace";
      for (var pi = pills.length - 1; pi >= 0; pi--) {
        var pl = pills[pi];
        var pw = Math.ceil(c.measureText(pl.lbl).width) + 18;
        pxCursor -= pw;
        var pyPill = mapY + 8;
        c.fillStyle = pl.on ? "rgba(10, 20, 36, 0.92)" : "rgba(6, 10, 18, 0.72)";
        c.fillRect(pxCursor, pyPill, pw, 26);
        c.strokeStyle = pl.on ? pl.col : "rgba(255,255,255,0.20)";
        c.lineWidth = pl.on ? 1.6 : 1;
        c.strokeRect(pxCursor, pyPill, pw, 26);
        c.fillStyle = pl.on ? pl.col : "rgba(255,255,255,0.40)";
        c.textAlign = "center";
        c.fillText(pl.lbl, pxCursor + pw * 0.5, pyPill + 16.5);
        earthHits.push({ kind: "toggle", key: pl.key, x: pxCursor - 2, y: pyPill - 2, w: pw + 4, h: 30 });
        pxCursor -= 6;
      }

      c.strokeStyle = p.a1; c.lineWidth = 1.2; c.strokeRect(mapX, mapY, mapW, mapH);
      var barY = mapY + mapH + 12, barH = 56;
      c.fillStyle = "rgba(12, 18, 30, 0.88)"; c.fillRect(mapX, barY, mapW, barH);
      c.strokeStyle = "rgba(255,255,255,0.12)"; c.strokeRect(mapX, barY, mapW, barH);

      var stats = [];
      if (selectedLaunch) {
        stats = [
          ["SELECTED LAUNCH (" + selectedLaunch.status + ")", selectedLaunch.mission.slice(0, 22), "#4ade80"],
          ["ROCKET", (selectedLaunch.rocket || "--").slice(0, 18), p.txt],
          ["TARGET", selectedLaunch.direction || selectedLaunch.orbit, selectedLaunch.target_station ? "#00f0ff" : p.txt],
          ["COUNTDOWN", fmtTMinus(selectedLaunch.t_minus_s, selectedLaunch.in_flight), selectedLaunch.in_flight ? "#ff3b5c" : "#fbbf24"],
          ["LAUNCH PAD", (selectedLaunch.location || selectedLaunch.pad || "--").slice(0, 20), p.txt]
        ];
        earthHits.push({ kind: "clear_launch", x: mapX, y: barY, w: mapW, h: barH });
      } else {
        var nextMission = null;
        for (var nm = 0; nm < allLaunches.length; nm++) {
          if (allLaunches[nm].target_station) { nextMission = allLaunches[nm]; break; }
        }
        if (!nextMission && allLaunches.length) nextMission = allLaunches[0];
        if (earthLayers.iss && iss) {
          stats.push(["ISS (" + iss.alt_km + " KM)", iss.lat.toFixed(1) + "°, " + iss.lon.toFixed(1) + "°", "#00f0ff"]);
        }
        if (earthLayers.tiangong && tg) {
          stats.push(["TIANGONG (" + tg.alt_km + " KM)", tg.lat.toFixed(1) + "°, " + tg.lon.toFixed(1) + "°", "#f59e0b"]);
        }
        if (iss) {
          stats.push(["ISS DIST (" + (world.home.city || "BOSTON") + ")", iss.dist_nm.toLocaleString() + " NM", p.txt]);
        }
        if (nextMission) {
          stats.push([
            nextMission.target_station ? ("NEXT " + nextMission.direction) : "NEXT LAUNCH",
            nextMission.mission.slice(0, 16) + " · " + fmtTMinus(nextMission.t_minus_s, nextMission.in_flight),
            nextMission.in_flight ? "#ff3b5c" : "#4ade80"
          ]);
        }
        if (!stats.length) {
          stats.push(["ORBITAL TRACKER", "ACQUIRING ISS / TIANGONG / LAUNCH FEEDS...", "#00f0ff"]);
        }
      }

      var colW = mapW / stats.length;
      c.textAlign = "left";
      for (var s = 0; s < stats.length; s++) {
        var sx2 = mapX + 14 + s * colW;
        c.fillStyle = p.mut; c.font = "800 9.5px Segoe UI, sans-serif"; c.fillText(stats[s][0], sx2, barY + 20);
        c.fillStyle = stats[s][2] || p.txt; c.font = "700 14.5px Consolas, monospace"; c.fillText(stats[s][1], sx2, barY + 42);
      }
    }
  });

  // ==================== BUILT-IN SCENE 4: CALM COMMAND (TABBED SUB-VIEWS) ====================
  var cmdView = "overview"; // "overview" | "airspace" | "buffs" | "ops"
  var cmdSelectedCs = "";
  var cmdHits = [];

  function acColor(ac) {
    if (ac.military) return "#f43f5e";
    if (ac.heli) return "#c084fc";
    if (ac.heavy) return "#fbbf24";
    return "#6ee7b7";
  }

  function acTrendArrow(rate) {
    if (rate >= 250) return "▲";
    if (rate <= -250) return "▼";
    return "—";
  }

  function fmtMinsHm(m) {
    var total = Math.max(0, Math.round(m || 0));
    var hrs = Math.floor(total / 60);
    var rem = total % 60;
    return hrs > 0 ? (hrs + "h " + rem + "m") : (rem + "m");
  }

  function metarColor(cat) {
    if (cat === "VFR") return "#22c55e";
    if (cat === "MVFR") return "#38bdf8";
    if (cat === "IFR") return "#f43f5e";
    if (cat === "LIFR") return "#e879f9";
    return "#94a3b8";
  }

  function drawRadar(c, rcx, rcy, rRad, fl, t, p, selectedCs, registerBlipHits, targetView) {
    var rangeNm = (fl && fl.range_nm) || 100;
    c.fillStyle = "#040d0a"; c.beginPath(); c.arc(rcx, rcy, rRad, 0, Math.PI * 2); c.fill();
    c.strokeStyle = "rgba(52, 211, 153, 0.25)"; c.lineWidth = 1;
    c.beginPath(); c.arc(rcx, rcy, rRad, 0, Math.PI * 2); c.stroke();
    c.beginPath(); c.arc(rcx, rcy, rRad * 0.5, 0, Math.PI * 2); c.stroke();
    c.beginPath(); c.moveTo(rcx - rRad, rcy); c.lineTo(rcx + rRad, rcy); c.moveTo(rcx, rcy - rRad); c.lineTo(rcx, rcy + rRad); c.stroke();
    c.fillStyle = "rgba(110, 231, 183, 0.45)"; c.font = "700 8.5px Consolas, monospace"; c.textAlign = "left";
    c.fillText((rangeNm / 2) + "nm", rcx + 3, rcy - rRad * 0.5 + 10);
    c.fillText(rangeNm + "nm", rcx + 3, rcy - rRad + 11);
    c.fillStyle = p.a1; c.beginPath(); c.arc(rcx, rcy, 2.5, 0, Math.PI * 2); c.fill();

    var sweep = (t * 0.0014) % (Math.PI * 2);
    c.fillStyle = "rgba(52, 211, 153, 0.14)";
    c.beginPath(); c.moveTo(rcx, rcy); c.arc(rcx, rcy, rRad, sweep - 0.45, sweep); c.closePath(); c.fill();
    c.strokeStyle = "#34d399"; c.lineWidth = 1.6;
    c.beginPath(); c.moveTo(rcx, rcy); c.lineTo(rcx + Math.cos(sweep) * rRad, rcy + Math.sin(sweep) * rRad); c.stroke();

    if (!fl || !fl.aircraft || !fl.aircraft.length) {
      c.fillStyle = "rgba(110, 231, 183, 0.55)"; c.font = "700 10px Consolas, monospace"; c.textAlign = "center";
      c.fillText("QUIET SKIES · " + rangeNm + " NM", rcx, rcy + 24);
      c.textAlign = "left";
      return;
    }

    var hLat = fl.home[0], hLon = fl.home[1], cosLat = Math.cos(hLat * Math.PI / 180);
    var placedLabels = [];
    for (var fi = 0; fi < fl.aircraft.length; fi++) {
      var ac = fl.aircraft[fi];
      var bx = rcx + ((ac.lon - hLon) * 60 * cosLat / rangeNm) * rRad;
      var by = rcy + (-(ac.lat - hLat) * 60 / rangeNm) * rRad;
      if (Math.hypot(bx - rcx, by - rcy) > rRad - 5) continue;
      var col = acColor(ac);
      var isSel = selectedCs && ac.callsign === selectedCs;
      var trk = (ac.track - 90) * Math.PI / 180;
      c.strokeStyle = isSel ? "#ffffff" : "rgba(110,231,183,0.42)"; c.lineWidth = isSel ? 1.8 : 1.2;
      c.beginPath(); c.moveTo(bx, by); c.lineTo(bx - Math.cos(trk) * (isSel ? 15 : 10), by - Math.sin(trk) * (isSel ? 15 : 10)); c.stroke();
      if (isSel) {
        c.strokeStyle = p.a1; c.lineWidth = 1.6;
        c.beginPath(); c.arc(bx, by, 9 + ((t * 0.014) % 7), 0, Math.PI * 2); c.stroke();
      }
      c.save(); c.translate(bx, by); c.rotate(trk);
      c.fillStyle = isSel ? "#ffffff" : col;
      c.beginPath(); c.moveTo(5.8, 0); c.lineTo(-3.5, -3.5); c.lineTo(-2, 0); c.lineTo(-3.5, 3.5); c.closePath(); c.fill();
      c.restore();

      if (registerBlipHits) {
        cmdHits.push({ x: bx - 14, y: by - 14, w: 28, h: 28, view: targetView, cs: ac.callsign });
      }
      if (isSel || fi < 7) {
        var lx = bx + 7, ly = by + 3;
        if (lx > rcx + rRad - 48) lx = bx - 48;
        var hit = false;
        for (var pl = 0; pl < placedLabels.length; pl++) {
          if (!isSel && Math.abs(placedLabels[pl][0] - lx) < 46 && Math.abs(placedLabels[pl][1] - ly) < 12) { hit = true; break; }
        }
        if (!hit) {
          placedLabels.push([lx, ly]);
          c.fillStyle = isSel ? "#ffffff" : "#d1fae5"; c.font = (isSel ? "800 " : "700 ") + "9px Consolas, monospace"; c.textAlign = "left";
          c.fillText(ac.callsign, lx, ly);
        }
      }
    }
  }

  registerScene({
    id: "command",
    order: 40,
    tab: "04 COMMAND",
    onTap: function (x, y) {
      for (var i = cmdHits.length - 1; i >= 0; i--) {
        var h = cmdHits[i];
        if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) {
          if (h.cs !== undefined) cmdSelectedCs = h.cs;
          if (h.view) cmdView = h.view;
          return;
        }
      }
    },
    tick: function (c, w, h, t) {
      var p = pal();
      cmdHits = [];
      c.fillStyle = "#05070c"; c.fillRect(0, 0, w, h);

      var pad = 20, gap = 12, barY = 8, barH = 28, topY = barY + barH + 10, cardH = h - topY - 14;
      var fl = world.flights;
      var wx = world.weather;
      var mt = world.metar;
      var mb = world.mbta;
      var tele = sys.telemetry || {};
      var flags = life.flags || {};
      var prof = life.profile || {};

      function box(x, y, bw, bh, title) {
        c.fillStyle = "rgba(13, 18, 29, 0.90)"; c.fillRect(x, y, bw, bh);
        c.strokeStyle = "rgba(255,255,255,0.11)"; c.lineWidth = 1; c.strokeRect(x, y, bw, bh);
        if (title) {
          c.textAlign = "left"; c.fillStyle = p.mut; c.font = "800 10px Segoe UI, sans-serif";
          c.fillText(title, x + 14, y + 21);
        }
      }

      // ---- Top Sub-View Switcher Bar ----
      var subTabs = [
        { id: "overview", lbl: "OVERVIEW" },
        { id: "airspace", lbl: "AIRSPACE" + (fl && fl.airborne != null ? " (" + fl.airborne + ")" : "") },
        { id: "buffs", lbl: "LIFE BUFFS (" + (life.buffs || []).length + ")" },
        { id: "ops", lbl: "OPS & TRANSIT" }
      ];
      var tx = pad;
      c.font = "800 10.5px Consolas, monospace";
      for (var stIdx = 0; stIdx < subTabs.length; stIdx++) {
        var stTab = subTabs[stIdx];
        var tw = Math.max(96, Math.ceil(c.measureText(stTab.lbl).width) + 24);
        var isAct = cmdView === stTab.id;
        c.fillStyle = isAct ? p.a1 : "rgba(18, 25, 38, 0.92)";
        c.fillRect(tx, barY, tw, barH);
        c.strokeStyle = isAct ? p.a1 : "rgba(255,255,255,0.14)";
        c.lineWidth = 1;
        c.strokeRect(tx, barY, tw, barH);
        c.fillStyle = isAct ? "#05070c" : p.txt;
        c.textAlign = "center";
        c.fillText(stTab.lbl, tx + tw * 0.5, barY + 18);
        cmdHits.push({ x: tx, y: barY, w: tw, h: barH, view: stTab.id });
        tx += tw + 8;
      }

      // Right-aligned live status pills in Command top bar
      c.textAlign = "right";
      var discSt = flags.discord_status || "OFFLINE";
      var discPillTxt = discSt === "PARTY" ? "DISC PARTY" : (discSt === "VOICE_READY" ? "VOICE SOLO" : (discSt === "IDLE" ? "DISC IDLE" : "DISC OFF"));
      var discPillCol = discSt === "PARTY" ? "#818cf8" : (discSt === "VOICE_READY" ? "#a5b4fc" : "#64748b");
      var rxCursor = w - pad;
      c.font = "800 10px Consolas, monospace";
      var dpW = Math.ceil(c.measureText(discPillTxt).width) + 18;
      c.fillStyle = "rgba(18,25,38,0.92)"; c.fillRect(rxCursor - dpW, barY + 2, dpW, barH - 4);
      c.strokeStyle = discPillCol; c.strokeRect(rxCursor - dpW, barY + 2, dpW, barH - 4);
      c.fillStyle = discPillCol; c.textAlign = "center";
      c.fillText(discPillTxt, rxCursor - dpW * 0.5, barY + 18);
      cmdHits.push({ x: rxCursor - dpW, y: barY, w: dpW, h: barH, view: "buffs" });
      rxCursor -= dpW + 8;

      if (mt) {
        var mtTxt = mt.station + " " + mt.flt_cat + " · " + mt.wind;
        var mtW = Math.ceil(c.measureText(mtTxt).width) + 18;
        var mtCol = metarColor(mt.flt_cat);
        c.fillStyle = "rgba(18,25,38,0.92)"; c.fillRect(rxCursor - mtW, barY + 2, mtW, barH - 4);
        c.strokeStyle = mtCol; c.strokeRect(rxCursor - mtW, barY + 2, mtW, barH - 4);
        c.fillStyle = mtCol; c.textAlign = "center";
        c.fillText(mtTxt, rxCursor - mtW * 0.5, barY + 18);
        cmdHits.push({ x: rxCursor - mtW, y: barY, w: mtW, h: barH, view: "ops" });
      }
      c.textAlign = "left";

      // ==================== SUB-VIEW 1: OVERVIEW ====================
      if (cmdView === "overview") {
        var w1 = 274, w2 = 374, w3 = w - pad * 2 - gap * 2 - w1 - w2;
        var x1 = pad, x2 = x1 + w1 + gap, x3 = x2 + w2 + gap;

        // Col 1: Boston Weather + KBOS METAR footer
        box(x1, topY, w1, cardH, (wx ? wx.city : "BOSTON") + " · LIVE WEATHER");
        if (wx) {
          c.fillStyle = p.a1; c.font = "300 66px Segoe UI, sans-serif"; c.fillText(wx.temp_f + "°", x1 + 14, topY + 96);
          c.fillStyle = p.txt; c.font = "800 14px Segoe UI, sans-serif"; c.fillText(wx.cond, x1 + 14, topY + 124);
          c.fillStyle = p.mut; c.font = "700 11.5px Consolas, monospace"; c.fillText("FEELS LIKE " + wx.feels_f + "°F", x1 + 14, topY + 146);
          var wrows = [
            ["HIGH / LOW", wx.high_f + "° / " + wx.low_f + "°"],
            ["WIND", wx.wind_mph + " MPH"],
            ["HUMIDITY", wx.humidity + "%"],
            ["PRECIP", wx.precip_pct + "%"],
            ["SUN", (wx.sunrise || "--:--") + " / " + (wx.sunset || "--:--")]
          ];
          for (var wr = 0; wr < wrows.length; wr++) {
            var ry = topY + 184 + wr * 40;
            c.strokeStyle = "rgba(255,255,255,0.07)"; c.beginPath(); c.moveTo(x1 + 14, ry - 16); c.lineTo(x1 + w1 - 14, ry - 16); c.stroke();
            c.fillStyle = p.mut; c.font = "700 10.5px Segoe UI, sans-serif"; c.textAlign = "left"; c.fillText(wrows[wr][0], x1 + 14, ry + 3);
            c.fillStyle = p.txt; c.font = "700 13px Consolas, monospace"; c.textAlign = "right"; c.fillText(wrows[wr][1], x1 + w1 - 14, ry + 3);
          }
          c.textAlign = "left";
        }
        // KBOS METAR mini-box at bottom of col 1
        var mBoxY = topY + cardH - 84;
        c.fillStyle = "rgba(0,0,0,0.40)"; c.fillRect(x1 + 12, mBoxY, w1 - 24, 72);
        c.strokeStyle = "rgba(255,255,255,0.09)"; c.strokeRect(x1 + 12, mBoxY, w1 - 24, 72);
        cmdHits.push({ x: x1 + 12, y: mBoxY, w: w1 - 24, h: 72, view: "ops" });
        if (mt) {
          c.fillStyle = p.mut; c.font = "800 9.5px Segoe UI, sans-serif"; c.fillText("LOGAN (" + mt.station + ") METAR", x1 + 20, mBoxY + 18);
          c.fillStyle = metarColor(mt.flt_cat); c.font = "800 11px Consolas, monospace"; c.textAlign = "right";
          c.fillText(mt.flt_cat, x1 + w1 - 20, mBoxY + 18);
          c.textAlign = "left"; c.fillStyle = p.txt; c.font = "700 11.5px Consolas, monospace";
          c.fillText("WIND " + mt.wind + " · VIS " + mt.visib, x1 + 20, mBoxY + 40);
          c.fillStyle = p.mut; c.font = "700 10.5px Consolas, monospace";
          c.fillText("CEIL " + mt.ceiling + " · ALT " + mt.altim, x1 + 20, mBoxY + 59);
        } else {
          c.fillStyle = p.mut; c.font = "700 10.5px Consolas, monospace"; c.fillText("LOGAN METAR · LOADING...", x1 + 20, mBoxY + 40);
        }

        // Col 2: Radar + Top 5 Rich Enriched Flights
        var rangeNm = (fl && fl.range_nm) || 100;
        box(x2, topY, w2, cardH, "OVERHEAD AIRSPACE · " + rangeNm + " NM RADAR");
        drawRadar(c, x2 + w2 * 0.5, topY + 128, 96, fl, t, p, cmdSelectedCs, true, "airspace");

        if (fl && fl.aircraft) {
          c.fillStyle = "#34d399"; c.font = "800 12px Consolas, monospace";
          c.fillText(fl.airborne + " AIRBORNE · " + (fl.ground || 0) + " AT GATE", x2 + 14, topY + 244);
          c.textAlign = "right"; c.fillStyle = p.mut; c.font = "700 9.5px Consolas, monospace";
          c.fillText("TAP FLIGHT FOR DETAILS →", x2 + w2 - 14, topY + 244);
          c.textAlign = "left";

          var shown = Math.min(5, fl.aircraft.length);
          for (var ai = 0; ai < shown; ai++) {
            var a2 = fl.aircraft[ai], ry2 = topY + 254 + ai * 44;
            var col2 = acColor(a2);
            c.fillStyle = "rgba(0,0,0,0.38)"; c.fillRect(x2 + 12, ry2, w2 - 24, 38);
            c.fillStyle = col2; c.fillRect(x2 + 12, ry2, 3, 38);
            cmdHits.push({ x: x2 + 12, y: ry2, w: w2 - 24, h: 38, view: "airspace", cs: a2.callsign });

            // Line 1: Airline + Callsign | Alt + Trend + Dist
            c.fillStyle = p.txt; c.font = "800 11.5px Consolas, monospace";
            var titleStr = (a2.airline || a2.callsign).slice(0, 14) + " · " + a2.callsign;
            c.fillText(titleStr, x2 + 21, ry2 + 15);
            c.textAlign = "right"; c.fillStyle = col2; c.font = "700 11px Consolas, monospace";
            var altStr = (Math.round(a2.alt / 100) * 100).toLocaleString() + "ft " + acTrendArrow(a2.baro_rate || 0) + " · " + a2.dist_nm + "nm";
            c.fillText(altStr, x2 + w2 - 20, ry2 + 15);

            // Line 2: Route + Aircraft Model | Speed + Tag
            c.textAlign = "left";
            var subX = x2 + 21;
            if (a2.route) {
              c.fillStyle = "#38bdf8"; c.font = "800 10.5px Consolas, monospace";
              c.fillText(a2.route, subX, ry2 + 31);
              subX += Math.ceil(c.measureText(a2.route).width) + 8;
            }
            c.fillStyle = p.mut; c.font = "700 10px Consolas, monospace";
            c.fillText((a2.model || a2.type || "---").slice(0, 16), subX, ry2 + 31);
            c.textAlign = "right"; c.fillStyle = p.mut;
            var tag = a2.military ? "MIL · " : (a2.heli ? "HELI · " : (a2.heavy ? "HVY · " : ""));
            c.fillText(tag + (a2.gs || 0) + "kt", x2 + w2 - 20, ry2 + 31);
            c.textAlign = "left";
          }
        }

        // Col 3: Desk & Life RPG Status (5 accurate cards)
        box(x3, topY, w3, cardH, "DESK & LIFE RPG STATUS");
        var discVal = discSt === "PARTY" ? "PARTY LIVE" : (discSt === "VOICE_READY" ? "VOICE SOLO" : (discSt === "IDLE" ? "APP IDLE" : "OFFLINE"));
        var discSub = discSt === "PARTY" ? "+2 ALLIES ACTIVE!" : (discSt === "VOICE_READY" ? "WAITING FOR SQUAD" : (tele.discord_mic_muted ? "BRIDGE MUTED" : "NOT IN VOICE"));
        var discCol = discSt === "PARTY" ? "#818cf8" : (discSt === "VOICE_READY" ? "#a5b4fc" : (tele.discord_mic_muted ? "#ff453a" : "#94a3b8"));
        var shModTxt = (tele.sheldon_models && tele.sheldon_models.length) ? tele.sheldon_models[0] : "LOCAL AI & HA NODE";
        var buffSub = (life.buffs && life.buffs.length)
          ? life.buffs.slice(0, 2).map(function (b) { return b.label; }).join(" · ").slice(0, 26)
          : "CALM DESK MODE";

        var items = [
          { lbl: "HYPERION GPU", val: tele.gpu_temp != null ? tele.gpu_temp + "°C · " + tele.gpu_util + "%" : "--", sub: (tele.gpu_power != null ? tele.gpu_power + "W · CPU " + tele.cpu + "%" : "READY"), col: p.a1, view: "ops" },
          { lbl: "SHELDON SERVER", val: tele.sheldon_online === true ? "ONLINE" : (tele.sheldon_online === false ? "ASLEEP (2.5W)" : "CHECKING"), sub: shModTxt, col: tele.sheldon_online ? "#22c55e" : "#f59e0b", view: "ops" },
          { lbl: "DISCORD VOICE", val: discVal, sub: discSub, col: discCol, view: "buffs" },
          { lbl: "LIFE BUFFS LIVE", val: (life.buffs || []).length + " ACTIVE", sub: buffSub, col: "#00f0ff", view: "buffs" },
          { lbl: "CROSS-GAME META", val: "ERA " + ((prof.starforge_era || 0) + 1) + " · FL " + (prof.dungeon_best_floor || 1), sub: (prof.warp_relics || 0) + " RELICS · " + (life.realms || []).length + " REALMS", col: p.a2, view: "buffs" }
        ];
        for (var st = 0; st < items.length; st++) {
          var sy2 = topY + 34 + st * 88;
          c.fillStyle = "rgba(0,0,0,0.38)"; c.fillRect(x3 + 12, sy2, w3 - 24, 78);
          c.strokeStyle = "rgba(255,255,255,0.08)"; c.strokeRect(x3 + 12, sy2, w3 - 24, 78);
          cmdHits.push({ x: x3 + 12, y: sy2, w: w3 - 24, h: 78, view: items[st].view });
          c.fillStyle = p.mut; c.font = "800 9.5px Segoe UI, sans-serif"; c.fillText(items[st].lbl, x3 + 22, sy2 + 20);
          c.fillStyle = items[st].col; c.font = "800 18px Consolas, monospace"; c.fillText(items[st].val, x3 + 22, sy2 + 46);
          c.fillStyle = p.mut; c.font = "700 10px Consolas, monospace"; c.fillText(items[st].sub, x3 + 22, sy2 + 65);
        }

      // ==================== SUB-VIEW 2: AIRSPACE EXPLORER ====================
      } else if (cmdView === "airspace") {
        var leftW = 322, rightW = w - pad * 2 - gap - leftW;
        var lx0 = pad, rx0 = pad + leftW + gap;
        var acArr = (fl && fl.aircraft) || [];
        var sel = null;
        for (var si = 0; si < acArr.length; si++) {
          if (acArr[si].callsign === cmdSelectedCs) { sel = acArr[si]; break; }
        }
        if (!sel && acArr.length) { sel = acArr[0]; cmdSelectedCs = sel.callsign; }

        // Left: Large Radar + Selected Flight Inspector
        box(lx0, topY, leftW, cardH, "LIVE RADAR · " + ((fl && fl.range_nm) || 100) + " NM");
        drawRadar(c, lx0 + leftW * 0.5, topY + 138, 108, fl, t, p, sel ? sel.callsign : "", true, "airspace");

        // Category Legend
        var leg = [["JET", "#6ee7b7"], ["HEAVY", "#fbbf24"], ["HELI", "#c084fc"], ["MIL", "#f43f5e"]];
        for (var li = 0; li < leg.length; li++) {
          var legX = lx0 + 18 + li * 74, legY = topY + 263;
          c.fillStyle = leg[li][1]; c.fillRect(legX, legY - 7, 7, 7);
          c.fillStyle = p.mut; c.font = "700 9.5px Consolas, monospace"; c.fillText(leg[li][0], legX + 11, legY);
        }

        // Inspector Card
        var insY = topY + 276, insH = cardH - 288;
        c.fillStyle = "rgba(0,0,0,0.46)"; c.fillRect(lx0 + 12, insY, leftW - 24, insH);
        c.strokeStyle = sel ? acColor(sel) : "rgba(255,255,255,0.12)"; c.strokeRect(lx0 + 12, insY, leftW - 24, insH);
        if (sel) {
          c.fillStyle = acColor(sel); c.font = "800 15px Consolas, monospace";
          c.fillText((sel.airline || "AIRCRAFT").slice(0, 18), lx0 + 22, insY + 24);
          c.textAlign = "right"; c.fillStyle = p.txt; c.font = "800 13px Consolas, monospace";
          c.fillText(sel.callsign, lx0 + leftW - 22, insY + 24);
          c.textAlign = "left";

          c.fillStyle = "#38bdf8"; c.font = "800 13px Consolas, monospace";
          var rtLine = sel.route
            ? (sel.route + (sel.origin_city ? " · " + sel.origin_city + " → " + sel.dest_city : ""))
            : "ROUTE UNFILED / LOCAL FLIGHT";
          c.fillText(rtLine.slice(0, 34), lx0 + 22, insY + 48);

          var rateTxt = (sel.baro_rate || 0) >= 250 ? ("▲ +" + sel.baro_rate + " fpm")
            : ((sel.baro_rate || 0) <= -250 ? ("▼ " + sel.baro_rate + " fpm") : "— LEVEL");
          var mph = Math.round((sel.gs || 0) * 1.15078);
          var detRows = [
            ["AIRCRAFT", (sel.model || sel.type) + (sel.reg ? " (" + sel.reg + ")" : "")],
            ["ALTITUDE", sel.alt.toLocaleString() + " ft · " + rateTxt],
            ["SPEED", (sel.gs || 0) + " kt (" + mph + " mph)"],
            ["VECTOR", "HDG " + (sel.track || 0) + "° · " + sel.dist_nm + " nm · HEX " + (sel.hex || "--")]
          ];
          for (var dr = 0; dr < detRows.length; dr++) {
            var dy = insY + 76 + dr * 29;
            c.fillStyle = p.mut; c.font = "700 9.5px Segoe UI, sans-serif"; c.fillText(detRows[dr][0], lx0 + 22, dy);
            c.fillStyle = p.txt; c.font = "700 11px Consolas, monospace"; c.textAlign = "right";
            c.fillText(detRows[dr][1].slice(0, 28), lx0 + leftW - 22, dy);
            c.textAlign = "left";
          }
        } else {
          c.fillStyle = p.mut; c.font = "700 11px Consolas, monospace";
          c.fillText("NO AIRCRAFT IN RANGE", lx0 + 22, insY + 44);
        }

        // Right: Full-Width Enriched Flights Table (up to 10 rows)
        box(rx0, topY, rightW, cardH, "OVERHEAD FLIGHTS TABLE · " + ((fl && fl.airborne) || 0) + " AIRBORNE · TAP ROW TO INSPECT");
        var thY = topY + 44;
        c.fillStyle = p.mut; c.font = "800 9.5px Consolas, monospace";
        c.fillText("AIRLINE / FLT", rx0 + 16, thY);
        c.fillText("ROUTE", rx0 + 196, thY);
        c.fillText("AIRCRAFT", rx0 + 276, thY);
        c.textAlign = "right";
        c.fillText("ALTITUDE", rx0 + 472, thY);
        c.fillText("SPD", rx0 + 522, thY);
        c.fillText("DIST", rx0 + rightW - 14, thY);
        c.textAlign = "left";
        c.strokeStyle = "rgba(255,255,255,0.12)"; c.beginPath(); c.moveTo(rx0 + 12, thY + 7); c.lineTo(rx0 + rightW - 12, thY + 7); c.stroke();

        var maxRows = Math.min(10, acArr.length);
        for (var ti = 0; ti < maxRows; ti++) {
          var rowAc = acArr[ti], ry3 = thY + 14 + ti * 40;
          var isRowSel = sel && rowAc.callsign === sel.callsign;
          var rCol = acColor(rowAc);
          c.fillStyle = isRowSel ? "rgba(56, 189, 248, 0.16)" : (ti % 2 === 0 ? "rgba(0,0,0,0.34)" : "rgba(255,255,255,0.025)");
          c.fillRect(rx0 + 12, ry3, rightW - 24, 35);
          c.fillStyle = rCol; c.fillRect(rx0 + 12, ry3, 3, 35);
          if (isRowSel) { c.strokeStyle = p.a1; c.strokeRect(rx0 + 12, ry3, rightW - 24, 35); }
          cmdHits.push({ x: rx0 + 12, y: ry3, w: rightW - 24, h: 35, view: "airspace", cs: rowAc.callsign });

          c.fillStyle = p.txt; c.font = "800 11.5px Consolas, monospace";
          c.fillText((rowAc.airline || "Aircraft").slice(0, 15), rx0 + 22, ry3 + 15);
          c.fillStyle = p.mut; c.font = "700 9.5px Consolas, monospace";
          c.fillText(rowAc.callsign + (rowAc.reg ? " · " + rowAc.reg : ""), rx0 + 22, ry3 + 29);

          c.fillStyle = rowAc.route ? "#38bdf8" : p.mut; c.font = "800 11px Consolas, monospace";
          c.fillText(rowAc.route || "—", rx0 + 196, ry3 + 22);

          c.fillStyle = p.txt; c.font = "700 10.5px Consolas, monospace";
          c.fillText((rowAc.model || rowAc.type || "---").slice(0, 13), rx0 + 276, ry3 + 22);

          c.textAlign = "right";
          c.fillStyle = rCol; c.font = "700 11px Consolas, monospace";
          c.fillText((Math.round(rowAc.alt / 100) * 100).toLocaleString() + "ft " + acTrendArrow(rowAc.baro_rate || 0), rx0 + 472, ry3 + 22);
          c.fillStyle = p.txt;
          c.fillText((rowAc.gs || 0) + "kt", rx0 + 522, ry3 + 22);
          c.fillStyle = p.mut;
          c.fillText(rowAc.dist_nm + "nm", rx0 + rightW - 18, ry3 + 22);
          c.textAlign = "left";
        }

      // ==================== SUB-VIEW 3: LIFE BUFFS & DESK LEDGER ====================
      } else if (cmdView === "buffs") {
        var bLeftW = 592, bRightW = w - pad * 2 - gap - bLeftW;
        var bx1 = pad, bx2 = pad + bLeftW + gap;

        box(bx1, topY, bLeftW, cardH, "LIVE LIFE-RPG BUFF MATRIX · REAL WINDOWS TELEMETRY");
        var led = life.ledger || [];
        var lhY = topY + 42;
        c.fillStyle = p.mut; c.font = "800 9.5px Consolas, monospace";
        c.fillText("STATE", bx1 + 16, lhY);
        c.fillText("BUFF", bx1 + 88, lhY);
        c.fillText("GAME EFFECT", bx1 + 224, lhY);
        c.fillText("LIVE TRIGGER TELEMETRY", bx1 + 382, lhY);
        c.strokeStyle = "rgba(255,255,255,0.12)"; c.beginPath(); c.moveTo(bx1 + 12, lhY + 7); c.lineTo(bx1 + bLeftW - 12, lhY + 7); c.stroke();

        for (var bi = 0; bi < led.length; bi++) {
          var lb = led[bi], by3 = lhY + 14 + bi * 58;
          var isOn = !!lb.active;
          var isSolo = !isOn && lb.state === "VOICE_READY";
          var bCol = isOn ? lb.col : (isSolo ? "#a5b4fc" : "#475569");
          c.fillStyle = isOn ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.34)";
          c.fillRect(bx1 + 12, by3, bLeftW - 24, 50);
          c.fillStyle = bCol; c.fillRect(bx1 + 12, by3, 4, 50);
          c.strokeStyle = isOn ? bCol : "rgba(255,255,255,0.06)";
          c.strokeRect(bx1 + 12, by3, bLeftW - 24, 50);

          // ON / SOLO / OFF pill
          var pillLabel = isOn ? "ON" : (isSolo ? "SOLO" : "OFF");
          c.fillStyle = isOn ? bCol : "rgba(30,41,59,0.9)";
          c.fillRect(bx1 + 22, by3 + 15, 52, 20);
          c.fillStyle = isOn ? "#05070c" : (isSolo ? "#a5b4fc" : "#94a3b8");
          c.font = "800 10px Consolas, monospace"; c.textAlign = "center";
          c.fillText(pillLabel, bx1 + 48, by3 + 29);
          c.textAlign = "left";

          c.fillStyle = isOn ? p.txt : p.mut; c.font = "800 12px Consolas, monospace";
          c.fillText((lb.label || "").slice(0, 15), bx1 + 88, by3 + 30);
          c.fillStyle = isOn ? bCol : "#64748b"; c.font = "700 10.5px Consolas, monospace";
          c.fillText((lb.effect || "").slice(0, 21), bx1 + 224, by3 + 30);
          c.fillStyle = isOn ? p.txt : p.mut; c.font = "700 10px Consolas, monospace";
          c.fillText((lb.detail || "").slice(0, 30), bx1 + 382, by3 + 30);
        }

        // Right Column: Desk Activity Ledger + Cross-Game Meta + Unlocked Realms
        var topBoxH = 190, midBoxH = 112, botBoxH = cardH - topBoxH - midBoxH - 20;
        box(bx2, topY, bRightW, topBoxH, "DESK ACTIVITY LEDGER");
        var actRows = [
          { lbl: "CODING / IDE", mins: prof.coding_mins || 0, col: "#00f0ff" },
          { lbl: "ACTIVE GAMING", mins: prof.gaming_mins || 0, col: "#f97316" },
          { lbl: "DISCORD PARTY", mins: prof.discord_mins || 0, col: "#818cf8" }
        ];
        var maxMins = Math.max(60, actRows[0].mins, actRows[1].mins, actRows[2].mins);
        for (var ar = 0; ar < actRows.length; ar++) {
          var ay4 = topY + 46 + ar * 46;
          c.fillStyle = p.mut; c.font = "800 10px Segoe UI, sans-serif"; c.fillText(actRows[ar].lbl, bx2 + 14, ay4);
          c.textAlign = "right"; c.fillStyle = actRows[ar].col; c.font = "800 13px Consolas, monospace";
          c.fillText(fmtMinsHm(actRows[ar].mins), bx2 + bRightW - 14, ay4);
          c.textAlign = "left";
          c.fillStyle = "rgba(255,255,255,0.08)"; c.fillRect(bx2 + 14, ay4 + 8, bRightW - 28, 9);
          var bw2 = Math.max(4, Math.min(1, actRows[ar].mins / maxMins) * (bRightW - 28));
          c.fillStyle = actRows[ar].col; c.fillRect(bx2 + 14, ay4 + 8, bw2, 9);
        }

        var midY2 = topY + topBoxH + 10;
        box(bx2, midY2, bRightW, midBoxH, "CROSS-GAME PROGRESSION");
        var metaCols = [
          ["STARFORGE", "ERA " + ((prof.starforge_era || 0) + 1), p.a1],
          ["DUNGEON", "FL " + (prof.dungeon_best_floor || 1), p.a2],
          ["RELICS", String(prof.warp_relics || 0), "#c084fc"]
        ];
        var mcW = (bRightW - 28) / 3;
        for (var mc = 0; mc < metaCols.length; mc++) {
          var mx0 = bx2 + 14 + mc * mcW;
          c.fillStyle = "rgba(0,0,0,0.38)"; c.fillRect(mx0, midY2 + 34, mcW - 6, 64);
          c.fillStyle = p.mut; c.font = "800 9px Segoe UI, sans-serif"; c.fillText(metaCols[mc][0], mx0 + 8, midY2 + 52);
          c.fillStyle = metaCols[mc][2]; c.font = "800 18px Consolas, monospace"; c.fillText(metaCols[mc][1], mx0 + 8, midY2 + 82);
        }

        var botY2 = midY2 + midBoxH + 10;
        box(bx2, botY2, bRightW, botBoxH, "UNLOCKED REALMS (" + (life.realms || []).length + ")");
        var realms = life.realms || [];
        for (var rli = 0; rli < Math.min(5, realms.length); rli++) {
          var rl = realms[rli], rly = botY2 + 40 + rli * 24;
          c.fillStyle = (rl.palette && rl.palette.accent) || p.a1;
          c.fillRect(bx2 + 14, rly - 8, 5, 11);
          c.fillStyle = p.txt; c.font = "800 10px Consolas, monospace";
          c.fillText(rl.name.slice(0, 17), bx2 + 24, rly + 1);
          c.textAlign = "right"; c.fillStyle = p.mut; c.font = "700 9.5px Consolas, monospace";
          c.fillText((rl.bonus || "").slice(0, 19), bx2 + bRightW - 14, rly + 1);
          c.textAlign = "left";
        }

      // ==================== SUB-VIEW 4: OPS, INFRASTRUCTURE & TRANSIT ====================
      } else if (cmdView === "ops") {
        var halfW = Math.floor((w - pad * 2 - gap) * 0.5);
        var ox1 = pad, ox2 = pad + halfW + gap;
        var ltH = 282, lbH = cardH - ltH - 10;
        var rtH = 204, rbH = cardH - rtH - 10;

        // Top-Left: Hyperion Rig Metrics + Top 5 Processes
        box(ox1, topY, halfW, ltH, "HYPERION WORKSTATION · HARDWARE & TOP PROCESSES");
        var rigTiles = [
          ["RTX 4090", (tele.gpu_temp != null ? tele.gpu_temp + "°C · " + tele.gpu_util + "%" : "--"), p.a1],
          ["VRAM / PWR", (tele.gpu_vram_used != null ? tele.gpu_vram_used + "/" + tele.gpu_vram_total + "G" : "--") + (tele.gpu_power != null ? " · " + tele.gpu_power + "W" : ""), p.a2],
          ["CPU / RAM", (tele.cpu != null ? tele.cpu + "%" : "--") + " · " + (tele.ram_used_gb != null ? tele.ram_used_gb + "G" : (tele.ram + "%")), "#38bdf8"],
          ["DISK C: FREE", tele.disk_free_gb != null ? (tele.disk_free_gb + " GB (" + (100 - (tele.disk_pct || 0)) + "%)") : "--", "#22c55e"],
          ["NET ↓ / ↑", (tele.net_down_mbps != null ? tele.net_down_mbps : "0.0") + " / " + (tele.net_up_mbps != null ? tele.net_up_mbps : "0.0") + " Mbps", "#c084fc"],
          ["UPTIME", tele.uptime_h != null ? (tele.uptime_h + " HRS") : "--", p.txt]
        ];
        var rtW = (halfW - 32) / 3;
        for (var rti = 0; rti < rigTiles.length; rti++) {
          var colI = rti % 3, rowI = Math.floor(rti / 3);
          var rx3 = ox1 + 12 + colI * (rtW + 4), ry4 = topY + 32 + rowI * 48;
          c.fillStyle = "rgba(0,0,0,0.38)"; c.fillRect(rx3, ry4, rtW, 42);
          c.fillStyle = p.mut; c.font = "800 8.5px Segoe UI, sans-serif"; c.fillText(rigTiles[rti][0], rx3 + 8, ry4 + 14);
          c.fillStyle = rigTiles[rti][2]; c.font = "800 12px Consolas, monospace"; c.fillText(rigTiles[rti][1].slice(0, 17), rx3 + 8, ry4 + 33);
        }

        // Top 5 Processes mini-table
        var pY0 = topY + 140;
        c.fillStyle = p.mut; c.font = "800 9px Consolas, monospace";
        c.fillText("TOP PROCESSES (BY RAM)", ox1 + 14, pY0);
        c.textAlign = "right"; c.fillText("RAM", ox1 + halfW - 76, pY0); c.fillText("CPU", ox1 + halfW - 14, pY0); c.textAlign = "left";
        var procs = tele.top_procs || [];
        for (var pi = 0; pi < Math.min(5, procs.length); pi++) {
          var pr = procs[pi], py4 = pY0 + 8 + pi * 25;
          c.fillStyle = pi % 2 === 0 ? "rgba(0,0,0,0.30)" : "rgba(255,255,255,0.02)";
          c.fillRect(ox1 + 12, py4, halfW - 24, 22);
          c.fillStyle = p.txt; c.font = "700 10.5px Consolas, monospace"; c.fillText(pr.name, ox1 + 18, py4 + 15);
          c.textAlign = "right";
          c.fillStyle = p.a2; c.fillText(pr.ram_mb + " MB", ox1 + halfW - 76, py4 + 15);
          c.fillStyle = p.mut; c.fillText(pr.cpu + "%", ox1 + halfW - 18, py4 + 15);
          c.textAlign = "left";
        }

        // Bottom-Left: Sheldon & Home Node (0W Passive)
        var lbY = topY + ltH + 10;
        box(ox1, lbY, halfW, lbH, "SHELDON & HOME NODE (PASSIVE · 0W WAKE)");
        var shRows = [
          ["SHELDON SERVER", tele.sheldon_online === true ? "ONLINE" : (tele.sheldon_online === false ? "ASLEEP (2.5W S3)" : "CHECKING"), tele.sheldon_online ? "#22c55e" : "#f59e0b"],
          ["LLAMA-SWAP GPU0", (tele.sheldon_models && tele.sheldon_models.length) ? tele.sheldon_models.join(", ") : (tele.sheldon_online ? "IDLE (0 LOADED)" : "SLEEPING"), tele.sheldon_online ? "#38bdf8" : p.mut],
          ["HOME ASSISTANT", tele.sheldon_online ? "ONLINE · :8123" : "PAUSED (SHELDON S3)", tele.sheldon_online ? "#22c55e" : p.mut],
          ["DISCORD BRIDGE", tele.discord_mic_muted ? "MUTED (AGY LIVE)" : (tele.discord_mic_bridge ? "VB-CABLE LIVE" : "STANDBY"), tele.discord_mic_muted ? "#ff453a" : "#22c55e"],
          ["VOICE / PARTY", discPillTxt + (flags.discord_audio_age_s != null && flags.discord_in_voice ? " · AUDIO " + Math.round(flags.discord_audio_age_s) + "s" : ""), discPillCol]
        ];
        for (var sr = 0; sr < shRows.length; sr++) {
          var sry = lbY + 34 + sr * 29;
          c.fillStyle = sr % 2 === 0 ? "rgba(0,0,0,0.32)" : "rgba(255,255,255,0.02)";
          c.fillRect(ox1 + 12, sry, halfW - 24, 24);
          c.fillStyle = p.mut; c.font = "700 10px Segoe UI, sans-serif"; c.fillText(shRows[sr][0], ox1 + 18, sry + 16);
          c.textAlign = "right"; c.fillStyle = shRows[sr][2]; c.font = "800 11px Consolas, monospace";
          c.fillText(shRows[sr][1].slice(0, 28), ox1 + halfW - 18, sry + 16);
          c.textAlign = "left";
        }

        // Top-Right: Logan Airport (KBOS) METAR
        box(ox2, topY, halfW, rtH, "BOSTON LOGAN (" + ((mt && mt.station) || "KBOS") + ") · AVIATION METAR");
        if (mt) {
          var mc2 = metarColor(mt.flt_cat);
          c.fillStyle = mc2; c.fillRect(ox2 + halfW - 76, topY + 10, 62, 20);
          c.fillStyle = "#05070c"; c.font = "800 11px Consolas, monospace"; c.textAlign = "center";
          c.fillText(mt.flt_cat, ox2 + halfW - 45, topY + 24);
          c.textAlign = "left";

          var mTiles = [
            ["WIND", mt.wind],
            ["VISIBILITY", mt.visib],
            ["CEILING", mt.ceiling],
            ["ALTIMETER", mt.altim],
            ["TEMP / DEWP", (mt.temp_c != null ? mt.temp_c + "°C" : "--") + " / " + (mt.dewp_c != null ? mt.dewp_c + "°C" : "--")],
            ["WEATHER", wx ? wx.cond : "--"]
          ];
          for (var mti = 0; mti < mTiles.length; mti++) {
            var mcI = mti % 3, mrI = Math.floor(mti / 3);
            var mx3 = ox2 + 12 + mcI * (rtW + 4), my3 = topY + 38 + mrI * 50;
            c.fillStyle = "rgba(0,0,0,0.38)"; c.fillRect(mx3, my3, rtW, 44);
            c.fillStyle = p.mut; c.font = "800 8.5px Segoe UI, sans-serif"; c.fillText(mTiles[mti][0], mx3 + 8, my3 + 15);
            c.fillStyle = p.txt; c.font = "800 12px Consolas, monospace"; c.fillText(String(mTiles[mti][1]).slice(0, 15), mx3 + 8, my3 + 34);
          }
          // Raw METAR string
          c.fillStyle = "rgba(0,0,0,0.42)"; c.fillRect(ox2 + 12, topY + 144, halfW - 24, 48);
          c.fillStyle = "#94a3b8"; c.font = "700 9.5px Consolas, monospace";
          var rawM = mt.raw || "";
          c.fillText(rawM.slice(0, 52), ox2 + 18, topY + 163);
          if (rawM.length > 52) c.fillText(rawM.slice(52, 104), ox2 + 18, topY + 180);
        } else {
          c.fillStyle = p.mut; c.font = "700 11px Consolas, monospace"; c.fillText("FETCHING KBOS METAR...", ox2 + 16, topY + 60);
        }

        // Bottom-Right: MBTA Live Departures (configured in local deck_buttons.json, defaults to Boston)
        var rbY = topY + rtH + 10;
        var mbTitle = mb ? ("MBTA LIVE TRANSIT · " + (mb.orange_station || "BOSTON")) : "MBTA LIVE TRANSIT · BOSTON";
        box(ox2, rbY, halfW, rbH, mbTitle);
        if (mb) {
          // Orange Line Section
          c.fillStyle = "#f97316"; c.fillRect(ox2 + 14, rbY + 34, 6, 14);
          c.fillStyle = "#f97316"; c.font = "800 10.5px Consolas, monospace";
          c.fillText("ORANGE LINE · " + (mb.orange_station || "DOWNTOWN") + " → BOSTON", ox2 + 26, rbY + 45);
          var oDeps = mb.orange || [];
          if (!oDeps.length) {
            c.fillStyle = p.mut; c.font = "700 10.5px Consolas, monospace"; c.fillText("NO LIVE PREDICTIONS", ox2 + 16, rbY + 72);
          } else {
            for (var oi = 0; oi < Math.min(3, oDeps.length); oi++) {
              var od = oDeps[oi], oy = rbY + 54 + oi * 28;
              c.fillStyle = "rgba(0,0,0,0.34)"; c.fillRect(ox2 + 12, oy, halfW - 24, 24);
              c.fillStyle = "#22c55e"; c.fillRect(ox2 + 18, oy + 9, 6, 6);
              c.fillStyle = p.txt; c.font = "700 11px Consolas, monospace"; c.fillText(od.dir, ox2 + 30, oy + 16);
              c.textAlign = "right";
              c.fillStyle = "#f97316"; c.font = "800 11.5px Consolas, monospace";
              c.fillText((od.mins === 0 ? "NOW" : (od.mins + " min")) + " · " + od.time_str, ox2 + halfW - 18, oy + 16);
              c.textAlign = "left";
            }
          }

          // Commuter Rail Section
          var crBaseY = rbY + 146;
          c.fillStyle = "#c084fc"; c.fillRect(ox2 + 14, crBaseY, 6, 14);
          c.fillStyle = "#c084fc"; c.font = "800 10.5px Consolas, monospace";
          c.fillText("COMMUTER RAIL · " + (mb.cr_station || "NORTH STATION"), ox2 + 26, crBaseY + 11);
          var cDeps = mb.commuter || [];
          if (!cDeps.length) {
            c.fillStyle = p.mut; c.font = "700 10.5px Consolas, monospace"; c.fillText("NO UPCOMING TRAINS", ox2 + 16, crBaseY + 38);
          } else {
            for (var ci2 = 0; ci2 < Math.min(3, cDeps.length); ci2++) {
              var cd = cDeps[ci2], cy3 = crBaseY + 20 + ci2 * 28;
              c.fillStyle = "rgba(0,0,0,0.34)"; c.fillRect(ox2 + 12, cy3, halfW - 24, 24);
              c.fillStyle = cd.live ? "#22c55e" : "#64748b"; c.font = "800 9px Consolas, monospace";
              c.fillText(cd.live ? "LIVE" : "SCHD", ox2 + 18, cy3 + 16);
              c.fillStyle = p.txt; c.font = "700 11px Consolas, monospace"; c.fillText(cd.dir, ox2 + 54, cy3 + 16);
              c.textAlign = "right";
              c.fillStyle = "#c084fc"; c.font = "800 11.5px Consolas, monospace";
              c.fillText((cd.mins === 0 ? "NOW" : (cd.mins + " min")) + " · " + cd.time_str, ox2 + halfW - 18, cy3 + 16);
              c.textAlign = "left";
            }
          }
        } else {
          c.fillStyle = p.mut; c.font = "700 11px Consolas, monospace"; c.fillText("FETCHING MBTA DEPARTURES...", ox2 + 16, rbY + 60);
        }
      }
    }
  });

  // ==================== HOST LIFECYCLE & SCENE SWITCHING ====================
  function rebuildTabs() {
    var wrap = document.getElementById("liveTabs");
    if (!wrap) return;
    wrap.innerHTML = "";
    for (var i = 0; i < scenes.length; i++) {
      (function (idx, sc) {
        var btn = document.createElement("button");
        btn.className = "live-tab" + (idx === sceneIdx ? " active" : "");
        btn.textContent = sc.tab || sc.id.toUpperCase();
        btn.addEventListener("click", function (e) { e.stopPropagation(); setScene(idx); });
        wrap.appendChild(btn);
      })(i, scenes[i]);
    }
  }

  function pollFeeds() {
    if (!active) return;
    fetch("/api/live_desk")
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d) return;
        if (d.home) world.home = d.home;
        if (d.iss) world.iss = d.iss;
        if (d.iss_trail) world.iss_trail = d.iss_trail;
        if (d.tiangong) world.tiangong = d.tiangong;
        if (d.tiangong_trail) world.tiangong_trail = d.tiangong_trail;
        if (Array.isArray(d.launches)) world.launches = d.launches;
        if (d.weather) world.weather = d.weather;
        if (d.flights) world.flights = d.flights;
        if (d.metar) world.metar = d.metar;
        if (d.mbta) world.mbta = d.mbta;
      })
      .catch(function () {});
    fetch("/api/life_rpg")
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.flags) {
          life = d;
          var cur = scenes[sceneIdx];
          if (cur && cur.onLifeUpdate) cur.onLifeUpdate(life);
        }
      })
      .catch(function () {});
  }

  function resize() {
    if (!canvas) return;
    var r = canvas.getBoundingClientRect();
    cw = Math.max(320, Math.floor(r.width || window.innerWidth));
    ch = Math.max(240, Math.floor(r.height || (window.innerHeight - 46)));
    canvas.width = cw;
    canvas.height = ch;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  function setScene(idx) {
    if (!scenes.length) return;
    var prev = scenes[sceneIdx];
    var nextIdx = (idx + scenes.length) % scenes.length;
    if (prev && prev.onExit && nextIdx !== sceneIdx) prev.onExit();
    sceneIdx = nextIdx;
    lastSceneSwitchTs = Date.now();
    var tabs = document.querySelectorAll("#liveTabs .live-tab");
    for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle("active", i === sceneIdx);
    var cur = scenes[sceneIdx];
    if (cur && cur.onEnter) cur.onEnter();
  }

  function isGameScene(sc) {
    return !!(sc && GAME_SCENE_IDS[sc.id]);
  }

  function syncRotateUI() {
    var btn = document.getElementById("btnIdlePin");
    if (btn) {
      btn.classList.toggle("active", rotateMode !== "off");
      btn.textContent = ROTATE_LABELS[rotateMode] || "ROTATE: OFF";
    }
    var pills = document.querySelectorAll(".rot-pill[data-rot]");
    for (var i = 0; i < pills.length; i++) {
      pills[i].classList.toggle("active", pills[i].getAttribute("data-rot") === rotateMode);
    }
  }

  function setRotateMode(mode) {
    if (ROTATE_MODES.indexOf(mode) === -1) mode = "off";
    rotateMode = mode;
    lastSceneSwitchTs = Date.now();
    try { localStorage.setItem("shield_rotate_mode", rotateMode); } catch (e) {}
    syncRotateUI();
  }

  function cycleRotateMode() {
    var next = ROTATE_MODES[(ROTATE_MODES.indexOf(rotateMode) + 1) % ROTATE_MODES.length];
    setRotateMode(next);
  }

  function checkAutoRotate() {
    if (!active || powerSaved || rotateMode === "off" || scenes.length < 2) return;
    var now = Date.now();
    var interval = ROTATE_MS[rotateMode] || 0;
    if (!interval) return;
    // Never interrupt while actively interacting (90s grace after any tap/click inside LiveIdle!)
    if (now - lastInteractTs < 90000) return;
    if (now - lastSceneSwitchTs < interval) return;

    var cur = scenes[sceneIdx];
    if (rotateMode === "info2" || rotateMode === "info5") {
      // Never rotate away from an active idle game!
      if (isGameScene(cur)) return;
      for (var step = 1; step < scenes.length; step++) {
        var candIdx = (sceneIdx + step) % scenes.length;
        if (!isGameScene(scenes[candIdx])) {
          setScene(candIdx);
          return;
        }
      }
      return;
    }
    setScene(sceneIdx + 1);
  }

  function enterById(sceneId) {
    for (var i = 0; i < scenes.length; i++) {
      if (scenes[i].id === sceneId) {
        enter(true, i);
        return true;
      }
    }
    enter(true, 0);
    return false;
  }

  function enter(manual, targetScene) {
    lastInteractTs = Date.now();
    lastSceneSwitchTs = Date.now();
    if (active) {
      if (typeof targetScene === "number") setScene(targetScene);
      return;
    }
    active = true;
    var el = document.getElementById("idleShowcase");
    if (el) el.classList.remove("hidden");
    resize();
    lastFrameT = 0;
    syncRotateUI();
    var cur = scenes[sceneIdx];
    if (typeof targetScene === "number") setScene(targetScene);
    else if (manual) setScene(0);
    else if (cur && cur.onEnter) cur.onEnter();
    if (!powerSaved) {
      pollFeeds();
      clearInterval(pollTimer);
      pollTimer = setInterval(pollFeeds, 12000);
      clearInterval(rotateTimer);
      rotateTimer = setInterval(checkAutoRotate, 15000);
    }
  }

  function setPowerSave(paused) {
    var next = !!paused;
    if (next === powerSaved) return;
    powerSaved = next;
    if (powerSaved) {
      clearInterval(pollTimer);
      clearInterval(rotateTimer);
      pollTimer = null;
      rotateTimer = null;
    } else if (active) {
      lastFrameT = 0;
      lastSceneSwitchTs = Date.now();
      pollFeeds();
      clearInterval(pollTimer);
      pollTimer = setInterval(pollFeeds, 12000);
      clearInterval(rotateTimer);
      rotateTimer = setInterval(checkAutoRotate, 15000);
    }
  }

  function exit() {
    if (!active) return;
    active = false;
    var cur = scenes[sceneIdx];
    if (cur && cur.onExit) cur.onExit();
    clearInterval(rotateTimer);
    clearInterval(pollTimer);
    var el = document.getElementById("idleShowcase");
    if (el) el.classList.add("hidden");
    if (onExitCb) onExitCb();
  }

  function initHost(exitCallback) {
    onExitCb = exitCallback;
    canvas = document.getElementById("idleCanvas");
    ctx = canvas ? canvas.getContext("2d") : null;
    stageEl = document.getElementById("idleStage");

    for (var i = 0; i < scenes.length; i++) {
      if (scenes[i].init) scenes[i].init(hostApi);
    }
    initialized = true;
    rebuildTabs();

    var pinBtn = document.getElementById("btnIdlePin");
    if (pinBtn) pinBtn.addEventListener("click", function (e) { e.stopPropagation(); cycleRotateMode(); });
    syncRotateUI();
    var exitBtn = document.getElementById("btnIdleExit");
    if (exitBtn) exitBtn.addEventListener("click", function (e) { e.stopPropagation(); exit(); });

    // Any touch/click anywhere inside Idle Showcase (including game buttons!) resets interaction grace timer
    var showEl = document.getElementById("idleShowcase");
    if (showEl) {
      var markInteract = function () { lastInteractTs = Date.now(); };
      showEl.addEventListener("touchstart", markInteract, { passive: true, capture: true });
      showEl.addEventListener("mousedown", markInteract, { capture: true });
    }

    if (stageEl) {
      var sx = 0, moved = false;
      stageEl.addEventListener("touchstart", function (e) {
        if (!e.touches.length) return;
        sx = e.touches[0].clientX; moved = false;
      }, { passive: true });
      stageEl.addEventListener("touchmove", function (e) {
        if (!e.touches.length) return;
        if (Math.abs(e.touches[0].clientX - sx) > 30) moved = true;
      }, { passive: true });
      stageEl.addEventListener("touchend", function (e) {
        if (!e.changedTouches.length) return;
        var dx = e.changedTouches[0].clientX - sx;
        if (moved && Math.abs(dx) > 58) {
          setScene(sceneIdx + (dx < 0 ? 1 : -1));
        } else if (!moved && e.target === canvas) {
          var cur = scenes[sceneIdx];
          if (cur && cur.onTap) {
            var r = canvas.getBoundingClientRect();
            cur.onTap(e.changedTouches[0].clientX - r.left, e.changedTouches[0].clientY - r.top);
          }
        }
      }, { passive: true });
      stageEl.addEventListener("click", function (e) {
        if (moved || e.target !== canvas) return;
        var cur = scenes[sceneIdx];
        if (cur && cur.onTap) {
          var r = canvas.getBoundingClientRect();
          cur.onTap(e.clientX - r.left, e.clientY - r.top);
        }
      });
    }
    window.addEventListener("resize", function () { if (active) resize(); });
  }

  window.LiveIdle = {
    registerScene: registerScene,
    init: initHost,
    isActive: function () { return active; },
    setPowerSave: setPowerSave,
    enter: enter,
    enterById: enterById,
    getRotateMode: function () { return rotateMode; },
    setRotateMode: setRotateMode,
    exit: exit,
    updateClock: function (timeStr, dateStr) {
      var c = document.getElementById("liveClock");
      if (c) c.textContent = timeStr + " · " + dateStr;
    },
    updateData: function (d) {
      if (d.theme) sys.theme = d.theme;
      if (d.outputName) sys.outputName = d.outputName;
      if (d.activeGame) sys.activeGame = d.activeGame;
      if (d.peaks) sys.peaks = d.peaks;
      if (d.telemetry) {
        sys.telemetry = d.telemetry;
        var now = Date.now();
        if (now - lastHistPush >= 1500) {
          lastHistPush = now;
          histGpuT.push(d.telemetry.gpu_temp || 0); if (histGpuT.length > 64) histGpuT.shift();
          histCpu.push(d.telemetry.cpu || 0); if (histCpu.length > 64) histCpu.shift();
          histRam.push(d.telemetry.ram || 0); if (histRam.length > 64) histRam.shift();
        }
      }
    },
    tick: function (t, energy) {
      if (!active || !ctx || !scenes.length) return;
      var dt = lastFrameT ? Math.min(0.1, (t - lastFrameT) * 0.001) : 0.033;
      lastFrameT = t;
      var cur = scenes[sceneIdx];
      if (cur && cur.tick) cur.tick(ctx, cw, ch, t, dt, energy);
    }
  };
})();
