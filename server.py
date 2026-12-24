#!/usr/bin/env python3
"""Hyperion Shield Deck — FastAPI + WebSocket + Isolated WASAPI Subprocess + Window Cast Server.

Zero comtypes/COM in the FastAPI process (all WASAPI audio runs inside single-threaded
audio_worker.py with automatic respawn), so server.py runs indefinitely with zero GC crashes.
"""
from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
import ctypes
from ctypes import wintypes
from datetime import datetime, timezone
import io
import json
import os
import re
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
import winsound
from pathlib import Path
from typing import Any

import life_rpg
import yt_player

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
import numpy as np
from PIL import Image
import psutil
import sounddevice as sd
import wave

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
SOUNDS_DIR = BASE_DIR / "sounds"
AUDIO_WORKER = BASE_DIR / "audio_worker.py"
DECK_CFG_LOCAL = BASE_DIR / "deck_buttons.json"
DECK_CFG_EXAMPLE = BASE_DIR / "deck_buttons.example.json"

VK_MAP = {
    "ctrl": 0x11, "control": 0x11, "alt": 0x12, "shift": 0x10, "win": 0x5B,
    "esc": 0x1B, "tab": 0x09, "enter": 0x0D, "space": 0x20,
    "f1": 0x70, "f2": 0x71, "f3": 0x72, "f4": 0x73, "f5": 0x74, "f6": 0x75,
    "f7": 0x76, "f8": 0x77, "f9": 0x78, "f10": 0x79, "f11": 0x7A, "f12": 0x7B,
}


def load_deck_config() -> dict[str, Any]:
    path = DECK_CFG_LOCAL if DECK_CFG_LOCAL.exists() else DECK_CFG_EXAMPLE
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {"buttons": []}


def save_deck_config(cfg: dict[str, Any]) -> None:
    DECK_CFG_LOCAL.write_text(json.dumps(cfg, indent=2), encoding="utf-8")


def _list_sd_outputs() -> list[dict[str, Any]]:
    out = []
    try:
        for i, d in enumerate(sd.query_devices()):
            if d.get("max_output_channels", 0) > 0 and d.get("hostapi") == 0:
                name = str(d.get("name", ""))
                if name and "microsoft sound mapper" not in name.lower():
                    out.append({"index": i, "name": name})
    except Exception:
        pass
    return out


def _find_sd_index(name: str) -> int | None:
    if not name:
        return None
    low = name.lower()
    for d in _list_sd_outputs():
        if d["name"].lower() == low or low in d["name"].lower():
            return d["index"]
    return None


class DiscordMicBridge:
    """Zero-GUI low-latency Focusrite Mic + Soundboard SFX mixer -> VB-Cable ('CABLE Input').

    - Keeps Focusrite Headphones & Focusrite Mic untouched as Windows defaults (zero game latency,
      Antigravity always hears your real Focusrite mic!).
    - When VB-Cable ('CABLE Input') is present, continuously streams Focusrite mic -> CABLE Input
      and mixes triggered Soundboard SFX clips directly into CABLE Input so Discord friends hear
      both your voice and memes!
    - Toggling `muted` silences ONLY your voice going to Discord while keeping Antigravity live.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._muted = False
        self._active = False
        self._cable_name = ""
        self._sfx_queue: list[tuple[np.ndarray, int]] = []  # [(stereo_float32_44k, cursor), ...]
        self._recording = False
        self._rec_chunks: list[np.ndarray] = []
        self._prev_muted_before_rec = False
        self._voice_status = "idle"  # "idle" | "recording" | "transcribing" | "sending"
        self._thread: threading.Thread | None = None

    @property
    def muted(self) -> bool:
        return self._muted

    @property
    def active(self) -> bool:
        return self._active

    @property
    def voice_status(self) -> str:
        return self._voice_status

    def start_voice_capture(self) -> None:
        with self._lock:
            self._prev_muted_before_rec = self._muted
            self._muted = True  # Auto-mute Discord buddies while speaking to Antigravity!
            self._rec_chunks = []
            self._recording = True
            self._voice_status = "recording"

    def stop_voice_capture(self) -> np.ndarray:
        with self._lock:
            self._recording = False
            self._muted = self._prev_muted_before_rec  # Restore Discord mic immediately!
            chunks = self._rec_chunks
            self._rec_chunks = []
            self._voice_status = "transcribing"
        if not chunks:
            return np.zeros(0, dtype=np.float32)
        return np.concatenate(chunks)

    def toggle_mute(self) -> bool:
        self._muted = not self._muted
        return self._muted

    def queue_sfx(self, stereo_44k: np.ndarray) -> bool:
        if not self._active:
            return False
        with self._lock:
            self._sfx_queue.append((stereo_44k, 0))
        return True

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="DiscordMicBridge", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _find_devices(self) -> tuple[int | None, int | None, str]:
        in_idx = None
        out_idx = None
        out_name = ""
        try:
            devs = sd.query_devices()
            for i, d in enumerate(devs):
                if d.get("hostapi") != 0:
                    continue
                name = str(d.get("name", ""))
                low = name.lower()
                if d.get("max_input_channels", 0) > 0 and ("focusrite" in low or "analogue 1" in low):
                    in_idx = i
                if d.get("max_output_channels", 0) > 0 and ("cable input" in low or "voicemeeter input" in low):
                    out_idx = i
                    out_name = name
        except Exception:
            pass
        return in_idx, out_idx, out_name

    def _run(self) -> None:
        sr = 44100
        block = 1024  # ~23ms rock-solid zero-dropout buffer on Windows MME/DirectSound
        while not self._stop.is_set():
            in_idx, out_idx, out_name = self._find_devices()
            if in_idx is None or out_idx is None:
                self._active = False
                self._cable_name = ""
                self._stop.wait(4.0)
                continue

            self._cable_name = out_name
            try:
                in_ch = min(2, int(sd.query_devices(in_idx)["max_input_channels"]))

                def callback(indata, outdata, frames, _time_info, _status):
                    # Focusrite Scarlett Solo 4th Gen puts Instrument on ch0 and XLR Mic on ch1!
                    # Summing ch0 + ch1 guarantees full-strength XLR voice regardless of which input is used.
                    if in_ch >= 2:
                        mono = np.clip(indata[:, 0] + indata[:, 1], -1.0, 1.0)
                    elif in_ch == 1:
                        mono = indata[:, 0]
                    else:
                        mono = np.zeros(frames, dtype=np.float32)
                    if self._recording:
                        with self._lock:
                            if self._recording and len(self._rec_chunks) < 2600:  # ~30s max cap
                                self._rec_chunks.append(mono.copy())

                    # 1. Copy Focusrite mic to CABLE Input unless Discord-muted
                    if self._muted:
                        outdata.fill(0.0)
                    else:
                        outdata[:, 0] = mono
                        outdata[:, 1] = mono

                    # 2. Mix any active Soundboard SFX clips right on top!
                    with self._lock:
                        if self._sfx_queue:
                            keep = []
                            for clip, pos in self._sfx_queue:
                                rem = len(clip) - pos
                                take = min(frames, rem)
                                if take > 0:
                                    outdata[:take] += clip[pos : pos + take]
                                if pos + take < len(clip):
                                    keep.append((clip, pos + take))
                            self._sfx_queue = keep
                            np.clip(outdata, -1.0, 1.0, out=outdata)

                with sd.Stream(
                    samplerate=sr,
                    blocksize=block,
                    latency="high",
                    dtype="float32",
                    channels=(in_ch, 2),
                    device=(in_idx, out_idx),
                    callback=callback,
                ):
                    self._active = True
                    while not self._stop.is_set():
                        self._stop.wait(1.0)
            except Exception:
                self._active = False
                self._stop.wait(3.0)


mic_bridge = DiscordMicBridge()


def _play_wav_dual(wav_path: Path, cfg: dict[str, Any]) -> None:
    """Play WAV simultaneously to primary headphones AND Discord virtual mic bridge (if VB-Cable active)."""
    routing = cfg.get("sfx_routing", {})
    primary = routing.get("primary", "")
    secondary = routing.get("secondary", "")
    gain = max(0.05, min(1.5, float(routing.get("volume", 0.85))))

    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        raw = wf.readframes(wf.getnframes())
    if sw != 2:
        winsound.PlaySound(str(wav_path), winsound.SND_FILENAME | winsound.SND_ASYNC)
        return
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        arr = arr.reshape(-1, ch)[:, :2]
    else:
        arr = np.column_stack([arr, arr])
    arr = np.clip(arr * gain, -1.0, 1.0)

    # 1. Inject directly into active DiscordMicBridge (so it mixes cleanly with live Focusrite voice!)
    injected_into_bridge = False
    if mic_bridge.active and sr == 44100:
        injected_into_bridge = mic_bridge.queue_sfx(arr)

    # 2. Always play to primary headphones (Focusrite) + optional manual secondary device
    targets: list[int | None] = [_find_sd_index(primary)]
    if not injected_into_bridge and secondary:
        sec_idx = _find_sd_index(secondary)
        if sec_idx is not None and sec_idx != targets[0]:
            targets.append(sec_idx)

    def _stream_out(dev_idx: int | None):
        try:
            with sd.OutputStream(samplerate=sr, channels=2, dtype="float32", device=dev_idx) as st:
                st.write(arr)
        except Exception:
            pass

    for dev_idx in targets:
        threading.Thread(target=_stream_out, args=(dev_idx,), daemon=True).start()


def send_hotkey_combo(keys: list[str]) -> None:
    vks: list[int] = []
    for k in keys:
        lk = str(k).lower().strip()
        if lk in VK_MAP:
            vks.append(VK_MAP[lk])
        elif len(lk) == 1:
            vks.append(ord(lk.upper()))
    if not vks:
        return
    KEYEVENTF_KEYUP = 0x0002
    for vk in vks:
        scan = user32.MapVirtualKeyW(vk, 0)
        user32.keybd_event(vk, scan, 0, 0)
    time.sleep(0.05)
    for vk in reversed(vks):
        scan = user32.MapVirtualKeyW(vk, 0)
        user32.keybd_event(vk, scan, KEYEVENTF_KEYUP, 0)


_whisper_model = None
_whisper_lock = threading.Lock()


def _transcribe_and_send_agy(audio_44k: np.ndarray) -> None:
    """Transcribe recorded Focusrite speech on CPU (0% GPU!) and continue active Antigravity chat headless."""
    global _whisper_model
    try:
        if len(audio_44k) < 4410:  # <0.1s
            return
        # Resample 44.1kHz -> 16kHz cleanly with numpy
        n_out = int(len(audio_44k) * 16000 / 44100)
        x_old = np.linspace(0.0, 1.0, len(audio_44k), dtype=np.float32)
        x_new = np.linspace(0.0, 1.0, n_out, dtype=np.float32)
        audio_16k = np.interp(x_new, x_old, audio_44k).astype(np.float32)

        with _whisper_lock:
            if _whisper_model is None:
                from faster_whisper import WhisperModel
                local_dir = Path(os.environ.get("USERPROFILE", "")) / "models" / "whisper-small-en"
                model_src = str(local_dir) if local_dir.exists() else "small.en"
                _whisper_model = WhisperModel(model_src, device="cpu", compute_type="int8", cpu_threads=4)
            segs, _ = _whisper_model.transcribe(audio_16k, beam_size=1, vad_filter=True)
            text = " ".join(s.text.strip() for s in segs).strip()

        if not text:
            return
        mic_bridge._voice_status = "sending"
        # Raise Antigravity on left monitor WITHOUT stealing game focus, then send headless via `agy -c -p`
        focus_window_by_proc("Antigravity.exe", no_activate=True)
        agy_exe = Path(os.environ.get("LOCALAPPDATA", "")) / "agy" / "bin" / "agy.exe"
        if agy_exe.exists():
            subprocess.Popen(
                [str(agy_exe), "-c", "-p", text],
                cwd=str(BASE_DIR.parent),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
    except Exception:
        pass
    finally:
        mic_bridge._voice_status = "idle"


def _restore_hwnd(hwnd: int | None) -> None:
    if not hwnd or not user32.IsWindow(hwnd):
        return
    fg = user32.GetForegroundWindow()
    if fg == hwnd:
        return
    fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
    cur_tid = ctypes.windll.kernel32.GetCurrentThreadId()
    if fg_tid and fg_tid != cur_tid:
        user32.AttachThreadInput(cur_tid, fg_tid, True)
    try:
        user32.SetForegroundWindow(hwnd)
    finally:
        if fg_tid and fg_tid != cur_tid:
            user32.AttachThreadInput(cur_tid, fg_tid, False)


def _toggle_agy_ctrl_m(auto_send: bool = False) -> str:
    """60ms focus-hop to fire Antigravity's native Ctrl+M voice transcriber + auto-mute Discord."""
    prev_fg = user32.GetForegroundWindow()
    starting = mic_bridge.voice_status != "recording"

    if starting:
        with mic_bridge._lock:
            mic_bridge._prev_muted_before_rec = mic_bridge._muted
            mic_bridge._muted = True
            mic_bridge._voice_status = "recording"
    else:
        with mic_bridge._lock:
            mic_bridge._muted = mic_bridge._prev_muted_before_rec
            mic_bridge._voice_status = "idle"

    focused = focus_window_by_proc("Antigravity.exe", no_activate=False)
    if focused:
        time.sleep(0.055)
        send_hotkey_combo(["ctrl", "m"])
        time.sleep(0.065)
        _restore_hwnd(prev_fg)
        if not starting and auto_send:
            # 2nd quick hop after Antigravity finishes pasting transcription into input box
            def _delayed_send():
                time.sleep(1.35)
                cur_fg = user32.GetForegroundWindow()
                if focus_window_by_proc("Antigravity.exe", no_activate=False):
                    time.sleep(0.055)
                    send_hotkey_combo(["enter"])
                    time.sleep(0.055)
                    _restore_hwnd(cur_fg)
            threading.Thread(target=_delayed_send, daemon=True).start()
        return "AGY Listening (Discord muted!)" if starting else "AGY Stopped — Auto-sending!"

    # Rollback status if Antigravity window wasn't open
    with mic_bridge._lock:
        mic_bridge._muted = mic_bridge._prev_muted_before_rec
        mic_bridge._voice_status = "idle"
    return "Antigravity window not found"


