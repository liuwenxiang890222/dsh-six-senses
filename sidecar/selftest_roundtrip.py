"""自环测试：SAPI 合成一句话 → SenseVoice 转写回来。

不依赖麦克风、不依赖人。用来验证「模型能加载、能转写、中文对不对」。
"""
import os
import subprocess
import sys
import wave

MODEL_DIR = os.path.expandvars(r"%USERPROFILE%\.dsh\speech-to-text\sensevoice\models\sensevoice-onnx")
WAV = os.path.join(os.environ.get("TEMP", "."), "six-senses-selftest.wav")
TEXT = "今天天气不错，我们去公园走走吧。"


def synth(text: str, wav_path: str) -> None:
    """用系统 SAPI 把文字念成 wav。"""
    ps = (
        "Add-Type -AssemblyName System.Speech; "
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        "$s.SetOutputToWaveFile('%s'); $s.Rate = 0; $s.Speak('%s'); $s.Dispose()" % (wav_path, text)
    )
    subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], check=True)


def read_wav(path: str):
    with wave.open(path, "rb") as f:
        n_channels = f.getnchannels()
        width = f.getsampwidth()
        rate = f.getframerate()
        frames = f.readframes(f.getnframes())
    import numpy as np

    if width != 2:
        raise RuntimeError("只处理 16-bit wav，实际 %d" % width)
    data = np.frombuffer(frames, dtype=np.int16).astype("float32") / 32768.0
    if n_channels > 1:
        data = data.reshape(-1, n_channels).mean(axis=1)
    return data, rate


def resample(data, src_rate: int, dst_rate: int = 16000):
    if src_rate == dst_rate:
        return data
    import numpy as np

    n = int(round(len(data) * dst_rate / src_rate))
    idx = np.linspace(0, len(data) - 1, n)
    return np.interp(idx, np.arange(len(data)), data).astype("float32")


def main() -> int:
    import sherpa_onnx

    print("模型目录:", MODEL_DIR)
    print("合成中…")
    synth(TEXT, WAV)
    samples, rate = read_wav(WAV)
    samples = resample(samples, rate, 16000)
    print("音频: %.2f 秒, 原始采样率 %d" % (len(samples) / 16000, rate))

    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=os.path.join(MODEL_DIR, "model.int8.onnx"),
        tokens=os.path.join(MODEL_DIR, "tokens.txt"),
        num_threads=2,
        use_itn=True,
        language="zh",
        debug=False,
    )
    stream = recognizer.create_stream()
    stream.accept_waveform(16000, samples)
    recognizer.decode_stream(stream)
    got = (stream.result.text or "").strip()

    print("原句:", TEXT)
    print("听到:", got)
    ok = got.replace(" ", "") == TEXT.replace(" ", "")
    print("逐字一致:", ok)
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())
