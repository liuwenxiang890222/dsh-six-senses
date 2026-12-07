"""六识语音侧车：麦克风采集 + SenseVoice 转写 + SAPI 合成。

由插件在启动时拉起，监听 127.0.0.1 的固定端口，用最简单的 HTTP JSON 通信。
V0 只做三件事：/health、/listen（固定时长录制并转写）、/speak（SAPI 合成 WAV）。

设计取舍：
- 模型加载一次，常驻内存（240 MB int8），避免每次调用等 2 秒；
- 麦克风采集用 sounddevice（WASAPI 默认设备），采样率直接要 16 kHz；
- 失败一律返回 {"ok": false, "error": "..."}，让插件自己决定降级到 SAPI。
"""
from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

HOST = "127.0.0.1"
PORT = int(os.environ.get("SIX_SENSES_PORT", "7349"))
SAMPLE_RATE = 16000

MODEL_DIR = os.environ.get(
    "SIX_SENSES_MODEL_DIR",
    os.path.expandvars(r"%USERPROFILE%\.dsh\speech-to-text\sensevoice\models\sensevoice-onnx"),
)
VAD_MODEL = os.environ.get(
    "SIX_SENSES_VAD_MODEL",
    os.path.expandvars(r"%USERPROFILE%\.dsh\speech-to-text\sensevoice\models\silero\silero_vad.onnx"),
)

_state = {
    "recognizer": None,
    "load_error": None,
    "loaded_ms": None,
    "busy": threading.Lock(),
}


def load_recognizer():
    started = time.time()
    try:
        import sherpa_onnx

        model = os.path.join(MODEL_DIR, "model.int8.onnx")
        tokens = os.path.join(MODEL_DIR, "tokens.txt")
        if not (os.path.exists(model) and os.path.exists(tokens)):
            raise FileNotFoundError("模型文件缺失：" + MODEL_DIR)
        _state["recognizer"] = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=model,
            tokens=tokens,
            num_threads=2,
            use_itn=True,
            language="zh",
            debug=False,
        )
        _state["loaded_ms"] = int((time.time() - started) * 1000)
    except Exception as error:  # noqa: BLE001
        _state["load_error"] = f"{type(error).__name__}: {error}"


def resample(samples, src_rate: int, dst_rate: int = SAMPLE_RATE):
    if src_rate == dst_rate or not len(samples):
        return samples.astype(np.float32)
    count = int(round(len(samples) * dst_rate / src_rate))
    return np.interp(
        np.linspace(0, len(samples) - 1, count),
        np.arange(len(samples)),
        samples,
    ).astype(np.float32)


def record(seconds: float):
    """按设备原生采样率录，再降到 16 kHz。

    部分声卡不接受 16 kHz，PortAudio 会直接报 invalid device，
    所以不赌设备支不支持，统一在软件里重采样。
    """
    import sounddevice as sd

    info = sd.query_devices(kind="input")
    native = int(info["default_samplerate"]) or SAMPLE_RATE
    audio = sd.rec(int(seconds * native), samplerate=native, channels=1, dtype="float32")
    sd.wait()
    samples = resample(audio.reshape(-1).astype(np.float32), native)
    np.clip(samples, -1.0, 1.0, out=samples)
    return samples


class AudioHub:
    """麦克风常开 + 2 秒滚动缓冲。

    为什么不「点一下才开麦」：从点击到打开音频流有几百毫秒，
    用户一开口的前几个字就丢了（实测丢过「今天天气不错，」整句）。
    所以这里常驻采集，/listen 先把缓冲区里那 2 秒接上，再说后面的。
    """

    def __init__(self):
        self.lock = threading.Lock()
        self.rate = None
        self.block = None
        self.device = None
        self.stream = None
        self.thread = None
        self.running = False
        self.ring = deque(maxlen=1)
        self.session_queue = None
        self.last_error = None

    def ensure(self, device=None):
        """确保采集在跑；指定的设备和当前不同就重开。"""
        with self.lock:
            if self.running and self.device == device:
                return
            if self.running:
                self._stop_locked()
            import sounddevice as sd

            info = sd.query_devices(device if device is not None else sd.default.device[0], kind="input")
            self.rate = int(info["default_samplerate"]) or SAMPLE_RATE
            self.block = max(256, int(self.rate * 0.05))
            self.ring = deque(maxlen=int(SAMPLE_RATE * 2))
            self.stream = sd.InputStream(
                samplerate=self.rate,
                channels=1,
                dtype="float32",
                blocksize=self.block,
                device=device,
            )
            self.stream.start()
            self.device = device
            self.running = True
            self.last_error = None
            self.thread = threading.Thread(target=self._loop, daemon=True)
            self.thread.start()

    def _stop_locked(self):
        self.running = False
        try:
            if self.stream is not None:
                self.stream.stop()
                self.stream.close()
        except Exception:  # noqa: BLE001
            pass
        self.stream = None

    def _loop(self):
        while self.running:
            try:
                data, _ = self.stream.read(self.block)
            except Exception as error:  # noqa: BLE001
                self.last_error = f"{type(error).__name__}: {error}"
                time.sleep(0.05)
                continue
            chunk = resample(
                np.nan_to_num(data.reshape(-1), nan=0.0, posinf=0.0, neginf=0.0), self.rate
            )
            with self.lock:
                self.ring.extend(chunk.tolist())
                session = self.session_queue
            if session is not None:
                session.put(chunk)

    def begin(self, device=None):
        self.ensure(device)
        session = queue.Queue()
        with self.lock:
            preroll = np.asarray(self.ring, dtype=np.float32).copy()
            self.session_queue = session
        return preroll, session

    def end(self):
        with self.lock:
            self.session_queue = None

    def release(self):
        """听完了就把流关掉：不常驻时，麦克风图标随之消失。"""
        with self.lock:
            self.session_queue = None
            if self.running:
                self._stop_locked()


