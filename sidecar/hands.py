# -*- coding: utf-8 -*-
"""六识 · 身识（手）：底层模拟键盘鼠标。

- 鼠标：带缓动/轻微弧线的移动轨迹 + SendInput 点击、右键、滚轮、拖拽。
- 键盘：SendInput 组合键；type 走剪贴板 + SendInput Ctrl+V（中文不乱码）。
- focus：提窗口并验证确实到前台。
SendInput 是系统级合成输入，比 UIA/窗口消息更底层；仍受 UIPI 限制（非提权进程管不了管理员窗口）。
"""
import argparse
import ctypes
import math
import random
import time
from ctypes import wintypes

import win32api
import win32clipboard
import win32con
import win32gui
import win32process

# 和眼识侧车同一套物理像素坐标（眼识已设 per-monitor DPI aware）
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:  # noqa: BLE001
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:  # noqa: BLE001
        pass


# ─── SendInput 结构 ───────────────────────────────────────────────────────
ULONG_PTR = ctypes.c_size_t
INPUT_MOUSE = 0
INPUT_KEYBOARD = 1

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD), ("wParamH", wintypes.WORD)]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _anonymous_ = ("u",)
    _fields_ = [("type", wintypes.DWORD), ("u", _INPUTUNION)]


_SEND_INPUT = ctypes.windll.user32.SendInput
_SEND_INPUT.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
_SEND_INPUT.restype = wintypes.UINT


def _send(inputs):
    if not inputs:
        return
    arr = (INPUT * len(inputs))(*inputs)
    sent = _SEND_INPUT(len(inputs), arr, ctypes.sizeof(INPUT))
    if sent != len(inputs):
        raise OSError(ctypes.get_last_error(), f"SendInput sent {sent}/{len(inputs)}")


def _mouse_input(flags, dx=0, dy=0, data=0):
    return INPUT(type=INPUT_MOUSE, u=_INPUTUNION(mi=MOUSEINPUT(dx, dy, data & 0xFFFFFFFF, flags, 0, 0)))


def _key_input(vk, up=False):
    return INPUT(type=INPUT_KEYBOARD, u=_INPUTUNION(ki=KEYBDINPUT(vk, 0, KEYEVENTF_KEYUP if up else 0, 0, 0)))


def _unicode_input(code, up=False):
    return INPUT(type=INPUT_KEYBOARD, u=_INPUTUNION(ki=KEYBDINPUT(0, code, KEYEVENTF_UNICODE | (KEYEVENTF_KEYUP if up else 0), 0, 0)))


# ─── 鼠标轨迹 ─────────────────────────────────────────────────────────────
def _ease(t):
    return t * t * (3 - 2 * t)


