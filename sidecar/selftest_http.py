"""用一段已知的 wav 走 HTTP 测 /transcribe，确认侧车路径下识别也对。"""
import json
import os
import urllib.request
import wave

import numpy as np

WAV = os.path.join(os.environ.get("TEMP", "."), "six-senses-selftest.wav")


def load(path):
    with wave.open(path, "rb") as f:
        rate = f.getframerate()
        frames = f.readframes(f.getnframes())
        channels = f.getnchannels()
    data = np.frombuffer(frames, dtype=np.int16).astype("float32") / 32768.0
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    if rate != 16000:
        n = int(round(len(data) * 16000 / rate))
        data = np.interp(np.linspace(0, len(data) - 1, n), np.arange(len(data)), data).astype("float32")
    return data


samples = load(WAV)
payload = json.dumps({"samples": samples.tolist()}).encode("utf-8")
req = urllib.request.Request(
    "http://127.0.0.1:7349/transcribe",
    data=payload,
    headers={"content-type": "application/json"},
)
with urllib.request.urlopen(req, timeout=30) as resp:
    result = json.loads(resp.read().decode("utf-8"))
print(json.dumps(result, ensure_ascii=False))