HUB = AudioHub()
WARM_MIC = os.environ.get("SIX_SENSES_WARM_MIC", "0") == "1"

# 麦克风监听（侧听）：把选中的输入实时送到选中的输出，用来「听见自己」。
_monitor = {"stream": None, "gain": 1.0, "gate": 0.0, "error": None}


def list_devices():
    import sounddevice as sd

    inputs, outputs = [], []
    for index, info in enumerate(sd.query_devices()):
        row = {
            "index": index,
            "name": info["name"],
            "hostapi": info["hostapi"],
            "defaultRate": int(info["default_samplerate"]),
        }
        if info["max_input_channels"] > 0:
            inputs.append(row)
        if info["max_output_channels"] > 0:
            outputs.append(row)
    try:
        default_in, default_out = sd.default.device
    except Exception:  # noqa: BLE001
        default_in = default_out = None
    return {"inputs": inputs, "outputs": outputs, "defaultInput": default_in, "defaultOutput": default_out}


def stop_monitor():
    stream = _monitor.get("stream")
    _monitor["stream"] = None
    if stream is not None:
        try:
            stream.stop()
            stream.close()
        except Exception:  # noqa: BLE001
            pass


def start_monitor(input_device, output_device, gain: float, gate: float):
    import sounddevice as sd

    stop_monitor()
    _monitor["gain"] = float(gain)
    _monitor["gate"] = float(gate)
    _monitor["error"] = None

    def callback(indata, outdata, frames, time_info, status):  # noqa: ARG001
        try:
            x = indata[:, 0].astype(np.float32) * _monitor["gain"]
            if _monitor["gate"] > 0:
                rms = float(np.sqrt(np.mean(x * x))) if len(x) else 0.0
                if rms < _monitor["gate"]:
                    x = np.zeros_like(x)
            np.clip(x, -1.0, 1.0, out=x)
            outdata[:, 0] = x
        except Exception as error:  # noqa: BLE001
            _monitor["error"] = f"{type(error).__name__}: {error}"
            outdata.fill(0)

    last_error = None
    for rate in (48000, 44100):
        try:
            stream = sd.Stream(
                device=(input_device, output_device),
                samplerate=rate,
                blocksize=512,
                channels=1,
                dtype="float32",
                callback=callback,
            )
            stream.start()
            _monitor["stream"] = stream
            return {"ok": True, "rate": rate}
        except Exception as error:  # noqa: BLE001
            last_error = f"{type(error).__name__}: {error}"
    _monitor["error"] = last_error
    return {"ok": False, "error": last_error}


