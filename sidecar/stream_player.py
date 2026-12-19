"""One long-lived WAV player for streamed TTS chunks.

Protocol:
  stdin  line: {"file": "C:\\...\\say_0.wav"}
  stdout line: {"event":"start"|"done"|"error", "file":..., "at": epoch_ms}

Why: spawning a new Python/sounddevice process per sentence costs ~300ms and
put an audible seam between chunks.  One process calls sd.play/sd.wait in a
loop, so consecutive chunks are queued without another interpreter startup.
Node kills this process for barge-in (same as the old per-chunk player).
"""
import json
import sys
import time

import numpy as np
import soundfile as sf
import sounddevice as sd


def now_ms():
    return int(time.time() * 1000)


def main():
    print(json.dumps({"event": "ready", "at": now_ms()}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        if msg.get("action") == "quit":
            break
        path = msg.get("file")
        if not path:
            continue
        try:
            data, sr = sf.read(path, dtype="float32")
            gain = float(msg.get("gain", 1.0) or 1.0)
            if gain != 1.0:
                data = np.clip(data * gain, -1.0, 1.0)
            print(json.dumps({"event": "start", "file": path, "at": now_ms()}), flush=True)
            sd.play(data, sr)
            sd.wait()
            print(json.dumps({"event": "done", "file": path, "at": now_ms()}), flush=True)
        except Exception as error:  # noqa: BLE001
            print(json.dumps({"event": "error", "file": path, "error": str(error)}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
