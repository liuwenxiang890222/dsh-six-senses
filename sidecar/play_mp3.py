"""播放一个 mp3/wav 文件（给宿主侧朗读用）。

只做两件事：解码、播放。音量在这里乘上去——和桌宠一样，
音量不参与合成，所以调音量不需要重新合成、不花钱。

用法：python play_mp3.py --file <path> [--gain 1.0]
"""
import argparse
import os
import sys


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", required=True)
    parser.add_argument("--gain", type=float, default=1.0)
    args = parser.parse_args()

    try:
        import numpy as np
        import sounddevice as sd
        import soundfile as sf

        data, samplerate = sf.read(args.file, dtype="float32")
        gain = max(0.0, min(2.0, args.gain))
        if gain != 1.0:
            data = np.clip(data * gain, -1.0, 1.0)
        sd.play(data, samplerate)
        sd.wait()
        return 0
    except Exception as error:  # noqa: BLE001
        print(f"{type(error).__name__}: {error}", file=sys.stderr)
        return 1
    finally:
        try:
            os.unlink(args.file)
        except OSError:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