def listen_system(max_seconds, silence_ms, min_speech_ms, no_speech_timeout):
    """听电脑在放什么：WASAPI 环回，不经过麦克风，没有房间回声。

    和 listen_stream 用同一套 VAD，只是数据来源换成系统混音。
    """
    import soundcard as sc
    import sherpa_onnx

    speaker = sc.default_speaker()
    loop = sc.get_microphone(id=str(speaker.name), include_loopback=True)
    if loop is None:
        raise RuntimeError("没有可用的环回设备")

    cfg = sherpa_onnx.VadModelConfig()
    cfg.sample_rate = SAMPLE_RATE
    cfg.num_threads = 1
    cfg.silero_vad.model = VAD_MODEL
    cfg.silero_vad.threshold = 0.5
    cfg.silero_vad.min_silence_duration = max(0.1, silence_ms / 1000.0)
    cfg.silero_vad.min_speech_duration = max(0.1, min_speech_ms / 1000.0)
    cfg.silero_vad.window_size = 512
    vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=int(max_seconds) + 10)

    segments = []
    started = time.time()
    last_speech = None
    spoke = False
    stopped_by = "timeout"
    buf = queue.Queue()
    stop = threading.Event()

    def pump():
        block = 1600  # 0.1 秒
        try:
            with loop.recorder(samplerate=SAMPLE_RATE, channels=1) as rec:
                while not stop.is_set():
                    buf.put(np.asarray(rec.record(numframes=block), dtype=np.float32).reshape(-1))
        except Exception:  # noqa: BLE001
            pass

    th = threading.Thread(target=pump, daemon=True)
    th.start()
    try:
        while True:
            now = time.time()
            if now - started > max_seconds:
                stopped_by = "timeout"
                break
            try:
                chunk = buf.get(timeout=0.15)
            except queue.Empty:
                chunk = None
            if chunk is not None and len(chunk):
                vad.accept_waveform(chunk)
                if vad.is_speech_detected():
                    spoke = True
                    last_speech = now
                while not vad.empty():
                    segments.append(np.asarray(vad.front.samples, dtype=np.float32).copy())
                    vad.pop()
            if spoke and last_speech and (now - last_speech) * 1000 > silence_ms:
                stopped_by = "silence"
                break
            if not spoke and now - started > no_speech_timeout:
                stopped_by = "no-speech"
                break
    finally:
        stop.set()
        # 超时被截断时，VAD 手上还攥着一段没交出来——冲出来，否则听得到却转不出字
        try:
            vad.flush()
            while not vad.empty():
                segments.append(np.asarray(vad.front.samples, dtype=np.float32).copy())
                vad.pop()
        except Exception:  # noqa: BLE001
            pass

    audio = np.concatenate(segments) if segments else np.zeros(0, dtype=np.float32)
    peak = float(np.abs(audio).max()) if audio.size else 0.0
    text = transcribe(audio) if audio.size else ""
    return text, round(audio.size / SAMPLE_RATE, 2), stopped_by, peak


def listen_stream(max_seconds: float, silence_ms: float, min_speech_ms: float, no_speech_timeout: float, gain_enabled: bool = True, device=None):
    """常开麦克风 + VAD：先把缓冲区里的 2 秒接上，再边听边判断，说完就停。

    返回 (文本, 人声秒数, 停止原因, 原始峰值)。
    """
    import sherpa_onnx

    cfg = sherpa_onnx.VadModelConfig()
    cfg.sample_rate = SAMPLE_RATE
    cfg.num_threads = 1
    cfg.silero_vad.model = VAD_MODEL
    cfg.silero_vad.threshold = 0.5
    cfg.silero_vad.min_silence_duration = max(0.1, silence_ms / 1000.0)
    cfg.silero_vad.min_speech_duration = max(0.1, min_speech_ms / 1000.0)
    cfg.silero_vad.window_size = 512

    vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=int(max_seconds) + 10)
    segments: list[np.ndarray] = []
    started = time.time()
    last_speech = None
    spoke = False
    stopped_by = "timeout"

    preroll, session = HUB.begin(device)
    try:
        if len(preroll):
            vad.accept_waveform(preroll)
            while not vad.empty():
                segments.append(np.asarray(vad.front.samples, dtype=np.float32).copy())
                vad.pop()
        while True:
            now = time.time()
            elapsed = now - started
            if elapsed > max_seconds:
                stopped_by = "timeout"
                break
            try:
                chunk = session.get(timeout=0.15)
            except queue.Empty:
                chunk = None
            if chunk is not None:
                vad.accept_waveform(chunk)
                if vad.is_speech_detected():
                    spoke = True
                    last_speech = now
                while not vad.empty():
                    segments.append(np.asarray(vad.front.samples, dtype=np.float32).copy())
                    vad.pop()
            if spoke and last_speech is not None and (now - last_speech) * 1000 >= silence_ms:
                stopped_by = "silence"
                break
            if not spoke and elapsed >= no_speech_timeout:
                stopped_by = "nospeech"
                break
    finally:
        HUB.end()
        if not WARM_MIC:
            HUB.release()

    vad.flush()
    while not vad.empty():
        segments.append(np.asarray(vad.front.samples, dtype=np.float32).copy())
        vad.pop()

    audio = np.concatenate(segments) if segments else np.zeros(0, dtype=np.float32)
    spoke_seconds = round(len(audio) / SAMPLE_RATE, 2)

    # 老耳机麦克风电平常常很低，识别器会吃亏；在送识别前做温和增益。
    # 上限 4 倍，避免把底噪一起放大成噪音。
    raw_peak = float(np.max(np.abs(audio))) if len(audio) else 0.0
    if gain_enabled and raw_peak > 0.001 and raw_peak < 0.3:
        gain = min(4.0, 0.9 / raw_peak)
        audio = np.clip(audio * gain, -1.0, 1.0)

    if spoke_seconds < 0.2:
        return "", spoke_seconds, ("nospeech" if not spoke else stopped_by), raw_peak
    return transcribe(audio), spoke_seconds, stopped_by, raw_peak