def move_path(x, y, steps=None):
    """从当前光标走一条人体感的二次贝塞尔轨迹到 (x,y)，返回实际步数。"""
    x, y = int(round(x)), int(round(y))
    sx, sy = win32api.GetCursorPos()
    dist = math.hypot(x - sx, y - sy)
    if dist < 3:
        win32api.SetCursorPos((x, y))
        return 0
    if steps is None:
        steps = max(6, min(80, int(dist / 14) + 4))
    # 两次 control point，方向大致垂直、朝同一侧，给一条轻微弧线
    dx, dy = x - sx, y - sy
    px, py = -dy / dist, dx / dist
    bend = random.uniform(0.12, 0.22) * min(120, max(12, dist * 0.08)) * random.choice((-1, 1))
    c1x, c1y = sx + dx * 0.33 + px * bend, sy + dy * 0.33 + py * bend
    c2x, c2y = sx + dx * 0.67 - px * bend * 0.6, sy + dy * 0.67 - py * bend * 0.6
    for i in range(1, steps + 1):
        t = _ease(i / steps)
        a, b, c, d = (1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t ** 2, t ** 3
        nx = a * sx + b * c1x + c * c2x + d * x
        ny = a * sy + b * c1y + c * c2y + d * y
        if i < steps:
            nx += random.uniform(-0.5, 0.5)
            ny += random.uniform(-0.5, 0.5)
        win32api.SetCursorPos((int(round(nx)), int(round(ny))))
        time.sleep(random.uniform(0.004, 0.011))
    win32api.SetCursorPos((x, y))
    time.sleep(0.06)
    return steps


def _button_flags(button):
    if button == "right":
        return MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP
    if button == "middle":
        return MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP
    return MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP


def click(x, y, double=False, button="left", smooth=True):
    if smooth:
        move_path(x, y)
    else:
        win32api.SetCursorPos((int(x), int(y)))
        time.sleep(0.05)
    down, up = _button_flags(button)
    for _ in range(2 if double else 1):
        _send([_mouse_input(down)])
        time.sleep(0.025)
        _send([_mouse_input(up)])
        time.sleep(0.07)


def drag(x, y, to_x, to_y):
    move_path(x, y)
    time.sleep(0.08)
    _send([_mouse_input(MOUSEEVENTF_LEFTDOWN)])
    try:
        time.sleep(0.1)
        move_path(to_x, to_y)
        time.sleep(0.12)
    finally:
        _send([_mouse_input(MOUSEEVENTF_LEFTUP)])


def scroll(delta, x=None, y=None):
    """delta 是滚轮格数（正=上滚），每格 120。"""
    if x is not None and y is not None:
        move_path(x, y)
        time.sleep(0.05)
    n = int(delta)
    if not n:
        return
    for _ in range(abs(n)):
        _send([_mouse_input(MOUSEEVENTF_WHEEL, data=120 if n > 0 else -120)])
        time.sleep(0.035)


# ─── 键盘 ────────────────────────────────────────────────────────────────
VK = {
    "ctrl": win32con.VK_CONTROL, "control": win32con.VK_CONTROL,
    "alt": win32con.VK_MENU, "shift": win32con.VK_SHIFT, "win": win32con.VK_LWIN,
    "enter": win32con.VK_RETURN, "return": win32con.VK_RETURN,
    "tab": win32con.VK_TAB, "esc": win32con.VK_ESCAPE, "escape": win32con.VK_ESCAPE,
    "space": win32con.VK_SPACE, "backspace": win32con.VK_BACK, "delete": win32con.VK_DELETE,
    "up": win32con.VK_UP, "down": win32con.VK_DOWN, "left": win32con.VK_LEFT, "right": win32con.VK_RIGHT,
    "home": win32con.VK_HOME, "end": win32con.VK_END, "pageup": win32con.VK_PRIOR, "pagedown": win32con.VK_NEXT,
}
for i in range(1, 13):
    VK["f%d" % i] = win32con.VK_F1 + i - 1


def key_combo(combo):
    parts = [p.strip().lower() for p in combo.replace("+", " ").split() if p.strip()]
    if not parts:
        raise SystemExit("没有按键")
    codes = []
    for part in parts:
        if part in VK:
            codes.append(VK[part])
        elif len(part) == 1:
            codes.append(ord(part.upper()))
        else:
            raise SystemExit("不认识的按键: %s" % part)
    try:
        for code in codes:
            _send([_key_input(code)])
            time.sleep(0.02)
    finally:
        for code in reversed(codes):
            _send([_key_input(code, up=True)])
            time.sleep(0.02)


def type_unicode(text):
    for ch in text:
        if ch == "\n":
            _send([_key_input(win32con.VK_RETURN)]); _send([_key_input(win32con.VK_RETURN, True)])
        elif ch == "\t":
            _send([_key_input(win32con.VK_TAB)]); _send([_key_input(win32con.VK_TAB, True)])
        else:
            raw = ch.encode("utf-16-le")
            for i in range(0, len(raw), 2):
                code = int.from_bytes(raw[i:i + 2], "little")
                _send([_unicode_input(code)]); _send([_unicode_input(code, up=True)])
        time.sleep(0.003)


def type_text(text):
    # 剪贴板 + SendInput Ctrl+V 对大段中文最省事；剪贴板被占时退回 Unicode 逐字
    try:
        win32clipboard.OpenClipboard()
        try:
            win32clipboard.EmptyClipboard()
            win32clipboard.SetClipboardData(win32clipboard.CF_UNICODETEXT, text)
        finally:
            win32clipboard.CloseClipboard()
        time.sleep(0.05)
        key_combo("ctrl v")
        return "clipboard"
    except Exception:  # noqa: BLE001
        type_unicode(text)
        return "unicode"


def focus(hwnd):
    if not hwnd or not win32gui.IsWindow(hwnd):
        raise SystemExit("focus 需要一个存在的窗口 hwnd")
    try:
        win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
    except Exception:  # noqa: BLE001
        pass
    try:
        win32gui.SetForegroundWindow(hwnd)
    except Exception:  # noqa: BLE001
        try:
            win32gui.ShowWindow(hwnd, win32con.SW_MINIMIZE)
            time.sleep(0.1)
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
            win32gui.SetForegroundWindow(hwnd)
        except Exception:  # noqa: BLE001
            pass
    if win32gui.GetForegroundWindow() != hwnd:
        # SetForegroundWindow 会被前台锁拦住：挂一下当前前台线程的输入队列再试
        attached = False
        try:
            fg = win32gui.GetForegroundWindow()
            fg_tid = win32process.GetWindowThreadProcessId(fg)[0] if fg else 0
            cur_tid = ctypes.windll.kernel32.GetCurrentThreadId()
            if fg_tid:
                win32process.AttachThreadInput(cur_tid, fg_tid, True)
                attached = True
            win32gui.SetForegroundWindow(hwnd)
        except Exception:  # noqa: BLE001
            pass
        finally:
            if attached:
                try:
                    win32process.AttachThreadInput(cur_tid, fg_tid, False)
                except Exception:  # noqa: BLE001
                    pass
    time.sleep(0.15)
    if win32gui.GetForegroundWindow() != hwnd:
        raise SystemExit("没能把窗口提到前台（可能被前台锁拦住）")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["click", "rightclick", "type", "key", "focus", "scroll", "drag", "move"])
    ap.add_argument("--x", type=int)
    ap.add_argument("--y", type=int)
    ap.add_argument("--to-x", type=int)
    ap.add_argument("--to-y", type=int)
    ap.add_argument("--hwnd", type=int)
    ap.add_argument("--text", default="")
    ap.add_argument("--key", default="")
    ap.add_argument("--delta", type=int, default=0)
    ap.add_argument("--button", default="left", choices=["left", "right", "middle"])
    ap.add_argument("--double", action="store_true")
    ap.add_argument("--teleport", action="store_true", help="跳过轨迹（不推荐）")
    args = ap.parse_args()

    if args.hwnd:
        focus(args.hwnd)

    if args.action in ("click", "rightclick"):
        if args.x is None or args.y is None:
            raise SystemExit("click 需要 --x/--y")
        button = "right" if args.action == "rightclick" else args.button
        click(args.x, args.y, args.double, button, smooth=not args.teleport)
        print("clicked %d,%d button=%s" % (args.x, args.y, button))
    elif args.action == "type":
        how = type_text(args.text)
        print("typed %d chars via %s" % (len(args.text), how))
    elif args.action == "key":
        key_combo(args.key)
        print("key %s" % args.key)
    elif args.action == "scroll":
        scroll(args.delta, args.x, args.y)
        print("scrolled %d" % args.delta)
    elif args.action == "drag":
        if None in (args.x, args.y, args.to_x, args.to_y):
            raise SystemExit("drag 需要 --x/--y/--to-x/--to-y")
        drag(args.x, args.y, args.to_x, args.to_y)
        print("dragged %d,%d -> %d,%d" % (args.x, args.y, args.to_x, args.to_y))
    elif args.action == "move":
        steps = move_path(args.x, args.y, steps=None) if args.x is not None and args.y is not None else 0
        print("moved to %s,%s steps=%d" % (args.x, args.y, steps))
    else:
        print("focused %s" % args.hwnd)


if __name__ == "__main__":
    main()
