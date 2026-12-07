"""用 edge-tts 合成 mp3 到指定文件（只合成，不播放）。

宿主调用：python synth_edge.py --text "..." --out x.mp3 [--voice ...] [--rate 0] [--pitch 0]
退出码：0 成功；非 0 失败（stderr 给原因）。
"""
import argparse
import asyncio
import os
import sys


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--text", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--voice", default="zh-CN-XiaoxiaoNeural")
    parser.add_argument("--rate", type=int, default=0)
    parser.add_argument("--pitch", type=int, default=0)
    args = parser.parse_args()

    import edge_tts

    rate = f"{args.rate * 10:+d}%"
    pitch = f"{args.pitch:+d}Hz"

    async def run():
        communicate = edge_tts.Communicate(args.text, args.voice, rate=rate, pitch=pitch)
        await communicate.save(args.out)

    try:
        asyncio.run(run())
        if not os.path.exists(args.out) or os.path.getsize(args.out) == 0:
            print("empty-audio", file=sys.stderr)
            return 2
        return 0
    except Exception as error:  # noqa: BLE001
        print(f"{type(error).__name__}: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
