#!/usr/bin/env python3
"""dsh-skydive-voice · microphone daemon (light, on-demand).

Mic → Silero VAD (30 ms frames, 0.45 s hangover) → SenseVoice local ASR
    → POST {origin}/api/voice-mode/event  (speech_start / partial / speech_end)

The Host plugin decides whether any session is listening (target session whose
Agent preset is 「语音模式」). This daemon polls /api/voice-mode/target once a
second and only keeps the microphone stream open while `enabled` is true.

It does NOT capture the screen and has no LLM of its own: only VAD + ASR.
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import queue
import signal
import sys
import threading
import time
import urllib.error
import urllib.request

VERSION = "0.1.0"
SAMPLE_RATE = 16000
BLOCKSIZE = 480  # 30 ms
POLL_SECONDS = 1.0
MAX_CONSECUTIVE_POLL_FAILURES = 15
PARTIAL_MIN_MS = 300
PARTIAL_INTERVAL_MS = 300


class Daemon:
    def __init__(self, args):
        self.args = args
        self.origin = args.origin.rstrip("/")
        self.token = args.token
        self.state_dir = args.state_dir
        self.log_path = os.path.join(self.state_dir, "daemon.log")
        self.daemon_file = os.path.join(self.state_dir, "daemon.json")
        self.started_at = int(time.time() * 1000)
        self.pid = os.getpid()
        self._log_lock = threading.Lock()
        self._log_writes = 0
        self._stop = threading.Event()
        self._listening = False
        self._last_target = None
        self._utterance_id = None
        self._last_partial_text = ""
        self._last_partial_at = 0.0
        self._failures = 0
        self._queue: "queue.Queue[bytes]" = queue.Queue(maxsize=200)

    # ── logging ──────────────────────────────────────────────────────────
    def log(self, *parts):
        line = time.strftime("%Y-%m-%dT%H:%M:%S ") + " ".join(str(p) for p in parts) + "\n"
        with self._log_lock:
            self._log_writes += 1
            try:
                if self._log_writes % 100 == 0 and os.path.exists(self.log_path) and os.path.getsize(self.log_path) > 2_000_000:
                    os.replace(self.log_path, self.log_path + ".1")
                with open(self.log_path, "a", encoding="utf-8") as f:
                    f.write(line)
            except Exception:
                pass

    # ── host IPC ─────────────────────────────────────────────────────────
    def _request(self, path, body=None, timeout=3.0):
        url = self.origin + path
        headers = {"x-voice-token": self.token}
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", "ignore")
            return json.loads(raw or "{}")

    def get_target(self):
        return self._request("/api/voice-mode/target", None, timeout=4.0)

    def post_event(self, event):
        try:
            return self._request("/api/voice-mode/event", event, timeout=10.0)
        except Exception as e:
            self.log("post_event failed", event.get("type"), repr(e)[:200])
            return None

    # ── state file (host ensureDaemon reads this) ────────────────────────
    def write_daemon_json(self, data=None):
        payload = {
            "pid": self.pid,
            "version": VERSION,
            "origin": self.origin,
            "startedAt": self.started_at,
            "lastPollAt": int(time.time() * 1000),
            "listening": self._listening,
            "sessionId": (data or {}).get("sessionId") if data else self._last_target,
        }
        tmp = self.daemon_file + f".{self.pid}.tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f)
            os.replace(tmp, self.daemon_file)
        except Exception:
            pass

    # ── audio ────────────────────────────────────────────────────────────
    def _audio_callback(self, indata, frames, t, status):
        try:
            self._queue.put_nowait(bytes(indata))
        except queue.Full:
            pass

    def open_stream(self):
        import sounddevice as sd

        self._queue = queue.Queue(maxsize=200)
        self._stream = sd.RawInputStream(
            samplerate=SAMPLE_RATE,
            blocksize=BLOCKSIZE,
            channels=1,
            dtype="int16",
            callback=self._audio_callback,
        )
        self._stream.start()
        self._listening = True
        self.log("mic stream opened")

    def close_stream(self):
        try:
            if getattr(self, "_stream", None) is not None:
                self._stream.stop()
                self._stream.close()
        except Exception as e:
            self.log("close_stream:", repr(e)[:160])
        self._stream = None
        self._listening = False
        self._utterance_id = None
        self._last_partial_text = ""
        try:
            if getattr(self, "_vad", None) is not None:
                self._vad.reset()
        except Exception:
            pass
        # Paused: drop the models too so an idle daemon is cheap (they reload
        # in ~0.6 s on the next enable).
        self._vad = None
        self._asr = None
        try:
            import gc
            gc.collect()
        except Exception:
            pass
        # drop leftover audio
        while True:
            try:
                self._queue.get_nowait()
            except queue.Empty:
                break
        self.log("mic stream closed")

    def ensure_models(self):
        if getattr(self, "_vad", None) is not None:
            return
        from skydive_agent.config import VADConfig, ASRConfig
        from skydive_agent.audio.vad import SileroVAD
        from skydive_agent.audio.asr import LocalSenseVoiceASR

        t0 = time.time()
        self._vad = SileroVAD(
            VADConfig(
                backend="silero",
                sample_rate=SAMPLE_RATE,
                silero_model_path=self.args.silero,
                streaming_partial=True,
                partial_min_ms=PARTIAL_MIN_MS,
                partial_interval_ms=PARTIAL_INTERVAL_MS,
                speech_dbfs=float(self.args.speech_dbfs),
            )
        )
        self._asr = LocalSenseVoiceASR(ASRConfig(local_model_dir=self.args.asr), auto_download=False)
        self._asr._ensure_loaded_sync()
        self.log(f"models ready in {time.time() - t0:.2f}s")

    def transcribe(self, pcm):
        try:
            return str(self._asr._transcribe_sync(pcm, SAMPLE_RATE) or "").strip()
        except Exception as e:
            self.log("transcribe error:", repr(e)[:200])
            return ""

    # ── event handling ───────────────────────────────────────────────────
    def handle_vad_events(self, events):
        for ev in events:
            kind = getattr(ev, "kind", "")
            if kind == "speech_start":
                self._utterance_id = f"u{int(time.time() * 1000)}-{self.pid}"
                self._last_partial_text = ""
                self._last_partial_at = 0.0
                resp = self.post_event(
                    {
                        "type": "speech_start",
                        "utteranceId": self._utterance_id,
                        "t": int(time.time() * 1000),
                    }
                )
                self.log("speech_start", (resp or {}).get("cancelled") and "→ cancelled current turn" or "")
            elif kind == "speech_partial":
                uid = self._utterance_id
                if not uid:
                    continue
                now = time.monotonic()
                if now - self._last_partial_at < 0.18:
                    continue
                text = self.transcribe(ev.pcm)
                if not text or text == self._last_partial_text:
                    continue
                self._last_partial_text = text
                self._last_partial_at = now
                resp = self.post_event({"type": "partial", "utteranceId": uid, "text": text})
                if resp and resp.get("early"):
                    self.log("partial → early action:", text[:80])
            elif kind == "speech_end":
                uid = self._utterance_id
                self._utterance_id = None
                if not uid:
                    continue
                text = self.transcribe(ev.pcm)
                self._last_partial_text = ""
                resp = self.post_event(
                    {
                        "type": "speech_end",
                        "utteranceId": uid,
                        "text": text,
                        "durationMs": int(getattr(ev, "duration_ms", 0) or 0),
                    }
                )
                self.log("speech_end:", text[:160], "→", (resp or {}).get("mode") or (resp or {}).get("skipped") or "")

    # ── main loop ────────────────────────────────────────────────────────
    def run(self):
        self._stream = None
        self._vad = None
        self._asr = None
        last_poll = 0.0
        enabled = False

        def _stop(*_a):
            self._stop.set()

        signal.signal(signal.SIGTERM, _stop)
        signal.signal(signal.SIGINT, _stop)

        self.log(f"daemon start pid={self.pid} origin={self.origin}")

        while not self._stop.is_set():
            now = time.monotonic()
            if now - last_poll >= POLL_SECONDS:
                last_poll = now
                try:
                    data = self.get_target()
                    self._failures = 0
                    enabled = bool(data.get("enabled"))
                    self._last_target = data.get("sessionId")
                    self.write_daemon_json(data)
                    if enabled:
                        want_uid = str(data.get("sessionId") or "")
                        if want_uid and want_uid != getattr(self, "_session_seen", None):
                            self._session_seen = want_uid
                            self.log("target session:", want_uid, "running=", data.get("running"))
                    elif getattr(self, "_session_seen", None) is not None:
                        self._session_seen = None
                        self.log("no active voice session → listening paused")
                except Exception as e:
                    self._failures += 1
                    if self._failures <= 2 or self._failures % 5 == 0:
                        self.log("host poll failed:", repr(e)[:160], f"({self._failures})")
                    if self._failures >= MAX_CONSECUTIVE_POLL_FAILURES:
                        self.log("host unreachable for too long; daemon exits")
                        break

            if enabled and self._stream is None:
                try:
                    self.ensure_models()
                    self.open_stream()
                except Exception as e:
                    self.log("failed to open mic:", repr(e)[:300])
                    enabled = False
                    try:
                        self.close_stream()
                    except Exception:
                        pass
                    time.sleep(2.0)
                    last_poll = 0.0
                    continue

            if not enabled and self._stream is not None:
                self.close_stream()

            if self._stream is None:
                self._stop.wait(0.2)
                continue

            try:
                pcm = self._queue.get(timeout=0.2)
            except queue.Empty:
                continue
            try:
                events = self._vad.feed(pcm)
            except Exception as e:
                self.log("vad feed error:", repr(e)[:200])
                continue
            if events:
                self.handle_vad_events(events)

        if self._stream is not None:
            self.close_stream()
        self.log("daemon exit")
        return 0


def parse_args(argv=None):
    p = argparse.ArgumentParser(description="dsh-skydive-voice daemon")
    p.add_argument("--origin", required=True)
    p.add_argument("--token", default="")
    p.add_argument("--state-dir", required=True)
    p.add_argument("--silero", default="/Applications/MiniSkydive.app/Contents/Resources/backend/models/silero_vad.onnx")
    p.add_argument("--asr", default="/Applications/MiniSkydive.app/Contents/Resources/backend/models/sensevoice")
    # Silero probability alone isn't enough: the upstream energy floor of -38 dBFS
    # rejects quiet microphones (e.g. system volume 25 → speech at -40..-46 dB).
    p.add_argument("--speech-dbfs", default="-50", type=float)
    p.add_argument("--pid", default="")  # host pid, informational
    return p.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    try:
        os.makedirs(args.state_dir, exist_ok=True)
    except Exception:
        pass

    lock_path = os.path.join(args.state_dir, "daemon.lock")
    lock_file = open(lock_path, "a+")
    try:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        # Another daemon already owns the microphone for this state dir.
        return 0

    daemon = Daemon(args)
    try:
        return daemon.run()
    except Exception as e:
        import traceback

        daemon.log("fatal:", repr(e)[:300])
        daemon.log(traceback.format_exc()[:3000])
        return 1
    finally:
        try:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
        except Exception:
            pass
        try:
            lock_file.close()
        except Exception:
            pass


if __name__ == "__main__":
    sys.exit(main())