def transcribe(samples) -> str:
    recognizer = _state["recognizer"]
    if recognizer is None:
        raise RuntimeError("识别器没加载：" + str(_state["load_error"]))
    stream = recognizer.create_stream()
    stream.accept_waveform(SAMPLE_RATE, samples.astype(np.float32))
    recognizer.decode_stream(stream)
    return (stream.result.text or "").strip()


EDGE_DEFAULT_VOICE = "zh-CN-XiaoxiaoNeural"
# 只留他挑的这四个：晓晓、晓艺、云夏、云扬
EDGE_KEEP = {
    "zh-CN-XiaoxiaoNeural",
    "zh-CN-XiaoyiNeural",
    "zh-CN-YunxiaNeural",
    "zh-CN-YunyangNeural",
}
_edge_state = {"playing": False, "error": None}


def edge_voices():
    """列 edge-tts 的中文音色（联网查一次，调用方自己缓存）。"""
    import asyncio

    import edge_tts

    async def collect():
        rows = await edge_tts.list_voices()
        return [
            {"name": v["ShortName"], "gender": v.get("Gender"), "locale": v.get("Locale")}
            for v in rows
            # 只留普通话，且只留挑中的四个
            if str(v.get("Locale", "")).startswith("zh-CN") and v["ShortName"] in EDGE_KEEP
        ]

    return asyncio.run(collect())


def edge_speak(text: str, voice: str, rate: int, volume: int, pitch: int):
    """用 edge-tts 合成再本地播放。mp3 用 soundfile 解码，不需要 ffmpeg。"""
    import asyncio
    import os
    import tempfile

    import edge_tts
    import soundfile as sf

    global _edge_state
    voice = voice or EDGE_DEFAULT_VOICE
    rate_str = f"{rate * 10:+d}%"
    volume_str = f"{volume - 100:+d}%"
    pitch_str = f"{pitch:+d}Hz"

    fd, path = tempfile.mkstemp(suffix=".mp3", prefix="six-senses-edge-")
    os.close(fd)
    try:
        async def synth():
            communicate = edge_tts.Communicate(
                text, voice, rate=rate_str, volume=volume_str, pitch=pitch_str
            )
            await communicate.save(path)

        asyncio.run(synth())
        if not os.path.getsize(path):
            raise RuntimeError("合成结果是空文件（可能是音色名不对或没网）")
        data, samplerate = sf.read(path, dtype="float32")
        import sounddevice as sd

        _edge_state["playing"] = True
        sd.play(data, samplerate)
        sd.wait()
        _edge_state["playing"] = False
        return {"ok": True, "engine": "edge", "voice": voice, "rate": rate_str, "pitch": pitch_str}
    except Exception as error:  # noqa: BLE001
        _edge_state["playing"] = False
        _edge_state["error"] = f"{type(error).__name__}: {error}"
        return {"ok": False, "engine": "edge", "error": _edge_state["error"]}
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def edge_stop():
    import sounddevice as sd

    try:
        sd.stop()
    except Exception:  # noqa: BLE001
        pass
    _edge_state["playing"] = False
    return {"ok": True, "playing": False}


def speak_to_wav(text: str) -> str:
    """用系统 SAPI 合成到临时 wav，返回路径。"""
    fd, path = tempfile.mkstemp(suffix=".wav", prefix="six-senses-")
    os.close(fd)
    safe = text.replace("'", "''")
    script = (
        "Add-Type -AssemblyName System.Speech; "
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        f"$s.SetOutputToWaveFile('{path}'); $s.Speak('{safe}'); $s.Dispose()"
    )
    subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        check=True,
        capture_output=True,
    )
    return path


