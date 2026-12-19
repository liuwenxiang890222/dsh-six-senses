"""用立体声混音（loopback）验证：边播 wav 边录，再转写。

两个刻意的选择：
- 用 SoundPlayer 播（System.Windows.Media 在 PS5.1 里没有）；
- 按设备原生采样率录，再降到 16k（部分设备不接受 16k，PortAudio 会直接报 invalid device）。
"""
import json
import os
import subprocess
import threading
import time

import numpy as np
import sounddevice as sd

WAV = os.path.join(os.environ.get("TEMP", "."), "six-senses-selftest.wav")
MODEL_DIR = os.path.expandvars(r"%USERPROFILE%\.dsh\speech-to-text\sensevoice\models\sensevoice-onnx")
STEREO_MIX = 18


def play(path):
    ps = f"Add-Type -AssemblyName System.Windows.Forms; (New-Object System.Media.SoundPlayer '{path}').PlaySync()"
    subprocess.run(["powershell", "-NoProfile", "-Command", ps], check=False)


def main():
    import sherpa_onnx

    info = sd.query_devices(STEREO_MIX)
    rate = int(info["default_samplerate"])
    print("设备:", info["name"], "原生采样率:", rate)

    threading.Thread(target=play, args=(WAV,), daemon=True).start()
    time.sleep(0.8)
    audio = sd.rec(int(5 * rate), samplerate=rate, channels=1, dtype="float32", device=STEREO_MIX)
    sd.wait()
    samples = audio.reshape(-1)
    if rate != 16000:
        n = int(round(len(samples) * 16000 / rate))
        samples = np.interp(np.linspace(0, len(samples) - 1, n), np.arange(len(samples)), samples).astype("float32")
    peak = float(np.max(np.abs(samples)))
    print("峰值:", round(peak, 4))

    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=os.path.join(MODEL_DIR, "model.int8.onnx"),
        tokens=os.path.join(MODEL_DIR, "tokens.txt"),
        num_threads=2, use_itn=True, language="zh", debug=False,
    )
    stream = recognizer.create_stream()
    stream.accept_waveform(16000, samples)
    recognizer.decode_stream(stream)
    print(json.dumps({"text": (stream.result.text or "").strip(), "peak": round(peak, 4)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