def focus_window_by_proc(proc_match: str, no_activate: bool = True) -> bool:
    """Bring an already-running desktop app to the top of its monitor WITHOUT stealing game focus.

    Uses HWND_TOPMOST -> HWND_NOTOPMOST with SWP_NOACTIVATE so a fullscreen game on Monitor 1
    is NEVER alt-tabbed while flipping Antigravity <-> Discord on Monitor 2!
    """
    target_low = proc_match.lower()
    found_hwnd = None
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def cb(hwnd, _lparam):
        nonlocal found_hwnd
        if not user32.IsWindowVisible(hwnd) or user32.GetWindowTextLengthW(hwnd) <= 0:
            return True
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        try:
            pname = psutil.Process(pid.value).name().lower()
            if pname == target_low or pname.startswith(target_low.replace(".exe", "")):
                found_hwnd = hwnd
                return False
        except Exception:
            pass
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if not found_hwnd:
        return False

    SW_SHOWNOACTIVATE = 4
    SW_RESTORE = 9
    HWND_TOPMOST = ctypes.c_void_p(-1)
    HWND_NOTOPMOST = ctypes.c_void_p(-2)
    SWP_NOMOVE = 0x0002
    SWP_NOSIZE = 0x0001
    SWP_NOACTIVATE = 0x0010
    SWP_SHOWWINDOW = 0x0040
    flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW

    if no_activate:
        if user32.IsIconic(found_hwnd):
            user32.ShowWindow(found_hwnd, SW_SHOWNOACTIVATE)
        # Pulse TOPMOST -> NOTOPMOST with SWP_NOACTIVATE: brings window to front on Monitor 2
        # while keeping GetForegroundWindow() locked on the user's fullscreen game on Monitor 1!
        user32.SetWindowPos(found_hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags)
        user32.SetWindowPos(found_hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags)
        return True

    if user32.IsIconic(found_hwnd):
        user32.ShowWindow(found_hwnd, SW_RESTORE)
    fg = user32.GetForegroundWindow()
    fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
    cur_tid = ctypes.windll.kernel32.GetCurrentThreadId()
    if fg_tid and fg_tid != cur_tid:
        user32.AttachThreadInput(cur_tid, fg_tid, True)
    try:
        user32.SetForegroundWindow(found_hwnd)
        user32.BringWindowToTop(found_hwnd)
    finally:
        if fg_tid and fg_tid != cur_tid:
            user32.AttachThreadInput(cur_tid, fg_tid, False)
    return True


def run_deck_step(step: dict[str, Any], bridge: "AudioBridge") -> str:
    stype = step.get("type", "")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if stype == "audio_cmd":
        act = step.get("action", "")
        payload = {k: v for k, v in step.items() if k not in ("type", "action", "id_target")}
        if "id_target" in step:
            payload["id"] = step["id_target"]
        bridge.enqueue(act, payload)
        return f"Audio: {act}"
    if stype == "hotkey":
        send_hotkey_combo(step.get("keys", []))
        return "Sent " + "+".join(step.get("keys", [])).upper()
    if stype == "uri":
        uri = step.get("uri", "")
        if uri:
            os.startfile(uri)
            return "Triggered"
        return "Missing URI"
    if stype == "launch":
        proc = step.get("process", "")
        if proc and focus_window_by_proc(proc):
            return f"Focused {proc.replace('.exe', '')}"
        target = step.get("path", "")
        if target and Path(target).exists():
            os.startfile(target)
            return f"Opened {Path(target).stem}"
        return "App not found"
    if stype == "script":
        target = step.get("path", "")
        if not target or not Path(target).exists():
            return "Script not found"
        ext = Path(target).suffix.lower()
        if ext == ".ps1":
            subprocess.Popen(
                ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", target],
                creationflags=flags, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        elif ext == ".py":
            subprocess.Popen(
                [sys.executable, target],
                creationflags=flags, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        else:
            os.startfile(target)
        return f"Ran {Path(target).name}"
    if stype == "url":
        url = step.get("url", "")
        if not url:
            return "Missing URL"
        if step.get("requires_sheldon") and not bridge.snapshot().get("telemetry", {}).get("sheldon_online"):
            wake_script = step.get("wake_script") or load_deck_config().get("sheldon_wake_script", "")
            if wake_script and Path(wake_script).exists():
                subprocess.Popen(
                    [sys.executable, wake_script],
                    creationflags=flags, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
            def _open_when_awake(target_url: str, host: str, port: int) -> None:
                deadline = time.monotonic() + 18.0
                while time.monotonic() < deadline:
                    try:
                        with socket.create_connection((host, port), timeout=0.6):
                            webbrowser.open(target_url)
                            return
                    except Exception:
                        time.sleep(0.8)
                webbrowser.open(target_url)
            cfg = load_deck_config()
            sh_host = cfg.get("sheldon_host", "")
            if sh_host:
                threading.Thread(
                    target=_open_when_awake,
                    args=(url, sh_host, int(cfg.get("sheldon_port", 8123) or 8123)),
                    daemon=True,
                ).start()
            return "Waking Sheldon... opening shortly"
        webbrowser.open(url)
        return "Opened in browser"
    if stype == "agy_ctrl_m":
        return _toggle_agy_ctrl_m(auto_send=bool(step.get("auto_send", False)))
    if stype == "voice_agy":
        if not mic_bridge.active:
            return "VB-Cable bridge offline"
        if mic_bridge.voice_status == "recording":
            audio = mic_bridge.stop_voice_capture()
            threading.Thread(target=_transcribe_and_send_agy, args=(audio,), daemon=True).start()
            return "Transcribing & sending to Antigravity..."
        if mic_bridge.voice_status == "idle":
            mic_bridge.start_voice_capture()
            return "Listening... (Discord muted! Tap again to send)"
        return f"Busy ({mic_bridge.voice_status})"
    if stype == "discord_mic_toggle":
        if mic_bridge.active:
            is_muted = mic_bridge.toggle_mute()
            return "Discord Mic MUTED (Antigravity live!)" if is_muted else "Discord Mic LIVE"
        # Fallback to hotkey if VB-Cable isn't installed yet
        keys = step.get("keys", ["ctrl", "shift", "m"])
        send_hotkey_combo(keys)
        return "Sent " + "+".join(keys).upper()
    if stype == "sound":
        fname = step.get("file", "")
        if fname == "__stop__":
            winsound.PlaySound(None, winsound.SND_PURGE)
            with mic_bridge._lock:
                mic_bridge._sfx_queue.clear()
            try:
                sd.stop()
            except Exception:
                pass
            return "Stopped SFX"
        p = Path(fname) if Path(fname).is_absolute() else (SOUNDS_DIR / fname)
        if not p.exists():
            return f"Missing {p.name}"
        _play_wav_dual(p, load_deck_config())
        return f"Playing {p.stem}" + (" -> Discord!" if mic_bridge.active else "")
    if stype == "lock_pc":
        user32.LockWorkStation()
        return "Workstation locked"
    if stype == "macro":
        msgs = [run_deck_step(sub, bridge) for sub in step.get("steps", [])]
        return " · ".join(msgs[:3]) or "Macro complete"
    if stype == "snapshot":
        return "Opening live camera"
    if stype == "idle_show":
        return "Launching showcase"
    return "Unknown action"

DISCORD_PROCS = {"discord.exe", "discordptb.exe", "discordcanary.exe", "vesktop.exe"}

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32

# Explicit 64-bit Win32 handle types so GDI/User32 never truncate pointers on 64-bit Python
user32.SetWindowPos.argtypes = [wintypes.HWND, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
user32.SetWindowPos.restype = wintypes.BOOL
user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
user32.ShowWindow.restype = wintypes.BOOL
user32.GetWindowDC.argtypes = [wintypes.HWND]
user32.GetWindowDC.restype = wintypes.HDC
user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
user32.ReleaseDC.restype = ctypes.c_int
user32.PrintWindow.argtypes = [wintypes.HWND, wintypes.HDC, wintypes.UINT]
user32.PrintWindow.restype = wintypes.BOOL
user32.IsWindow.argtypes = [wintypes.HWND]
user32.IsWindow.restype = wintypes.BOOL
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.IsIconic.argtypes = [wintypes.HWND]
user32.IsIconic.restype = wintypes.BOOL
user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.c_void_p]
user32.GetWindowRect.restype = wintypes.BOOL

gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
gdi32.CreateCompatibleDC.restype = wintypes.HDC
gdi32.CreateCompatibleBitmap.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
gdi32.CreateCompatibleBitmap.restype = wintypes.HBITMAP
gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
gdi32.SelectObject.restype = wintypes.HGDIOBJ
gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
gdi32.DeleteObject.restype = wintypes.BOOL
gdi32.DeleteDC.argtypes = [wintypes.HDC]
gdi32.DeleteDC.restype = wintypes.BOOL
gdi32.GetDIBits.argtypes = [
    wintypes.HDC, wintypes.HBITMAP, wintypes.UINT, wintypes.UINT,
    ctypes.c_void_p, ctypes.c_void_p, wintypes.UINT,
]
gdi32.GetDIBits.restype = ctypes.c_int

_gdi_lock = threading.Lock()


class _GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", ctypes.c_uint32),
        ("Data2", ctypes.c_uint16),
        ("Data3", ctypes.c_uint16),
        ("Data4", ctypes.c_ubyte * 8),
    ]


class _POWERBROADCAST_SETTING(ctypes.Structure):
    _fields_ = [
        ("PowerSetting", _GUID),
        ("DataLength", wintypes.DWORD),
        ("Data", ctypes.c_ubyte * 4),
    ]


class _LASTINPUTINFO(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.UINT),
        ("dwTime", wintypes.DWORD),
    ]


_WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)


class _WNDCLASSW(ctypes.Structure):
    _fields_ = [
        ("style", wintypes.UINT),
        ("lpfnWndProc", _WNDPROC),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", wintypes.HINSTANCE),
        ("hIcon", wintypes.HICON),
        ("hCursor", wintypes.HANDLE),
        ("hbrBackground", wintypes.HBRUSH),
        ("lpszMenuName", wintypes.LPCWSTR),
        ("lpszClassName", wintypes.LPCWSTR),
    ]


class _MSG(ctypes.Structure):
    _fields_ = [
        ("hwnd", wintypes.HWND),
        ("message", wintypes.UINT),
        ("wParam", wintypes.WPARAM),
        ("lParam", wintypes.LPARAM),
        ("time", wintypes.DWORD),
        ("pt", wintypes.POINT),
    ]


_GUID_CONSOLE_DISPLAY_STATE = _GUID(
    0x6FE69556, 0x704A, 0x47A0,
    (ctypes.c_ubyte * 8)(0x8F, 0x24, 0xC2, 0x8D, 0x93, 0x6F, 0xDA, 0x47),
)
_WM_POWERBROADCAST = 0x0218
_WM_CLOSE = 0x0010
_PBT_APMSUSPEND = 0x0004
_PBT_APMRESUMESUSPEND = 0x0007
_PBT_APMRESUMEAUTOMATIC = 0x0012
_PBT_POWERSETTINGCHANGE = 0x8013