class Handler(BaseHTTPRequestHandler):
    server_version = "six-senses/0.3"

    def log_message(self, fmt, *args):  # 静默：不往 stdout 刷访问日志
        pass

    def _json(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = int(self.headers.get("content-length") or 0)
        if not length:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self):
        if self.path.startswith("/devices"):
            try:
                return self._json({"ok": True, **list_devices(), "monitoring": _monitor["stream"] is not None})
            except Exception as error:  # noqa: BLE001
                return self._json({"ok": False, "error": f"{type(error).__name__}: {error}"}, 500)
        if self.path.startswith("/edge-voices"):
            try:
                return self._json({"ok": True, "voices": edge_voices(), "default": EDGE_DEFAULT_VOICE})
            except Exception as error:  # noqa: BLE001
                return self._json({"ok": False, "error": f"{type(error).__name__}: {error}"}, 500)
        if self.path.startswith("/health"):
            return self._json({
                "ok": _state["recognizer"] is not None,
                "engine": "sensevoice",
                "modelDir": MODEL_DIR,
                "loadedMs": _state["loaded_ms"],
                "loadError": _state["load_error"],
                "micWarm": HUB.running,
                "micError": HUB.last_error,
                "port": PORT,
            })
        return self._json({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        try:
            body = self._read_json()
            if self.path.startswith("/edge-stop"):
                return self._json(edge_stop())
            if self.path.startswith("/edge-speak"):
                text = str(body.get("text") or "").strip()
                if not text:
                    return self._json({"ok": False, "error": "text 为空"}, 400)
                return self._json(edge_speak(
                    text,
                    str(body.get("voice") or ""),
                    int(body.get("rate") or 0),
                    int(body.get("volume") if body.get("volume") is not None else 100),
                    int(body.get("pitch") or 0),
                ))
            if self.path.startswith("/monitor"):
                action = str(body.get("action") or "start")
                if action == "stop":
                    stop_monitor()
                    return self._json({"ok": True, "monitoring": False})
                result = start_monitor(
                    body.get("inputDevice"),
                    body.get("outputDevice"),
                    float(body.get("gain") or 1.0),
                    float(body.get("gate") or 0.0),
                )
                return self._json({**result, "monitoring": bool(result.get("ok"))})
            if self.path.startswith("/listen"):
                max_seconds = max(1.0, min(60.0, float(body.get("maxSeconds") or body.get("seconds") or 20)))
                silence_ms = max(200.0, min(3000.0, float(body.get("silenceMs") or 800)))
                min_speech_ms = max(100.0, min(2000.0, float(body.get("minSpeechMs") or 300)))
                no_speech_timeout = max(1.0, min(30.0, float(body.get("noSpeechTimeout") or 8)))
                source = str(body.get("source") or "mic")
                with _state["busy"]:
                    if source == "system":
                        text, spoke_seconds, stopped_by, peak = listen_system(
                            max_seconds, silence_ms, min_speech_ms, no_speech_timeout)
                    else:
                        text, spoke_seconds, stopped_by, peak = listen_stream(
                            max_seconds,
                            silence_ms,
                            min_speech_ms,
                            no_speech_timeout,
                            gain_enabled=body.get("gain", True) is not False,
                            device=body.get("inputDevice"),
                        )
                return self._json({
                    "ok": True,
                    "text": text,
                    "maxSeconds": max_seconds,
                    "spokeSeconds": spoke_seconds,
                    "stoppedBy": stopped_by,
                    "peak": round(peak, 4),
                    "silent": not text,
                })
            if self.path.startswith("/transcribe"):
                # 给自检用：传 16k 单声道 float 数组
                samples = np.asarray(body.get("samples") or [], dtype=np.float32)
                return self._json({"ok": True, "text": transcribe(samples)})
            if self.path.startswith("/speak"):
                text = str(body.get("text") or "").strip()
                if not text:
                    return self._json({"ok": False, "error": "text 为空"}, 400)
                path = speak_to_wav(text)
                try:
                    with open(path, "rb") as handle:
                        data = handle.read()
                finally:
                    os.unlink(path)
                self.send_response(200)
                self.send_header("content-type", "audio/wav")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return None
            return self._json({"ok": False, "error": "not found"}, 404)
        except Exception as error:  # noqa: BLE001
            traceback.print_exc()
            return self._json({"ok": False, "error": f"{type(error).__name__}: {error}"}, 500)


def main():
    load_recognizer()  # 阻塞加载，加载完再开端口，插件据此判断就绪
    if WARM_MIC:
        try:
            HUB.ensure()  # 只有显式要求常驻时才预热
        except Exception as error:  # noqa: BLE001
            traceback.print_exc()
            HUB.last_error = f"{type(error).__name__}: {error}"
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(json.dumps({
        "event": "ready",
        "port": PORT,
        "ok": _state["recognizer"] is not None,
        "loadError": _state["load_error"],
    }, ensure_ascii=False), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    sys.exit(main() or 0)
