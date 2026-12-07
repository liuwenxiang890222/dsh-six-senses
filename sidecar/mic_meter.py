"""麦克风电平表：实时打印输入电平，用来排查「麦到底有没有信号」。

双击 mic-meter.cmd 运行。看两件事：
1. 电平条动不动——不动就是没信号（没插好/被静音/选错设备）；
2. 顶上的设备名对不对——不对说明默认输入设备选错了。
"""
import sys
import time

import numpy as np
import sounddevice as sd


def bar(level: float, width: int = 28) -> str:
    n = int(round(min(1.0, level) * width))
    return "█" * n + "·" * (width - n)


def main() -> int:
    try:
        info = sd.query_devices(kind="input")
    except Exception as error:  # noqa: BLE001
        print("没有可用的输入设备：", error)
        return 1

    rate = int(info["default_samplerate"]) or 16000
    print("设备：", info["name"])
    print("采样率：", rate, "  （Ctrl+C 退出）")
    print()

    block = max(256, rate // 10)  # 0.1 秒一块
    peak_seen = 0.0
    try:
        with sd.InputStream(samplerate=rate, channels=1, dtype="float32", blocksize=block) as stream:
            while True:
                data, _ = stream.read(block)
                samples = np.nan_to_num(data.reshape(-1), nan=0.0, posinf=0.0, neginf=0.0)
                level = float(np.max(np.abs(samples)))
                peak_seen = max(peak_seen, level)
                sys.stdout.write("\r%s  %6.4f  峰值 %6.4f" % (bar(level), level, peak_seen))
                sys.stdout.flush()
    except KeyboardInterrupt:
        print("\n\n本次最高电平：%.4f" % peak_seen)
        return 0
    except Exception as error:  # noqa: BLE001
        print("\n打开麦克风失败：", error)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