user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.DefWindowProcW.restype = ctypes.c_ssize_t
user32.RegisterClassW.argtypes = [ctypes.POINTER(_WNDCLASSW)]
user32.RegisterClassW.restype = wintypes.ATOM
user32.CreateWindowExW.argtypes = [
    wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, ctypes.c_void_p,
]
user32.CreateWindowExW.restype = wintypes.HWND
user32.RegisterPowerSettingNotification.argtypes = [wintypes.HANDLE, ctypes.POINTER(_GUID), wintypes.DWORD]
user32.RegisterPowerSettingNotification.restype = wintypes.HANDLE
user32.UnregisterPowerSettingNotification.argtypes = [wintypes.HANDLE]
user32.UnregisterPowerSettingNotification.restype = wintypes.BOOL
user32.GetMessageW.argtypes = [ctypes.POINTER(_MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
user32.GetMessageW.restype = wintypes.BOOL
user32.TranslateMessage.argtypes = [ctypes.POINTER(_MSG)]
user32.TranslateMessage.restype = wintypes.BOOL
user32.DispatchMessageW.argtypes = [ctypes.POINTER(_MSG)]
user32.DispatchMessageW.restype = ctypes.c_ssize_t
user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.PostMessageW.restype = wintypes.BOOL
user32.DestroyWindow.argtypes = [wintypes.HWND]
user32.DestroyWindow.restype = wintypes.BOOL
user32.GetLastInputInfo.argtypes = [ctypes.POINTER(_LASTINPUTINFO)]
user32.GetLastInputInfo.restype = wintypes.BOOL
_kernel32 = ctypes.windll.kernel32
_kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
_kernel32.GetModuleHandleW.restype = wintypes.HMODULE
_kernel32.GetTickCount.argtypes = []
_kernel32.GetTickCount.restype = wintypes.DWORD


def _get_user_idle_seconds() -> int:
    try:
        lii = _LASTINPUTINFO()
        lii.cbSize = ctypes.sizeof(_LASTINPUTINFO)
        if user32.GetLastInputInfo(ctypes.byref(lii)):
            now_tick = int(_kernel32.GetTickCount())
            diff = (now_tick - int(lii.dwTime)) & 0xFFFFFFFF
            return max(0, int(diff // 1000))
    except Exception:
        pass
    return 0


def _get_foreground_proc_and_title() -> tuple[str, str]:
    """Read-only foreground window process name and title (zero focus steal)."""
    try:
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return "", ""
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        proc_name = ""
        if pid.value:
            try:
                proc_name = psutil.Process(pid.value).name()
            except Exception:
                proc_name = ""
        length = user32.GetWindowTextLengthW(hwnd)
        title = ""
        if length > 0:
            buf = ctypes.create_unicode_buffer(min(length + 1, 128))
            user32.GetWindowTextW(hwnd, buf, len(buf))
            title = buf.value.strip()[:48]
        return proc_name, title
    except Exception:
        return "", ""


class DisplayPowerMonitor:
    """Zero-CPU hidden Win32 window listening to WM_POWERBROADCAST display & suspend events."""

    def __init__(self) -> None:
        self.display_on: bool = True
        self.suspended: bool = False
        self._hwnd: int | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="DisplayPowerMonitor", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        if self._hwnd:
            try:
                user32.PostMessageW(self._hwnd, _WM_CLOSE, 0, 0)
            except Exception:
                pass

    def _run(self) -> None:
        def wndproc(hwnd, msg, wparam, lparam):
            if msg == _WM_POWERBROADCAST:
                if wparam == _PBT_APMSUSPEND:
                    self.suspended = True
                    self.display_on = False
                elif wparam in (_PBT_APMRESUMESUSPEND, _PBT_APMRESUMEAUTOMATIC):
                    self.suspended = False
                    self.display_on = True
                elif wparam == _PBT_POWERSETTINGCHANGE and lparam:
                    try:
                        ps = ctypes.cast(lparam, ctypes.POINTER(_POWERBROADCAST_SETTING)).contents
                        if ps.DataLength >= 1:
                            state = int(ps.Data[0])
                            # 0 = display off, 1 = on, 2 = dimmed (still awake)
                            self.display_on = (state != 0)
                            if state != 0:
                                self.suspended = False
                    except Exception:
                        pass
                return 1
            if msg == _WM_CLOSE:
                user32.DestroyWindow(hwnd)
                return 0
            return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

        self._cb = _WNDPROC(wndproc)  # keep reference alive for thread lifetime
        hinst = _kernel32.GetModuleHandleW(None)
        cls_name = f"ShieldDeckPowerMon_{os.getpid()}"
        wc = _WNDCLASSW()
        wc.lpfnWndProc = self._cb
        wc.hInstance = hinst
        wc.lpszClassName = cls_name
        user32.RegisterClassW(ctypes.byref(wc))
        # Hidden top-level window (not HWND_MESSAGE) so Windows delivers WM_POWERBROADCAST
        hwnd = user32.CreateWindowExW(0, cls_name, cls_name, 0, 0, 0, 0, 0, None, None, hinst, None)
        if not hwnd:
            return
        self._hwnd = hwnd
        hnotif = user32.RegisterPowerSettingNotification(hwnd, ctypes.byref(_GUID_CONSOLE_DISPLAY_STATE), 0)
        msg = _MSG()
        try:
            while user32.GetMessageW(ctypes.byref(msg), hwnd, 0, 0) > 0:
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        finally:
            if hnotif:
                try:
                    user32.UnregisterPowerSettingNotification(hnotif)
                except Exception:
                    pass
            self._hwnd = None


class AudioBridge:
    """Supervises isolated single-threaded audio_worker.py + system telemetry + ADB reverse tunnel."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._proc: subprocess.Popen | None = None
        self._proc_lock = threading.Lock()
        self._discord_last_peak_ts: float | None = None
        self._display = DisplayPowerMonitor()
        self._screen_locked: bool = False
        self._telemetry: dict[str, Any] = {"cpu": 0, "ram": 0, "gpu_temp": None, "gpu_util": None, "sheldon_online": None, "desk_awake": True}
        self._state: dict[str, Any] = {
            "ts": 0.0,
            "channels": [],
            "sessions": [],
            "output_name": "Default Output",
            "mic_name": "Default Mic",
            "telemetry": dict(self._telemetry),
        }

    def start(self) -> None:
        self._display.start()
        threading.Thread(target=self._run_worker, name="AudioWorkerSupervisor", daemon=True).start()
        threading.Thread(target=self._run_telemetry, name="TelemetryPoller", daemon=True).start()
        threading.Thread(target=self._run_adb_tunnel, name="AdbReverseKeeper", daemon=True).start()

    def stop(self) -> None:
        self._stop.set()
        self._display.stop()
        with self._proc_lock:
            if self._proc and self._proc.poll() is None:
                try:
                    self._proc.terminate()
                except Exception:
                    pass

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            st = dict(self._state)
            tele = dict(self._telemetry)
            # Push live DiscordMicBridge, Voice Prompt & Display/Sleep state on every 15Hz WS tick
            tele["discord_mic_bridge"] = mic_bridge.active
            tele["discord_mic_muted"] = mic_bridge.muted
            tele["voice_agy_status"] = mic_bridge.voice_status
            disp_on = bool(self._display.display_on) and not bool(self._display.suspended)
            tele["display_on"] = disp_on
            tele["screen_locked"] = bool(self._screen_locked)
            tele["desk_awake"] = disp_on and not bool(self._screen_locked)
            if self._discord_last_peak_ts is not None:
                tele["discord_audio_age_s"] = round(max(0.0, time.monotonic() - self._discord_last_peak_ts), 1)
            else:
                tele["discord_audio_age_s"] = None
            st["telemetry"] = tele
            return st

    def enqueue(self, action: str, payload: dict[str, Any]) -> None:
        msg = dict(payload)
        msg["action"] = action
        line = json.dumps(msg) + "\n"
        with self._proc_lock:
            if self._proc and self._proc.poll() is None and self._proc.stdin:
                try:
                    self._proc.stdin.write(line)
                    self._proc.stdin.flush()
                except Exception:
                    pass

    def _run_worker(self) -> None:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        while not self._stop.is_set():
            proc = subprocess.Popen(
                [sys.executable, str(AUDIO_WORKER)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                bufsize=1,
                creationflags=flags,
            )
            with self._proc_lock:
                self._proc = proc
            try:
                assert proc.stdout is not None
                for line in proc.stdout:
                    if self._stop.is_set():
                        break
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        data = json.loads(line)
                        for ch in data.get("channels", ()):
                            if ch.get("id") == "discord" and float(ch.get("peak") or 0.0) >= 0.015:
                                self._discord_last_peak_ts = time.monotonic()
                                break
                        with self._lock:
                            self._state = data
                    except Exception:
                        pass
            finally:
                try:
                    proc.terminate()
                except Exception:
                    pass
            if not self._stop.is_set():
                time.sleep(0.5)

    def _run_telemetry(self) -> None:
        psutil.cpu_percent(interval=None)
        prev_net = psutil.net_io_counters()
        prev_ts = time.monotonic()
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        tick_n = 0
        top_procs: list[dict[str, Any]] = []
        disk_free_gb = None
        disk_total_gb = None
        disk_pct = None
        sheldon_models: list[str] = []
        while not self._stop.is_set():
            cpu = int(round(psutil.cpu_percent(interval=None)))
            vm = psutil.virtual_memory()
            ram = int(round(vm.percent))
            ram_used_gb = round((vm.total - vm.available) / (1024 ** 3), 1)
            ram_total_gb = round(vm.total / (1024 ** 3), 1)
            uptime_h = round(max(0.0, (time.time() - psutil.boot_time()) / 3600.0), 1)
            now_ts = time.monotonic()
            cur_net = psutil.net_io_counters()
            dt = max(0.5, now_ts - prev_ts)
            net_down_mbps = round(max(0.0, (cur_net.bytes_recv - prev_net.bytes_recv) * 8.0 / dt / 1_000_000.0), 1)
            net_up_mbps = round(max(0.0, (cur_net.bytes_sent - prev_net.bytes_sent) * 8.0 / dt / 1_000_000.0), 1)
            prev_net, prev_ts = cur_net, now_ts

            if tick_n % 4 == 0:
                try:
                    du = psutil.disk_usage(os.path.splitdrive(str(BASE_DIR))[0] + "\\")
                    disk_free_gb = int(round(du.free / (1024 ** 3)))
                    disk_total_gb = int(round(du.total / (1024 ** 3)))
                    disk_pct = int(round(du.percent))
                except Exception:
                    pass
                try:
                    agg: dict[str, dict[str, float]] = {}
                    for p in psutil.process_iter(["name", "memory_info", "cpu_percent"]):
                        nm = p.info.get("name") or ""
                        if not nm or nm.lower() in ("system idle process", "system", "registry", "memory compression"):
                            continue
                        mi = p.info.get("memory_info")
                        mb = (mi.rss / (1024 * 1024)) if mi else 0.0
                        cp = float(p.info.get("cpu_percent") or 0.0)
                        slot = agg.setdefault(nm, {"mb": 0.0, "cpu": 0.0})
                        slot["mb"] += mb
                        slot["cpu"] += cp
                    ranked = sorted(agg.items(), key=lambda kv: kv[1]["mb"], reverse=True)[:5]
                    top_procs = [
                        {"name": k.rsplit(".", 1)[0][:16], "ram_mb": int(round(v["mb"])), "cpu": round(v["cpu"], 1)}
                        for k, v in ranked
                    ]
                except Exception:
                    pass

            gpu_temp = None
            gpu_util = None
            gpu_power = None
            gpu_vram_used = None
            gpu_vram_total = None
            try:
                out = subprocess.check_output(
                    ["nvidia-smi", "--query-gpu=temperature.gpu,utilization.gpu,power.draw,memory.used,memory.total", "--format=csv,noheader,nounits"],
                    timeout=1.5,
                    creationflags=flags,
                ).decode("utf-8", errors="ignore").strip()
                if out:
                    first = [x.strip() for x in out.splitlines()[0].split(",")]
                    if len(first) >= 2:
                        gpu_temp = int(float(first[0]))
                        gpu_util = int(float(first[1]))
                    if len(first) >= 5:
                        gpu_power = int(round(float(first[2])))
                        gpu_vram_used = round(float(first[3]) / 1024.0, 1)
                        gpu_vram_total = round(float(first[4]) / 1024.0, 1)
            except Exception:
                pass
            sheldon_online = None
            cfg = load_deck_config()
            sh_host = cfg.get("sheldon_host", "")
            sh_port = int(cfg.get("sheldon_port", 8123) or 8123)
            if sh_host:
                try:
                    with socket.create_connection((sh_host, sh_port), timeout=0.35):
                        sheldon_online = True
                except Exception:
                    sheldon_online = False
            # Strictly passive check: query Sheldon's llama-swap ONLY when Sheldon is already online (never wakes)
            if sheldon_online and sh_host and tick_n % 4 == 0:
                try:
                    run_data = _fetch_json_url(f"http://{sh_host}:11434/running", timeout=0.5)
                    items = run_data.get("running", []) if isinstance(run_data, dict) else []
                    sheldon_models = [str(m.get("model", ""))[:22] for m in items if isinstance(m, dict) and m.get("model")][:3]
                except Exception:
                    sheldon_models = []
            elif not sheldon_online:
                sheldon_models = []

            screen_locked = False
            try:
                for p in psutil.process_iter(["name"]):
                    if (p.info.get("name") or "").lower() == "logonui.exe":
                        screen_locked = True
                        break
            except Exception:
                pass
            self._screen_locked = screen_locked
            user_idle_s = _get_user_idle_seconds()
            active_proc, active_title = _get_foreground_proc_and_title()

            self._telemetry = {
                "cpu": cpu, "ram": ram,
                "ram_used_gb": ram_used_gb, "ram_total_gb": ram_total_gb,
                "disk_free_gb": disk_free_gb, "disk_total_gb": disk_total_gb, "disk_pct": disk_pct,
                "uptime_h": uptime_h, "top_procs": top_procs,
                "gpu_temp": gpu_temp, "gpu_util": gpu_util,
                "gpu_power": gpu_power, "gpu_vram_used": gpu_vram_used, "gpu_vram_total": gpu_vram_total,
                "net_down_mbps": net_down_mbps, "net_up_mbps": net_up_mbps,
                "sheldon_online": sheldon_online, "sheldon_models": sheldon_models,
                "discord_mic_bridge": mic_bridge.active,
                "discord_mic_muted": mic_bridge.muted,
                "display_on": bool(self._display.display_on) and not bool(self._display.suspended),
                "screen_locked": screen_locked,
                "desk_awake": bool(self._display.display_on) and not bool(self._display.suspended) and not screen_locked,
                "user_idle_s": user_idle_s,
                "active_proc": active_proc,
                "active_title": active_title,
            }
            tick_n += 1
            self._stop.wait(2.5)

    def _run_adb_tunnel(self) -> None:
        adb_exe = Path(os.environ.get("LOCALAPPDATA", "")) / "Android" / "Sdk" / "platform-tools" / "adb.exe"
        port = os.environ.get("SHIELD_DECK_PORT", "8765")
        serial = os.environ.get("SHIELD_SERIAL", "").strip()
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        while not self._stop.is_set():
            if adb_exe.exists():
                try:
                    target = serial
                    if not target:
                        out = subprocess.check_output(
                            [str(adb_exe), "devices"],
                            stderr=subprocess.DEVNULL,
                            timeout=3,
                            creationflags=flags,
                        ).decode("utf-8", errors="ignore")
                        for line in out.splitlines()[1:]:
                            parts = line.split()
                            if len(parts) >= 2 and parts[1] == "device" and ":" not in parts[0] and "._adb-" not in parts[0]:
                                target = parts[0]
                                break
                    if target:
                        subprocess.run(
                            [str(adb_exe), "-s", target, "reverse", f"tcp:{port}", f"tcp:{port}"],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=4,
                            creationflags=flags,
                        )
                except Exception:
                    pass
            self._stop.wait(10.0)


# ---------------------------------------------------------------------------
# Window Enumeration & Non-Focus-Stealing Live Capture (YouTube / Any Window)
# ---------------------------------------------------------------------------
class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long), ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG), ("biHeight", wintypes.LONG),
        ("biPlanes", wintypes.WORD), ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
        ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", wintypes.LONG),
        ("biYPelsPerMeter", wintypes.LONG), ("biClrUsed", wintypes.DWORD), ("biClrImportant", wintypes.DWORD),
    ]


class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wintypes.DWORD * 3)]


def list_capturable_windows() -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def cb(hwnd, _lparam):
        if not user32.IsWindowVisible(hwnd) or user32.IsIconic(hwnd):
            return True
        length = user32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return True
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        title = buf.value.strip()
        if not title or title in {"Program Manager", "Windows Input Experience"}:
            return True
        rect = RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        w = rect.right - rect.left
        h = rect.bottom - rect.top
        if w < 220 or h < 140:
            return True
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        proc_name = ""
        try:
            proc_name = psutil.Process(pid.value).name()
        except Exception:
            pass
        low_t = title.lower()
        priority = 0
        if "picture-in-picture" in low_t or "picture in picture" in low_t:
            priority = 5
        elif "youtube" in low_t or "twitch" in low_t or "netflix" in low_t or "plex" in low_t:
            priority = 4
        elif proc_name.lower() in {"chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "vlc.exe", "mpv.exe"}:
            priority = 2
        elif proc_name.lower() in DISCORD_PROCS:
            priority = 1
        results.append({
            "hwnd": int(hwnd), "title": title[:64], "proc": proc_name,
            "width": w, "height": h, "priority": priority,
        })
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    results.sort(key=lambda r: (-r["priority"], r["title"].lower()))
    return results[:18]


def capture_window_jpeg(hwnd: int, max_w: int = 1280, quality: int = 76, crop: str = "none") -> bytes | None:
    with _gdi_lock:
        if not user32.IsWindow(hwnd) or not user32.IsWindowVisible(hwnd):
            return None
        rect = RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        w = rect.right - rect.left
        h = rect.bottom - rect.top
        if w <= 10 or h <= 10:
            return None

        hwnd_dc = user32.GetWindowDC(hwnd)
        if not hwnd_dc:
            return None
        mfc_dc = gdi32.CreateCompatibleDC(hwnd_dc)
        bmp = gdi32.CreateCompatibleBitmap(hwnd_dc, w, h)
        old_obj = gdi32.SelectObject(mfc_dc, bmp)
        img = None
        try:
            ok = user32.PrintWindow(hwnd, mfc_dc, 2)
            if not ok:
                ok = user32.PrintWindow(hwnd, mfc_dc, 0)
            if ok:
                bmi = BITMAPINFO()
                bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
                bmi.bmiHeader.biWidth = w
                bmi.bmiHeader.biHeight = -h
                bmi.bmiHeader.biPlanes = 1
                bmi.bmiHeader.biBitCount = 32
                bmi.bmiHeader.biCompression = 0
                buf = ctypes.create_string_buffer(w * h * 4)
                lines = gdi32.GetDIBits(mfc_dc, bmp, 0, h, buf, ctypes.byref(bmi), 0)
                if lines > 0:
                    img = Image.frombuffer("RGB", (w, h), buf.raw, "raw", "BGRX", 0, 1)
        finally:
            gdi32.SelectObject(mfc_dc, old_obj)
            gdi32.DeleteObject(bmp)
            gdi32.DeleteDC(mfc_dc)
            user32.ReleaseDC(hwnd, hwnd_dc)

    if img is None:
        return None
    iw, ih = img.size
    if crop == "yt":
        # Standard YouTube watch page inside Chrome: isolate the 16:9 video player cleanly
        x0, y0, x1, y1 = int(iw * 0.036), int(ih * 0.144), int(iw * 0.722), int(ih * 0.592)
        if x1 > x0 + 80 and y1 > y0 + 60:
            img = img.crop((x0, y0, x1, y1))
    elif crop == "theater":
        # YouTube Theater mode: strip Chrome tabs + bookmarks + header + comments below
        x0, y0, x1, y1 = int(iw * 0.01), int(ih * 0.142), int(iw * 0.99), int(ih * 0.76)
        if x1 > x0 + 80 and y1 > y0 + 60:
            img = img.crop((x0, y0, x1, y1))
    elif crop == "chromeless":
        # Strip top browser tab/address bar (~11%) cleanly
        y0 = int(ih * 0.105)
        if ih - y0 > 80:
            img = img.crop((0, y0, iw, ih))

    cw, ch = img.size
    if cw > max_w:
        scale = max_w / float(cw)
        img = img.resize((max_w, max(1, int(ch * scale))), Image.BILINEAR)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=quality)
    return out.getvalue()


def _extract_yt_id(text: str) -> str | None:
    import re
    if not text:
        return None
    patterns = [
        r"(?:youtube\.com/watch\?[^\s]*v=|youtu\.be/|youtube\.com/shorts/|youtube\.com/embed/)([A-Za-z0-9_-]{11})",
    ]
    for pat in patterns:
        m = re.search(pat, text)
        if m:
            return m.group(1)
    return None


def read_windows_clipboard_text() -> str:
    try:
        out = subprocess.check_output(
            ["powershell", "-NoProfile", "-Command", "Get-Clipboard -Raw"],
            timeout=1.5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ).decode("utf-8", errors="ignore").strip()
        return out
    except Exception:
        return ""


# ---------------------------------------------------------------------------
# FastAPI App
# ---------------------------------------------------------------------------
engine = AudioBridge()


def _yt_media_gain() -> float:
    snap = engine.snapshot()
    chs = {c.get("id"): c for c in snap.get("channels", ())}
    master = chs.get("master", {})
    media = chs.get("media", {})
    if master.get("muted") or media.get("muted"):
        return 0.0
    pos = max(0.0, min(1.0, float(media.get("volume", 0.85))))
    return pos ** 1.8


yt_engine = yt_player.YouTubePiPEngine(_yt_media_gain)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    engine.start()
    mic_bridge.start()
    try:
        yield
    finally:
        yt_engine.stop()
        mic_bridge.stop()
        engine.stop()


_ALLOWED_ORIGIN_RE = re.compile(
    r"^(?:chrome-extension://[a-z0-9]+|moz-extension://[a-z0-9-]+|"
    r"https?://(?:127\.0\.0\.1|localhost|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|100\.\d{1,3}\.\d{1,3}\.\d{1,3}|[\w-]+\.local)(?::\d+)?)$",
    re.IGNORECASE,
)

app = FastAPI(title="Hyperion Shield Deck", lifespan=lifespan)


@app.middleware("http")
async def _origin_guard(request: Request, call_next):
    # Reject cross-site browser requests (including preflight-free POSTs) while keeping local UI and extensions working.
    origin = request.headers.get("origin")
    if origin and not _ALLOWED_ORIGIN_RE.match(origin):
        return JSONResponse({"detail": "Origin not allowed"}, status_code=403)
    return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=_ALLOWED_ORIGIN_RE.pattern,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
async def index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/state")
async def api_state():
    return JSONResponse(engine.snapshot())


# ---------------------------------------------------------------------------
# Live World Feed Cache (ISS Orbit, Boston Weather, Overhead Flights, METAR, MBTA)
# ---------------------------------------------------------------------------
STARFORGE_FILE = BASE_DIR / "starforge_save.json"
_live_lock = threading.Lock()
_live_cache: dict[str, Any] = {
    "iss": None, "iss_ts": 0.0, "iss_trail": [],
    "tiangong": None, "tiangong_ts": 0.0, "tiangong_gp": None, "tiangong_gp_ts": 0.0, "tiangong_trail": [],
    "launches": [], "launches_ts": 0.0,
    "weather": None, "weather_ts": 0.0,
    "flights": None, "flights_ts": 0.0,
    "metar": None, "metar_ts": 0.0,
    "mbta": None, "mbta_ts": 0.0,
}
_route_cache: dict[str, tuple[float, dict[str, str]]] = {}

_AIRLINE_ICAO: dict[str, str] = {
    "DAL": "Delta", "JBU": "JetBlue", "AAL": "American", "UAL": "United", "SWA": "Southwest",
    "KAP": "Cape Air", "RPA": "Republic", "EDV": "Endeavor (DL)", "ENY": "Envoy (AA)",
    "JIA": "PSA (AA)", "SKW": "SkyWest", "ASH": "Mesa", "PDT": "Piedmont (AA)",
    "NKS": "Spirit", "FFT": "Frontier", "ASA": "Alaska", "HAL": "Hawaiian", "SCX": "Sun Country",
    "MXY": "Breeze", "VXP": "Avelo", "GJS": "GoJet", "AWI": "Air Wisconsin",
    "ACA": "Air Canada", "JZA": "Air Canada Jazz", "POE": "Porter", "WJA": "WestJet", "TSC": "Air Transat",
    "BAW": "British Airways", "VIR": "Virgin Atlantic", "AFR": "Air France", "DLH": "Lufthansa",
    "KLM": "KLM", "EIN": "Aer Lingus", "ICE": "Icelandair", "TAP": "TAP Portugal", "SWR": "Swiss",
    "IBE": "Iberia", "SAS": "SAS", "ITY": "ITA Airways", "AZA": "ITA Airways", "THY": "Turkish",
    "UAE": "Emirates", "QTR": "Qatar", "ETD": "Etihad", "ELY": "El Al", "CPA": "Cathay Pacific",
    "JAL": "Japan Airlines", "ANA": "ANA", "KAL": "Korean Air", "HVN": "Vietnam Air", "AAR": "Asiana",
    "AVA": "Avianca", "CMP": "Copa", "LAN": "LATAM", "AMX": "Aeromexico",
    "FDX": "FedEx", "UPS": "UPS", "GTI": "Atlas Air", "ABX": "ABX Air", "ATN": "Air Transport",
    "AMF": "Ameriflight", "WIG": "Wiggins Air", "MTN": "Mountain Air",
    "EJA": "NetJets", "LXJ": "Flexjet", "XOJ": "XOJet", "TMC": "Travel Mgmt", "VJA": "VistaJet",
    "GAJ": "Wheels Up", "TWY": "Solairus", "RCH": "USAF AMC", "PAT": "US Army", "CNV": "US Navy",
}

_AIRCRAFT_MODEL: dict[str, str] = {
    "A20N": "A320neo", "A21N": "A321neo", "A319": "Airbus A319", "A320": "Airbus A320", "A321": "Airbus A321",
    "A332": "A330-200", "A333": "A330-300", "A339": "A330neo", "A343": "A340-300", "A359": "A350-900",
    "A35K": "A350-1000", "A388": "Airbus A380", "BCS1": "A220-100", "BCS3": "A220-300",
    "B712": "Boeing 717", "B737": "737-700", "B738": "737-800", "B739": "737-900",
    "B38M": "737 MAX 8", "B39M": "737 MAX 9", "B744": "Boeing 747", "B748": "747-8",
    "B752": "757-200", "B753": "757-300", "B762": "767-200", "B763": "767-300", "B764": "767-400",
    "B772": "777-200", "B77L": "777-200LR", "B77W": "777-300ER", "B788": "787-8", "B789": "787-9", "B78X": "787-10",
    "E170": "Embraer E170", "E75L": "Embraer E175", "E75S": "Embraer E175", "E190": "Embraer E190",
    "E145": "ERJ-145", "CRJ2": "CRJ-200", "CRJ7": "CRJ-700", "CRJ9": "CRJ-900", "DH8D": "Dash 8 Q400",
    "C402": "Cessna 402", "C208": "Caravan", "C172": "Cessna 172", "C182": "Cessna 182",
    "P28A": "Piper PA-28", "SR22": "Cirrus SR22", "PC12": "Pilatus PC-12", "BE99": "Beech 99",
    "B350": "King Air 350", "C25A": "Citation CJ2", "C25B": "Citation CJ3", "C56X": "Citation Excel",
    "C68A": "Citation Lat", "CL35": "Challenger 350", "CL60": "Challenger 600", "GLF5": "Gulfstream G550",
    "GLF6": "Gulfstream G650", "GLEX": "Global Express", "F900": "Falcon 900", "E55P": "Phenom 300",
    "EC45": "H145 Heli", "EC35": "H135 Heli", "B06": "Bell 206", "B407": "Bell 407",
    "B429": "Bell 429", "S76": "Sikorsky S-76", "A139": "AW139 Heli", "R44": "Robinson R44",
    "C17": "C-17 Globemstr", "C130": "C-130 Hercules", "C30J": "C-130J", "KC35": "KC-135 Tanker", "H60": "Black Hawk",
}

_COMMERCIAL_CS_RE = re.compile(r"^[A-Z]{3}\d[A-Z0-9]{0,4}$")


def _short_airline(name: str) -> str:
    if not name:
        return ""
    overrides = {
        "British Airways": "British Airways",
        "Virgin Atlantic Airways": "Virgin Atlantic",
        "Qatar Airways": "Qatar Airways",
        "Etihad Airways": "Etihad Airways",
        "Turkish Airlines": "Turkish Air",
        "JetBlue Airways": "JetBlue",
        "Delta Air Lines": "Delta",
        "American Airlines": "American",
        "United Airlines": "United",
        "Southwest Airlines": "Southwest",
        "Alaska Airlines": "Alaska",
        "Spirit Airlines": "Spirit",
        "Frontier Airlines": "Frontier",
        "Hawaiian Airlines": "Hawaiian",
        "Republic Airways": "Republic",
    }
    if name in overrides:
        return overrides[name]
    for suffix in (" Air Lines", " International", " Aviation", " Commuter"):
        if name.endswith(suffix) and len(name) > len(suffix) + 2:
            name = name[:-len(suffix)]
    return name.strip()[:16]


def _lookup_flight_route(callsign: str, allow_net: bool) -> dict[str, str]:
    now = time.time()
    cached = _route_cache.get(callsign)
    if cached and (now - cached[0]) < 7200.0:
        return cached[1]
    if not allow_net or not _COMMERCIAL_CS_RE.match(callsign):
        return {}
    info: dict[str, str] = {}
    try:
        d = _fetch_json_url(f"https://api.adsbdb.com/v0/callsign/{callsign}", timeout=1.8)
        fr = (d.get("response") or {}).get("flightroute") if isinstance(d, dict) else None
        if isinstance(fr, dict):
            al = (fr.get("airline") or {}).get("name") or ""
            orig = fr.get("origin") or {}
            dest = fr.get("destination") or {}
            o_iata = str(orig.get("iata_code") or orig.get("icao_code") or "").strip()
            d_iata = str(dest.get("iata_code") or dest.get("icao_code") or "").strip()
            if al:
                info["airline"] = _short_airline(str(al))
            if o_iata and d_iata:
                info["route"] = f"{o_iata}→{d_iata}"
                info["origin_city"] = str(orig.get("municipality") or o_iata)[:16]
                info["dest_city"] = str(dest.get("municipality") or d_iata)[:16]
    except Exception:
        pass
    if len(_route_cache) > 320:
        _route_cache.clear()
    _route_cache[callsign] = (now, info)
    return info


def _parse_mbta_departures(items: list[dict[str, Any]], line_label: str, dir_map: dict[int, str], live: bool) -> list[dict[str, Any]]:
    now_dt = datetime.now(timezone.utc)
    out: list[dict[str, Any]] = []
    for row in items:
        attrs = row.get("attributes") or {}
        dep = attrs.get("departure_time") or attrs.get("arrival_time")
        if not dep:
            continue
        try:
            dt_obj = datetime.fromisoformat(str(dep))
            mins = int(round((dt_obj.astimezone(timezone.utc) - now_dt).total_seconds() / 60.0))
        except Exception:
            continue
        if mins < -1 or mins > 180:
            continue
        did = int(attrs.get("direction_id") if attrs.get("direction_id") is not None else 0)
        out.append({
            "line": line_label,
            "dir": dir_map.get(did, "INBOUND" if did == 1 else "OUTBOUND"),
            "mins": max(0, mins),
            "time_str": dt_obj.strftime("%H:%M"),
            "live": live,
            "status": str(attrs.get("status") or ""),
        })
    return out

_WMO_TEXT = {
    0: "CLEAR SKY", 1: "MOSTLY CLEAR", 2: "PARTLY CLOUDY", 3: "OVERCAST",
    45: "FOG", 48: "RIME FOG", 51: "LIGHT DRIZZLE", 53: "DRIZZLE", 55: "HEAVY DRIZZLE",
    61: "LIGHT RAIN", 63: "RAIN", 65: "HEAVY RAIN", 66: "FREEZING RAIN", 67: "FREEZING RAIN",
    71: "LIGHT SNOW", 73: "SNOW", 75: "HEAVY SNOW", 77: "SNOW GRAINS",
    80: "RAIN SHOWERS", 81: "SHOWERS", 82: "HEAVY SHOWERS", 85: "SNOW SHOWERS", 86: "HEAVY SNOW",
    95: "THUNDERSTORM", 96: "T-STORM HAIL", 99: "SEVERE STORM",
}


def _fetch_json_url(url: str, timeout: float = 4.0) -> Any:
    req = urllib.request.Request(url, headers={"User-Agent": "HyperionShieldDeck/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _haversine_nm(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    import math
    r = 3440.065
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return r * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def _propagate_gp_position(gp: dict[str, Any], home_lat: float, home_lon: float) -> dict[str, Any] | None:
    """Propagate near-circular LEO station (e.g. Tiangong CSS) from CelesTrak GP JSON in pure Python."""
    import math
    try:
        epoch_str = str(gp.get("EPOCH") or "")
        if not epoch_str:
            return None
        epoch_dt = datetime.fromisoformat(epoch_str.replace("Z", "+00:00"))
        if epoch_dt.tzinfo is None:
            epoch_dt = epoch_dt.replace(tzinfo=timezone.utc)
        now_dt = datetime.now(timezone.utc)
        dt_days = (now_dt - epoch_dt).total_seconds() / 86400.0

        inc_deg = float(gp["INCLINATION"])
        raan_deg = float(gp["RA_OF_ASC_NODE"])
        argp_deg = float(gp["ARG_OF_PERICENTER"])
        ma_deg = float(gp["MEAN_ANOMALY"])
        mm = float(gp["MEAN_MOTION"])  # rev/day
        ecc = float(gp.get("ECCENTRICITY") or 0.0)

        # Semi-major axis (km) & altitude
        mu = 398600.4418
        n_rad_s = mm * 2.0 * math.pi / 86400.0
        a_km = (mu / (n_rad_s ** 2)) ** (1.0 / 3.0)
        alt_km = max(150.0, a_km - 6371.0)
        vel_kmh = math.sqrt(mu / a_km) * 3600.0

        # J2 nodal precession (deg/day) for LEO accuracy
        re = 6378.137
        j2 = 1.08262668e-3
        inc_rad = math.radians(inc_deg)
        raan_dot = -1.5 * n_rad_s * j2 * ((re / a_km) ** 2) * math.cos(inc_rad) * (180.0 / math.pi) * 86400.0
        argp_dot = 0.75 * n_rad_s * j2 * ((re / a_km) ** 2) * (5.0 * (math.cos(inc_rad) ** 2) - 1.0) * (180.0 / math.pi) * 86400.0

        M = math.radians((ma_deg + mm * 360.0 * dt_days) % 360.0)
        E = M + ecc * math.sin(M)
        nu = E + ecc * math.sin(E)
        u = nu + math.radians((argp_deg + argp_dot * dt_days) % 360.0)
        raan = math.radians((raan_deg + raan_dot * dt_days) % 360.0)

        # ECI unit vector
        x_eci = math.cos(raan) * math.cos(u) - math.sin(raan) * math.sin(u) * math.cos(inc_rad)
        y_eci = math.sin(raan) * math.cos(u) + math.cos(raan) * math.sin(u) * math.cos(inc_rad)
        z_eci = math.sin(u) * math.sin(inc_rad)

        # GMST (radians)
        j2000 = datetime(2000, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
        d_j2000 = (now_dt - j2000).total_seconds() / 86400.0
        gmst_deg = (280.46061837 + 360.98564736629 * d_j2000) % 360.0
        gmst = math.radians(gmst_deg)

        lat = math.degrees(math.asin(max(-1.0, min(1.0, z_eci))))
        lon = (math.degrees(math.atan2(y_eci, x_eci) - gmst) + 540.0) % 360.0 - 180.0
        return {
            "name": "TIANGONG (CSS)",
            "lat": round(lat, 3),
            "lon": round(lon, 3),
            "alt_km": round(alt_km, 1),
            "vel_kmh": int(round(vel_kmh)),
            "inc": round(inc_deg, 1),
            "dist_nm": int(round(_haversine_nm(home_lat, home_lon, lat, lon))),
        }
    except Exception:
        return None


def _classify_launch_target(name: str, mission_name: str, mission_desc: str, orbit_abbrev: str) -> tuple[str, str]:
    blob = f"{name} {mission_name} {mission_desc}".lower()
    orb = orbit_abbrev.upper()
    if orb == "ISS" or any(k in blob for k in ("international space station", " iss", "iss ", "crs-", "crew-", "soyuz ms", "progress ms", "cygnus", "starliner", "axiom", "htv-x", "dream chaser")):
        if any(k in blob for k in ("return", "splashdown", "undock", "deorbit")):
            return "ISS", "FROM ISS"
        return "ISS", "TO ISS"
    if any(k in blob for k in ("tiangong", "shenzhou", "tianzhou", "css ", "chinese space station")):
        if any(k in blob for k in ("return", "landing", "undock")):
            return "TIANGONG", "FROM CSS"
        return "TIANGONG", "TO CSS"
    return "", orb or "LEO"


def _refresh_live_desk() -> dict[str, Any]:
    cfg = load_deck_config()
    lat = float(cfg.get("desk_lat", 42.3601))
    lon = float(cfg.get("desk_lon", -71.0589))
    city = str(cfg.get("desk_city", "BOSTON")).upper()
    now = time.time()

    with _live_lock:
        need_iss = (now - _live_cache["iss_ts"]) > 10.0
        need_tg_gp = (_live_cache["tiangong_gp"] is None and (now - _live_cache["tiangong_gp_ts"]) > 120.0) or ((now - _live_cache["tiangong_gp_ts"]) > 21600.0)
        need_tg_pos = (now - _live_cache["tiangong_ts"]) > 8.0
        need_launches = (now - _live_cache["launches_ts"]) > 900.0
        need_weather = (now - _live_cache["weather_ts"]) > 600.0
        need_flights = (now - _live_cache["flights_ts"]) > 15.0
        need_metar = (now - _live_cache["metar_ts"]) > 600.0
        need_mbta = (now - _live_cache["mbta_ts"]) > 45.0

    if need_iss:
        try:
            d = _fetch_json_url("https://api.wheretheiss.at/v1/satellites/25544", timeout=3.5)
            ilat, ilon = float(d["latitude"]), float(d["longitude"])
            iss_obj = {
                "lat": round(ilat, 3), "lon": round(ilon, 3),
                "alt_km": round(float(d.get("altitude", 420)), 1),
                "vel_kmh": int(round(float(d.get("velocity", 27600)))),
                "vis": str(d.get("visibility", "daylight")).upper(),
                "dist_nm": int(round(_haversine_nm(lat, lon, ilat, ilon))),
            }
            with _live_lock:
                trail = _live_cache["iss_trail"]
                if not trail or abs(trail[-1][0] - ilat) + abs(trail[-1][1] - ilon) > 0.2:
                    trail.append([round(ilat, 2), round(ilon, 2)])
                    if len(trail) > 50:
                        del trail[:-50]
                _live_cache["iss"] = iss_obj
                _live_cache["iss_ts"] = now
        except Exception:
            with _live_lock:
                _live_cache["iss_ts"] = now - 5.0

    if need_tg_gp:
        try:
            gp_list = _fetch_json_url("https://celestrak.org/NORAD/elements/gp.php?CATNR=48274&FORMAT=JSON", timeout=4.0)
            if isinstance(gp_list, list) and gp_list:
                with _live_lock:
                    _live_cache["tiangong_gp"] = gp_list[0]
                    _live_cache["tiangong_gp_ts"] = now
        except Exception:
            with _live_lock:
                _live_cache["tiangong_gp_ts"] = now - 60.0

    if need_tg_pos:
        with _live_lock:
            gp_cur = _live_cache["tiangong_gp"]
        if gp_cur:
            tg_obj = _propagate_gp_position(gp_cur, lat, lon)
            if tg_obj:
                with _live_lock:
                    ttrail = _live_cache["tiangong_trail"]
                    if not ttrail or abs(ttrail[-1][0] - tg_obj["lat"]) + abs(ttrail[-1][1] - tg_obj["lon"]) > 0.2:
                        ttrail.append([round(tg_obj["lat"], 2), round(tg_obj["lon"], 2)])
                        if len(ttrail) > 50:
                            del ttrail[:-50]
                    _live_cache["tiangong"] = tg_obj
                    _live_cache["tiangong_ts"] = now

    if need_launches:
        try:
            ldata = _fetch_json_url("https://ll.thespacedevs.com/2.2.0/launch/upcoming/?limit=12&mode=detailed", timeout=5.0)
            results = ldata.get("results", []) if isinstance(ldata, dict) else []
            parsed_l: list[dict[str, Any]] = []
            now_utc = datetime.now(timezone.utc)
            for item in results:
                if not isinstance(item, dict):
                    continue
                pad = item.get("pad") or {}
                plat_raw = pad.get("latitude")
                plon_raw = pad.get("longitude")
                if plat_raw is None or plon_raw is None:
                    continue
                try:
                    plat_f, plon_f = float(plat_raw), float(plon_raw)
                except Exception:
                    continue
                net_str = str(item.get("net") or "")
                t_minus_s = None
                try:
                    net_dt = datetime.fromisoformat(net_str.replace("Z", "+00:00"))
                    t_minus_s = int(round((net_dt - now_utc).total_seconds()))
                except Exception:
                    pass
                status_obj = item.get("status") or {}
                st_abbrev = str(status_obj.get("abbrev") or "TBD").upper()
                mission = item.get("mission") or {}
                m_name = str(mission.get("name") or "")
                m_desc = str(mission.get("description") or "")[:240]
                orbit_abbrev = str((mission.get("orbit") or {}).get("abbrev") or "")
                rocket_name = str(((item.get("rocket") or {}).get("configuration") or {}).get("name") or "")
                full_name = str(item.get("name") or m_name or rocket_name)
                target_st, direction = _classify_launch_target(full_name, m_name, m_desc, orbit_abbrev)
                loc_name = str((pad.get("location") or {}).get("name") or pad.get("name") or "")
                parsed_l.append({
                    "id": str(item.get("id") or "")[:36],
                    "name": full_name[:42],
                    "rocket": rocket_name[:24],
                    "mission": (m_name or full_name)[:32],
                    "status": st_abbrev,
                    "in_flight": st_abbrev in ("IN FLIGHT", "IN_FLIGHT"),
                    "net": net_str,
                    "t_minus_s": t_minus_s,
                    "pad": str(pad.get("name") or "")[:26],
                    "location": loc_name[:30],
                    "lat": round(plat_f, 3),
                    "lon": round(plon_f, 3),
                    "orbit": orbit_abbrev or "LEO",
                    "target_station": target_st,
                    "direction": direction,
                })
            # Put active/in-flight and ISS/Tiangong missions first, then soonest launches
            parsed_l.sort(key=lambda x: (0 if x["in_flight"] else (1 if x["target_station"] else 2), x["t_minus_s"] if x["t_minus_s"] is not None else 99999999))
            with _live_lock:
                _live_cache["launches"] = parsed_l[:10]
                _live_cache["launches_ts"] = now
        except Exception:
            with _live_lock:
                _live_cache["launches_ts"] = now - 720.0

    if need_weather:
        try:
            wurl = (
                f"https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}"
                "&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m,is_day"
                "&daily=temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max"
                "&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto&forecast_days=2"
            )
            w = _fetch_json_url(wurl, timeout=4.0)
            cur = w.get("current", {})
            daily = w.get("daily", {})
            code = int(cur.get("weather_code", 0))
            weather_obj = {
                "city": city,
                "temp_f": int(round(float(cur.get("temperature_2m", 0)))),
                "feels_f": int(round(float(cur.get("apparent_temperature", 0)))),
                "wind_mph": int(round(float(cur.get("wind_speed_10m", 0)))),
                "humidity": int(round(float(cur.get("relative_humidity_2m", 0)))),
                "is_day": bool(cur.get("is_day", 1)),
                "code": code,
                "cond": _WMO_TEXT.get(code, "CLOUDY"),
                "high_f": int(round(float(daily.get("temperature_2m_max", [0])[0]))),
                "low_f": int(round(float(daily.get("temperature_2m_min", [0])[0]))),
                "precip_pct": int(round(float(daily.get("precipitation_probability_max", [0])[0] or 0))),
                "sunrise": str(daily.get("sunrise", [""])[0])[-5:],
                "sunset": str(daily.get("sunset", [""])[0])[-5:],
            }
            with _live_lock:
                _live_cache["weather"] = weather_obj
                _live_cache["weather_ts"] = now
        except Exception:
            with _live_lock:
                _live_cache["weather_ts"] = now - 540.0

    if need_flights:
        try:
            fl = _fetch_json_url(f"https://api.adsb.lol/v2/point/{lat:.4f}/{lon:.4f}/100", timeout=4.0)
            ac_list = fl.get("ac", [])
            parsed = []
            ground_cnt = 0
            for a in ac_list:
                alat, alon = a.get("lat"), a.get("lon")
                if alat is None or alon is None:
                    continue
                alt = a.get("alt_baro")
                is_air = isinstance(alt, (int, float)) and alt > 200
                if not is_air:
                    ground_cnt += 1
                    continue
                dist = _haversine_nm(lat, lon, float(alat), float(alon))
                callsign = str(a.get("flight") or a.get("r") or a.get("hex") or "UNKN").strip().upper()
                raw_type = str(a.get("t") or "---").strip().upper()[:6]
                cat = str(a.get("category") or "").upper()
                db_flags = int(a.get("dbFlags") or 0)
                is_mil = bool(db_flags & 1)
                is_heli = cat == "A7" or raw_type in ("EC45", "EC35", "B06", "B407", "B429", "S76", "A139", "R44", "H60")
                is_heavy = cat in ("A4", "A5")
                prefix = callsign[:3]
                airline = _AIRLINE_ICAO.get(prefix, "")
                if not airline:
                    if is_mil:
                        airline = "Military"
                    elif is_heli:
                        airline = "Helicopter"
                    elif callsign.startswith("N") and len(callsign) >= 4 and callsign[1].isdigit():
                        airline = "Private / GA"
                    else:
                        airline = prefix if len(prefix) == 3 and prefix.isalpha() else "Aircraft"
                model = _AIRCRAFT_MODEL.get(raw_type, raw_type)
                parsed.append({
                    "callsign": callsign[:10],
                    "hex": str(a.get("hex") or "").upper()[:8],
                    "reg": str(a.get("r") or "").strip().upper()[:10],
                    "type": raw_type,
                    "model": model,
                    "airline": airline,
                    "route": "",
                    "origin_city": "",
                    "dest_city": "",
                    "alt": int(alt),
                    "baro_rate": int(round(float(a.get("baro_rate") or 0))),
                    "ground": False,
                    "gs": int(round(float(a.get("gs") or 0))),
                    "track": int(round(float(a.get("track") or 0))),
                    "category": cat,
                    "military": is_mil,
                    "heli": is_heli,
                    "heavy": is_heavy,
                    "dist_nm": round(dist, 1),
                    "lat": round(float(alat), 4),
                    "lon": round(float(alon), 4),
                })
            parsed.sort(key=lambda x: x["dist_nm"])
            near_air = sum(1 for x in parsed if x["dist_nm"] <= 38.0)
            range_nm = 40 if near_air >= 3 else 100
            in_scope = [x for x in parsed if x["dist_nm"] <= range_nm][:16]

            # Enrich top visible commercial flights with cached origin->destination routes (max 5 net lookups/cycle)
            net_budget = 5
            for item in in_scope[:10]:
                cs = item["callsign"]
                is_cached = cs in _route_cache and (now - _route_cache[cs][0]) < 7200.0
                allow = is_cached or (net_budget > 0 and bool(_COMMERCIAL_CS_RE.match(cs)))
                if not allow:
                    continue
                if not is_cached:
                    net_budget -= 1
                rt = _lookup_flight_route(cs, allow_net=not is_cached)
                if rt.get("airline"):
                    item["airline"] = rt["airline"]
                if rt.get("route"):
                    item["route"] = rt["route"]
                    item["origin_city"] = rt.get("origin_city", "")
                    item["dest_city"] = rt.get("dest_city", "")

            with _live_lock:
                _live_cache["flights"] = {
                    "count": len(parsed) + ground_cnt,
                    "airborne": len(parsed),
                    "ground": ground_cnt,
                    "range_nm": range_nm,
                    "home": [lat, lon],
                    "aircraft": in_scope,
                }
                _live_cache["flights_ts"] = now
        except Exception:
            with _live_lock:
                _live_cache["flights_ts"] = now - 8.0

    if need_metar:
        try:
            station = str(cfg.get("metar_station", "KBOS")).upper()
            m_arr = _fetch_json_url(f"https://aviationweather.gov/api/data/metar?ids={station}&format=json", timeout=3.5)
            if isinstance(m_arr, list) and m_arr:
                m = m_arr[0]
                wdir = m.get("wdir")
                wspd = m.get("wspd") or 0
                wgst = m.get("wgst")
                wind_str = f"{wdir}° {wspd}" + (f"G{wgst}" if wgst else "") + "kt" if wdir is not None else f"{wspd}kt"
                clouds = m.get("clouds") or []
                ceil_str = "CLR"
                if clouds and isinstance(clouds, list):
                    c0 = clouds[0]
                    cov = c0.get("cover", "CLR")
                    base = c0.get("base")
                    ceil_str = f"{cov} {int(base):,}ft" if base else str(cov)
                altim_hpa = m.get("altim")
                altim_inhg = round(float(altim_hpa) * 0.02953, 2) if altim_hpa else None
                with _live_lock:
                    _live_cache["metar"] = {
                        "station": station,
                        "flt_cat": str(m.get("fltCat") or "VFR").upper(),
                        "wind": wind_str,
                        "visib": f"{m.get('visib', '10+')} SM",
                        "ceiling": ceil_str,
                        "altim": f"{altim_inhg:.2f}\"" if altim_inhg else "--",
                        "temp_c": m.get("temp"),
                        "dewp_c": m.get("dewp"),
                        "raw": str(m.get("rawOb") or "")[:92],
                    }
                    _live_cache["metar_ts"] = now
        except Exception:
            with _live_lock:
                _live_cache["metar_ts"] = now - 540.0

    if need_mbta:
        try:
            ol_stop = str(cfg.get("mbta_orange_stop", "place-dwnxg"))
            cr_stop = str(cfg.get("mbta_cr_stop", "place-north"))
            ol_data = _fetch_json_url(
                f"https://api-v3.mbta.com/predictions?filter[stop]={ol_stop}&filter[route]=Orange&filter[direction_id]=0&sort=departure_time&page[limit]=5",
                timeout=3.5,
            )
            orange_deps = _parse_mbta_departures(ol_data.get("data", []), "ORANGE", {0: "FOREST HILLS", 1: "OAK GROVE"}, live=True)[:4]

            cr_pred = _fetch_json_url(
                f"https://api-v3.mbta.com/predictions?filter[stop]={cr_stop}&filter[route]=CR-Haverhill&sort=departure_time&page[limit]=6",
                timeout=3.5,
            )
            cr_deps = _parse_mbta_departures(cr_pred.get("data", []), "HAVERHILL", {1: "TO BOSTON", 0: "OUTBOUND"}, live=True)
            if len(cr_deps) < 3:
                hm = datetime.now().strftime("%H:%M")
                cr_sched = _fetch_json_url(
                    f"https://api-v3.mbta.com/schedules?filter[stop]={cr_stop}&filter[route]=CR-Haverhill&filter[min_time]={hm}&sort=departure_time&page[limit]=6",
                    timeout=3.5,
                )
                seen_keys = {(d["dir"], d["time_str"]) for d in cr_deps}
                for sd_item in _parse_mbta_departures(cr_sched.get("data", []), "HAVERHILL", {1: "TO BOSTON", 0: "OUTBOUND"}, live=False):
                    if (sd_item["dir"], sd_item["time_str"]) not in seen_keys:
                        cr_deps.append(sd_item)
                        seen_keys.add((sd_item["dir"], sd_item["time_str"]))
            cr_deps.sort(key=lambda x: x["mins"])
            with _live_lock:
                _live_cache["mbta"] = {
                    "orange_station": str(cfg.get("mbta_orange_label", "DOWNTOWN CROSSING")).upper(),
                    "orange": orange_deps,
                    "cr_station": str(cfg.get("mbta_cr_label", "NORTH STATION")).upper(),
                    "commuter": cr_deps[:4],
                }
                _live_cache["mbta_ts"] = now
        except Exception:
            with _live_lock:
                _live_cache["mbta_ts"] = now - 30.0

    with _live_lock:
        return {
            "home": {"lat": lat, "lon": lon, "city": city},
            "iss": _live_cache["iss"],
            "iss_trail": list(_live_cache["iss_trail"]),
            "tiangong": _live_cache["tiangong"],
            "tiangong_trail": list(_live_cache["tiangong_trail"]),
            "launches": list(_live_cache["launches"]),
            "weather": _live_cache["weather"],
            "flights": _live_cache["flights"],
            "metar": _live_cache["metar"],
            "mbta": _live_cache["mbta"],
            "ts": int(now),
        }


@app.get("/api/live_desk")
async def api_live_desk():
    return JSONResponse(await asyncio.to_thread(_refresh_live_desk))


_ai_tele_lock = threading.Lock()
_ai_tele_cache: dict[str, Any] = {"ts": 0.0, "data": None}
_AI_AGENT_PROCS = {
    "ollama.exe": "Ollama",
    "ollama_llama_server.exe": "Ollama Runner",
    "llama-server.exe": "llama.cpp",
    "lm studio.exe": "LM Studio",
    "antigravity.exe": "Antigravity",
    "cursor.exe": "Cursor",
    "claude.exe": "Claude",
    "code.exe": "VS Code",
    "devenv.exe": "Visual Studio",
}


def _collect_ai_telemetry() -> dict[str, Any]:
    now = time.monotonic()
    with _ai_tele_lock:
        if _ai_tele_cache["data"] is not None and (now - _ai_tele_cache["ts"]) < 2.0:
            return _ai_tele_cache["data"]

    cfg = load_deck_config()
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    gpus: list[dict[str, Any]] = []
    gpu_procs: list[dict[str, Any]] = []

    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,temperature.gpu,utilization.gpu,utilization.memory,power.draw,power.limit,memory.used,memory.total,fan.speed,clocks.gr",
                "--format=csv,noheader,nounits",
            ],
            timeout=1.5,
            creationflags=flags,
        ).decode("utf-8", errors="ignore").strip()
        for line in out.splitlines():
            parts = [x.strip() for x in line.split(",")]
            if len(parts) < 8:
                continue
            def _f(idx: int) -> float | None:
                try:
                    v = parts[idx]
                    return None if not v or "N/A" in v or "Supported" in v else float(v)
                except Exception:
                    return None
            v_used = _f(6)
            v_tot = _f(7)
            gpus.append({
                "name": parts[0][:28],
                "temp_c": int(round(_f(1))) if _f(1) is not None else None,
                "util_pct": int(round(_f(2))) if _f(2) is not None else None,
                "mem_util_pct": int(round(_f(3))) if _f(3) is not None else None,
                "power_w": int(round(_f(4))) if _f(4) is not None else None,
                "power_limit_w": int(round(_f(5))) if _f(5) is not None else None,
                "vram_used_gb": round(v_used / 1024.0, 2) if v_used is not None else None,
                "vram_total_gb": round(v_tot / 1024.0, 2) if v_tot is not None else None,
                "fan_pct": int(round(_f(8))) if len(parts) > 8 and _f(8) is not None else None,
                "clock_mhz": int(round(_f(9))) if len(parts) > 9 and _f(9) is not None else None,
            })
    except Exception:
        pass

    try:
        pout = subprocess.check_output(
            ["nvidia-smi", "--query-compute-apps=pid,process_name,used_memory", "--format=csv,noheader,nounits"],
            timeout=1.5,
            creationflags=flags,
        ).decode("utf-8", errors="ignore").strip()
        for line in pout.splitlines():
            parts = [x.strip() for x in line.split(",")]
            if len(parts) >= 3:
                try:
                    mb = int(float(parts[2]))
                except Exception:
                    mb = 0
                gpu_procs.append({
                    "pid": parts[0],
                    "name": Path(parts[1]).stem[:20],
                    "vram_mb": mb,
                })
        gpu_procs.sort(key=lambda x: x["vram_mb"], reverse=True)
        gpu_procs = gpu_procs[:6]
    except Exception:
        pass

    ollama_url = str(cfg.get("ollama_url") or "http://127.0.0.1:11434").rstrip("/")
    ollama_online = False
    ollama_running: list[dict[str, Any]] = []
    ollama_installed = 0
    try:
        ps_data = _fetch_json_url(f"{ollama_url}/api/ps", timeout=0.35)
        ollama_online = True
        for m in (ps_data.get("models") or []):
            if not isinstance(m, dict):
                continue
            det = m.get("details") or {}
            vram_b = float(m.get("size_vram") or m.get("size") or 0)
            ollama_running.append({
                "name": str(m.get("name") or m.get("model") or "")[:28],
                "vram_gb": round(vram_b / (1024 ** 3), 2) if vram_b > 0 else 0.0,
                "params": str(det.get("parameter_size") or ""),
                "quant": str(det.get("quantization_level") or ""),
                "context": int(m.get("context_length") or 0),
                "source": "OLLAMA",
            })
    except Exception:
        pass
    if ollama_online:
        try:
            tags_data = _fetch_json_url(f"{ollama_url}/api/tags", timeout=0.35)
            ollama_installed = len(tags_data.get("models") or [])
        except Exception:
            pass

    llama_url = str(cfg.get("llama_cpp_url") or "http://127.0.0.1:8080").rstrip("/")
    llama_online = False
    llama_models: list[dict[str, Any]] = []
    try:
        mdata = _fetch_json_url(f"{llama_url}/v1/models", timeout=0.25)
        llama_online = True
        for m in (mdata.get("data") or [])[:4]:
            if isinstance(m, dict) and m.get("id"):
                llama_models.append({
                    "name": Path(str(m["id"])).name[:28],
                    "vram_gb": 0.0,
                    "params": "",
                    "quant": "GGUF",
                    "context": 0,
                    "source": "LLAMA.CPP",
                })
    except Exception:
        pass

    ai_procs_agg: dict[str, int] = {}
    try:
        for p in psutil.process_iter(["name", "memory_info"]):
            nm = (p.info.get("name") or "").lower()
            if nm in _AI_AGENT_PROCS:
                lbl = _AI_AGENT_PROCS[nm]
                mi = p.info.get("memory_info")
                mb = int(round(mi.rss / (1024 * 1024))) if mi else 0
                ai_procs_agg[lbl] = ai_procs_agg.get(lbl, 0) + mb
    except Exception:
        pass
    ai_procs = [
        {"name": k, "ram_mb": v}
        for k, v in sorted(ai_procs_agg.items(), key=lambda kv: kv[1], reverse=True)[:6]
    ]

    snap_tele = engine.snapshot().get("telemetry", {})
    sheldon_models = [
        {"name": str(m)[:28], "vram_gb": 0.0, "params": "", "quant": "REMOTE", "context": 0, "source": "SHELDON"}
        for m in (snap_tele.get("sheldon_models") or [])
    ]

    data = {
        "gpus": gpus,
        "gpu_procs": gpu_procs,
        "ollama": {
            "online": ollama_online,
            "running": ollama_running,
            "installed_count": ollama_installed,
        },
        "llama_cpp": {
            "online": llama_online,
            "models": llama_models,
        },
        "sheldon": {
            "online": snap_tele.get("sheldon_online"),
            "models": sheldon_models,
        },
        "ai_procs": ai_procs,
        "ts": int(time.time()),
    }
    with _ai_tele_lock:
        _ai_tele_cache["ts"] = now
        _ai_tele_cache["data"] = data
    return data


@app.get("/api/ai_telemetry")
async def api_ai_telemetry():
    return JSONResponse(await asyncio.to_thread(_collect_ai_telemetry))


@app.get("/api/life_rpg")
async def api_life_rpg():
    snap = engine.snapshot()
    with _live_lock:
        weather = _live_cache.get("weather")
    return JSONResponse(await asyncio.to_thread(life_rpg.get_life_snapshot, snap, weather))


@app.post("/api/life_rpg/event")
async def api_life_rpg_event(body: dict[str, Any]):
    ev = str(body.get("event", ""))
    if not ev:
        raise HTTPException(status_code=400, detail="Missing event")
    prof = await asyncio.to_thread(life_rpg.record_cross_event, ev, body.get("value", 1))
    return JSONResponse({"ok": True, "profile": prof})


@app.get("/api/game/{game_id}")
async def api_game_get(game_id: str):
    return JSONResponse(await asyncio.to_thread(life_rpg.load_game_save, game_id))


@app.post("/api/game/{game_id}")
async def api_game_save(game_id: str, body: dict[str, Any]):
    try:
        await asyncio.to_thread(life_rpg.write_game_save, game_id, body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"ok": True}


@app.get("/api/starforge")
async def api_starforge_get():
    return JSONResponse(await asyncio.to_thread(life_rpg.load_game_save, "starforge"))


@app.post("/api/starforge")
async def api_starforge_save(body: dict[str, Any]):
    try:
        await asyncio.to_thread(life_rpg.write_game_save, "starforge", body)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"ok": True}


@app.post("/api/command")
async def api_command(body: dict[str, Any]):
    action = str(body.get("action", ""))
    if not action:
        raise HTTPException(status_code=400, detail="Missing action")
    engine.enqueue(action, body)
    return {"ok": True}


@app.get("/sounds")
async def sounds_manager_page():
    return FileResponse(STATIC_DIR / "sounds.html")


@app.get("/buttons")
async def buttons_editor_page():
    return FileResponse(STATIC_DIR / "buttons.html")


@app.get("/api/sounds/devices")
async def api_sounds_devices():
    cfg = load_deck_config()
    routing = cfg.get("sfx_routing", {})
    return {
        "devices": _list_sd_outputs(),
        "primary": routing.get("primary", ""),
        "secondary": routing.get("secondary", ""),
        "volume": routing.get("volume", 0.85),
    }


@app.post("/api/sounds/routing")
async def api_sounds_routing(body: dict[str, Any]):
    cfg = load_deck_config()
    cur = cfg.get("sfx_routing", {})
    if body.get("keep_devices"):
        primary = str(cur.get("primary", ""))
        secondary = str(cur.get("secondary", ""))
    else:
        primary = str(body.get("primary", ""))
        secondary = str(body.get("secondary", ""))
    cfg["sfx_routing"] = {
        "primary": primary,
        "secondary": secondary,
        "volume": max(0.05, min(1.5, float(body.get("volume", cur.get("volume", 0.85))))),
    }
    save_deck_config(cfg)
    return {"ok": True}


@app.post("/api/sounds/upload")
async def api_sounds_upload(
    file: UploadFile = File(...),
    slot_id: str = Form(...),
    label: str = Form("CUSTOM SFX"),
    sub: str = Form("CUSTOM"),
):
    SOUNDS_DIR.mkdir(parents=True, exist_ok=True)
    raw = await file.read()
    if not raw or len(raw) > 20 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="File empty or >20MB")

    import re, shutil
    safe_stem = re.sub(r"[^a-zA-Z0-9_-]+", "_", Path(file.filename or "clip").stem).strip("_")[:28] or "clip"
    tmp_path = SOUNDS_DIR / f"_tmp_{int(time.time())}{Path(file.filename or '.mp3').suffix or '.mp3'}"
    wav_name = f"custom_{safe_stem}.wav"
    out_wav = SOUNDS_DIR / wav_name
    tmp_path.write_bytes(raw)

    try:
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg:
            proc = await asyncio.to_thread(
                subprocess.run,
                [ffmpeg, "-y", "-i", str(tmp_path), "-ac", "2", "-ar", "44100", "-sample_fmt", "s16", str(out_wav)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if proc.returncode != 0 or not out_wav.exists():
                raise HTTPException(status_code=400, detail="ffmpeg conversion failed")
        elif tmp_path.suffix.lower() == ".wav":
            tmp_path.replace(out_wav)
        else:
            raise HTTPException(status_code=400, detail="ffmpeg not found for non-WAV upload")
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)

    cfg = load_deck_config()
    updated = False
    for b in cfg.get("buttons", []):
        if b.get("id") == slot_id:
            b["label"] = label.strip().upper()[:14] or "CUSTOM"
            b["sub"] = sub.strip().upper()[:16] or "MEME SFX"
            b["file"] = wav_name
            updated = True
            break
    if not updated:
        raise HTTPException(status_code=404, detail="SFX slot not found")
    save_deck_config(cfg)
    await api_reload_clients()
    return {"ok": True, "file": wav_name}


@app.get("/api/deck/buttons")
async def api_deck_buttons():
    cfg = load_deck_config()
    return {
        "buttons": cfg.get("buttons", []),
        "game_themes": cfg.get("game_themes", {}),
        "bank_rules": cfg.get("bank_rules", []),
        "bank_names": cfg.get("bank_names", []),
    }


@app.get("/api/deck/config")
async def api_deck_config_get():
    cfg = load_deck_config()
    return {
        "buttons": cfg.get("buttons", []),
        "game_themes": cfg.get("game_themes", {}),
        "bank_rules": cfg.get("bank_rules", []),
        "bank_names": cfg.get("bank_names", []),
    }


@app.post("/api/deck/config")
async def api_deck_config_save(body: dict[str, Any]):
    cfg = load_deck_config()
    if "buttons" in body:
        incoming = body["buttons"]
        if not isinstance(incoming, list):
            raise HTTPException(status_code=400, detail="buttons must be a list")
        cleaned: list[dict[str, Any]] = []
        for idx, b in enumerate(incoming):
            if not isinstance(b, dict):
                continue
            item = dict(b)
            item["id"] = str(item.get("id") or f"btn_{idx + 1}").strip()[:40]
            item["label"] = str(item.get("label") or item["id"]).strip()[:20]
            item["sub"] = str(item.get("sub") or "").strip()[:24]
            item["type"] = str(item.get("type") or "hotkey").strip()
            cleaned.append(item)
        if body.get("preserve_sounds"):
            existing_sounds = [b for b in cfg.get("buttons", []) if isinstance(b, dict) and b.get("type") == "sound"]
            cleaned = [b for b in cleaned if b.get("type") != "sound"] + existing_sounds
        cfg["buttons"] = cleaned

    if "game_themes" in body and isinstance(body["game_themes"], dict):
        cfg["game_themes"] = {
            str(k).strip().lower(): str(v).strip().lower()
            for k, v in body["game_themes"].items()
            if str(k).strip() and str(v).strip()
        }

    if "bank_names" in body and isinstance(body["bank_names"], list):
        cfg["bank_names"] = [str(x).strip()[:16] for x in body["bank_names"][:8]]

    if "bank_rules" in body and isinstance(body["bank_rules"], list):
        rules_clean = []
        for r in body["bank_rules"][:16]:
            if not isinstance(r, dict):
                continue
            try:
                bank_idx = int(r.get("bank", 0))
            except Exception:
                continue
            matches = [str(m).strip().lower() for m in (r.get("match") or []) if str(m).strip()]
            rules_clean.append({
                "bank": max(0, min(7, bank_idx)),
                "name": str(r.get("name") or f"BANK {bank_idx + 1}").strip()[:16],
                "match": matches,
            })
        cfg["bank_rules"] = rules_clean

    save_deck_config(cfg)
    notified = await api_reload_clients()
    return {"ok": True, "notified": notified.get("notified", 0)}


@app.post("/api/deck/trigger")
async def api_deck_trigger(body: dict[str, Any]):
    btn_id = str(body.get("id", ""))
    cfg = load_deck_config()
    btn = next((b for b in cfg.get("buttons", []) if b.get("id") == btn_id), None)
    if not btn:
        raise HTTPException(status_code=404, detail="Button not found")
    msg = await asyncio.to_thread(run_deck_step, btn, engine)
    return {"ok": True, "id": btn_id, "message": msg, "type": btn.get("type")}


@app.get("/api/deck/snapshot/{btn_id}")
async def api_deck_snapshot(btn_id: str):
    cfg = load_deck_config()
    btn = next((b for b in cfg.get("buttons", []) if b.get("id") == btn_id and b.get("type") == "snapshot"), None)
    if not btn or not btn.get("url"):
        raise HTTPException(status_code=404, detail="Snapshot button not found")

    def _fetch() -> bytes:
        req = urllib.request.Request(btn["url"])
        auth = btn.get("auth")
        if auth:
            req.add_header("Authorization", "Basic " + base64.b64encode(str(auth).encode("utf-8")).decode("ascii"))
        ctx = ssl._create_unverified_context()
        with urllib.request.urlopen(req, timeout=3.5, context=ctx) as resp:
            return resp.read()

    try:
        data = await asyncio.to_thread(_fetch)
        return Response(content=data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Camera unreachable: {exc}")


@app.get("/api/windows")
async def api_windows():
    return {"windows": list_capturable_windows()}


@app.get("/api/clipboard_yt")
async def api_clipboard_yt():
    clip = await asyncio.to_thread(read_windows_clipboard_text)
    vid = _extract_yt_id(clip)
    return {"video_id": vid, "raw": clip[:120] if vid else ""}


async def _broadcast_ws_event(payload: dict[str, Any]) -> int:
    msg = json.dumps(payload)
    dead = []
    for client in list(_ws_clients):
        try:
            lock = _ws_locks.get(client)
            if lock:
                async with lock:
                    await client.send_text(msg)
            else:
                await client.send_text(msg)
        except Exception:
            dead.append(client)
    for d in dead:
        _ws_clients.discard(d)
        _ws_locks.pop(d, None)
    return len(_ws_clients)


@app.post("/api/yt/handoff")
async def api_yt_handoff(body: dict[str, Any]):
    url = str(body.get("url") or body.get("video_id") or "").strip()
    if body.get("from_clipboard") and not url:
        url = await asyncio.to_thread(read_windows_clipboard_text)
    if not url:
        raise HTTPException(status_code=400, detail="Missing YouTube URL")
    start_s = float(body.get("t") or body.get("start") or 0.0)
    title_hint = str(body.get("title") or "")
    audio_mode = body.get("audio_mode")
    try:
        sess = await asyncio.to_thread(
            yt_engine.resolve_and_start,
            url,
            start_s,
            title_hint,
            audio_mode if audio_mode in ("tablet", "pc") else None,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    notified = await _broadcast_ws_event({"event": "yt_handoff", "session": sess})
    return JSONResponse({"ok": True, "session": sess, "notified": notified})


@app.get("/api/yt/state")
async def api_yt_state():
    return JSONResponse(yt_engine.full_state())


@app.post("/api/yt/control")
async def api_yt_control(body: dict[str, Any]):
    action = str(body.get("action") or "").strip()
    pos = body.get("pos")
    mode = body.get("mode")
    res = await asyncio.to_thread(yt_engine.control, action, pos, mode)
    if action == "send_back" and res.get("ok") and res.get("resume_url"):
        webbrowser.open(res["resume_url"])
        await _broadcast_ws_event({"event": "yt_stop"})
    elif action == "stop":
        await _broadcast_ws_event({"event": "yt_stop"})
    return JSONResponse(res)


@app.get("/api/yt/media/{sid}/{kind}")
async def api_yt_media(sid: str, kind: str, request: Request):
    if kind not in ("video", "audio"):
        raise HTTPException(status_code=400, detail="Invalid media kind")
    sess = yt_engine.get_session(sid)
    if not sess:
        raise HTTPException(status_code=404, detail="Session expired")
    range_hdr = request.headers.get("range")
    try:
        status, headers, stream_iter = await asyncio.to_thread(
            yt_player.open_upstream_range, sess, kind, range_hdr
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Upstream media error: {exc}")
    return StreamingResponse(stream_iter, status_code=status, headers=headers)


@app.get("/api/window_frame/{hwnd}")
async def api_window_frame(hwnd: int, max_w: int = 1280, crop: str = "none"):
    frame = await asyncio.to_thread(capture_window_jpeg, hwnd, max_w, 76, crop)
    if not frame:
        raise HTTPException(status_code=404, detail="Window unavailable")
    return Response(content=frame, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@app.get("/stream/window/{hwnd}")
async def stream_window(hwnd: int, fps: int = 16, max_w: int = 1120):
    delay = 1.0 / max(4, min(25, fps))

    async def gen():
        while True:
            t0 = time.monotonic()
            frame = await asyncio.to_thread(capture_window_jpeg, hwnd, max_w, 72)
            if not frame:
                await asyncio.sleep(0.4)
                continue
            yield (
                b"--frame\r\n"
                b"Content-Type: image/jpeg\r\n"
                b"Content-Length: " + str(len(frame)).encode("ascii") + b"\r\n\r\n"
                + frame
                + b"\r\n"
            )
            elapsed = time.monotonic() - t0
            if elapsed < delay:
                await asyncio.sleep(delay - elapsed)

    return StreamingResponse(gen(), media_type="multipart/x-mixed-replace; boundary=frame")


_ws_clients: set[WebSocket] = set()
_ws_locks: dict[WebSocket, asyncio.Lock] = {}


@app.post("/api/reload_clients")
async def api_reload_clients():
    notified = await _broadcast_ws_event({"event": "reload"})
    return {"ok": True, "notified": notified}


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    origin = ws.headers.get("origin")
    if origin and not _ALLOWED_ORIGIN_RE.match(origin):
        await ws.close(code=1008)
        return
    await ws.accept()
    _ws_clients.add(ws)
    lock = asyncio.Lock()
    _ws_locks[ws] = lock

    async def sender():
        while True:
            snap = engine.snapshot()
            yt_st = yt_engine.active_ws_state()
            if yt_st is not None:
                snap["yt_state"] = yt_st
            async with lock:
                await ws.send_text(json.dumps(snap))
            await asyncio.sleep(0.065)

    async def receiver():
        while True:
            raw = await ws.receive_text()
            try:
                msg = json.loads(raw)
                action = msg.get("action")
                if action:
                    engine.enqueue(action, msg)
            except Exception:
                pass

    send_task = asyncio.create_task(sender())
    recv_task = asyncio.create_task(receiver())
    try:
        done, pending = await asyncio.wait(
            [send_task, recv_task], return_when=asyncio.FIRST_COMPLETED
        )
        for p in pending:
            p.cancel()
        for d in done:
            try:
                d.result()
            except Exception:
                pass
    except WebSocketDisconnect:
        send_task.cancel()
        recv_task.cancel()
    finally:
        _ws_clients.discard(ws)
        _ws_locks.pop(ws, None)


if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


if __name__ == "__main__":
    import uvicorn
    # pythonw.exe (used by Windows Task Scheduler) sets stdout/stderr to None, which crashes uvicorn's tty check
    if sys.stdout is None:
        sys.stdout = open(BASE_DIR / "server.log", "a", encoding="utf-8", buffering=1)
    if sys.stderr is None:
        sys.stderr = open(BASE_DIR / "server.err.log", "a", encoding="utf-8", buffering=1)
    port = int(os.environ.get("SHIELD_DECK_PORT", "8765"))
    uvicorn.run(app, host="0.0.0.0", port=port, log_level="warning", log_config=None)
