# -*- coding: utf-8 -*-
"""六识 · 身识（手）：点、打字、按键、聚焦窗口。

只做四件事，够用就行：坐标点击、输入文字、组合键、把窗口提到前台。
文字走剪贴板，中文不会乱码；点之前先把窗口提到前面，避免点到别处。
"""
import argparse
import ctypes
import sys
import time

import win32api
import win32clipboard
import win32con
import win32gui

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


def focus(hwnd):
    try:
        win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
    except Exception:  # noqa: BLE001
        pass
    try:
        win32gui.SetForegroundWindow(hwnd)
    except Exception:  # noqa: BLE001
        # 有些前台窗口不允许直接抢，退一步：先最小化再还原
        try:
            win32gui.ShowWindow(hwnd, win32con.SW_MINIMIZE)
            time.sleep(0.1)
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
            win32gui.SetForegroundWindow(hwnd)
        except Exception:  # noqa: BLE001
            pass
    time.sleep(0.15)


def click(x, y, double=False):
    ctypes.windll.user32.SetCursorPos(int(x), int(y))
    time.sleep(0.05)
    for _ in range(2 if double else 1):
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        time.sleep(0.02)
        win32api.mouse_event(win32con.MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
        time.sleep(0.06)


def type_text(text):
    # 走剪贴板：中文、引号、换行都不会被键盘布局吃掉
    win32clipboard.OpenClipboard()
    try:
        win32clipboard.EmptyClipboard()
        win32clipboard.SetClipboardData(win32clipboard.CF_UNICODETEXT, text)
    finally:
        win32clipboard.CloseClipboard()
    time.sleep(0.05)
    win32api.keybd_event(win32con.VK_CONTROL, 0, 0, 0)
    win32api.keybd_event(ord("V"), 0, 0, 0)
    time.sleep(0.03)
    win32api.keybd_event(ord("V"), 0, win32con.KEYEVENTF_KEYUP, 0)
    win32api.keybd_event(win32con.VK_CONTROL, 0, win32con.KEYEVENTF_KEYUP, 0)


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
    for code in codes:
        win32api.keybd_event(code, 0, 0, 0)
        time.sleep(0.02)
    for code in reversed(codes):
        win32api.keybd_event(code, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.02)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["click", "type", "key", "focus"])
    ap.add_argument("--x", type=int)
    ap.add_argument("--y", type=int)
    ap.add_argument("--hwnd", type=int)
    ap.add_argument("--text", default="")
    ap.add_argument("--key", default="")
    ap.add_argument("--double", action="store_true")
    args = ap.parse_args()

    if args.hwnd:
        focus(args.hwnd)
    if args.action == "click":
        if args.x is None or args.y is None:
            raise SystemExit("click 需要 --x/--y")
        click(args.x, args.y, args.double)
        print("clicked %d,%d" % (args.x, args.y))
    elif args.action == "type":
        type_text(args.text)
        print("typed %d chars" % len(args.text))
    elif args.action == "key":
        key_combo(args.key)
        print("key %s" % args.key)
    else:
        print("focused %s" % args.hwnd)


if __name__ == "__main__":
    main()