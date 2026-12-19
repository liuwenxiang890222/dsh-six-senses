#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""六识 · 眼识侧车。

职责：把「屏幕上的东西」变成文字/数值，只读、本地、零模型。
- 采集：显示器 / 窗口 / 文件 / 剪贴板
- 表示：Windows.Media.Ocr 读字、像素采样读数
- 输出：统一归一化坐标（0–1），让查询层不依赖具体分辨率

只监听 127.0.0.1，不写屏幕、不碰进程内存。
"""
import asyncio
import ctypes
import difflib
import json
import os
import re
import sys
import time
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get('SIX_SENSES_EYE_PORT', '7350'))
SHOT_DIR = os.path.join(os.environ.get('USERPROFILE', os.path.expanduser('~')),
                        '.dsh', 'plugin-data', 'dsh-six-senses', 'shots')
STARTED_AT = time.time()

# 抓屏前先把进程标成 per-monitor DPI aware，否则 4K/缩放屏上坐标会偏
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass

import win32gui
import win32ui
import win32con
import win32api
import win32process
from PIL import Image, ImageGrab, ImageStat

_OCR = {'engine': None, 'error': None, 'langs': None}


def ocr_engine():
    """OCR 引擎只建一次。拿不到就返回 None，由上层如实报错，不假装能看。"""
    if _OCR['engine'] is not None or _OCR['error'] is not None:
        return _OCR['engine']
    try:
        from winrt.windows.media.ocr import OcrEngine
        engine = OcrEngine.try_create_from_user_profile_languages()
        if engine is None:
            _OCR['error'] = '系统没有可用的 OCR 语言包（需要中文语言包）'
        else:
            _OCR['engine'] = engine
    except Exception as exc:  # noqa: BLE001
        _OCR['error'] = f'OCR 不可用：{exc}'
    return _OCR['engine']


def monitors():
    """按 Windows 枚举顺序返回显示器，1-based 对用户。"""
    found = []
    for hmon, _hdc, rect in win32api.EnumDisplayMonitors():
        try:
            info = win32api.GetMonitorInfo(hmon)
        except Exception:
            info = {}
        found.append({
            'index': len(found) + 1,
            'rect': list(rect),
            'work': list(info.get('Work', rect)),
            'primary': bool(info.get('Flags', 0) & 1),
            'device': info.get('Device', ''),
        })
    return found


def _process_name(pid):
    try:
        import psutil
        return psutil.Process(pid).name()
    except Exception:
        return ''


def list_windows(query=''):
    """可见的顶层窗口。标题匹配用不区分大小写的子串。"""
    q = (query or '').strip().lower()
    out = []
    try:
        foreground = win32gui.GetForegroundWindow()
    except Exception:  # noqa: BLE001
        foreground = 0

    def cb(hwnd, _):
        try:
            if not win32gui.IsWindowVisible(hwnd):
                return True
            title = win32gui.GetWindowText(hwnd)
            if not title:
                return True
            if q and q not in title.lower():
                return True
            # 跳过后台/隐藏的 UWP 幽灵窗口
            try:
                cloaked = ctypes.c_int(0)
                ctypes.windll.dwmapi.DwmGetWindowAttribute(
                    hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked))
                if cloaked.value:
                    return True
            except Exception:
                pass
            ex = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
            if ex & win32con.WS_EX_TOOLWINDOW:
                return True
            rect = win32gui.GetWindowRect(hwnd)
            if rect[2] <= rect[0] or rect[3] <= rect[1]:
                return True
            _, pid = win32process.GetWindowThreadProcessId(hwnd)
            out.append({
                'hwnd': hwnd,
                'title': title,
                'rect': list(rect),
                'x': rect[0], 'y': rect[1],
                'w': rect[2] - rect[0], 'h': rect[3] - rect[1],
                'minimized': bool(win32gui.IsIconic(hwnd)),
                'foreground': hwnd == foreground,
                'pid': pid,
                'process': _process_name(pid),
            })
        except Exception:
            pass
        return True

    win32gui.EnumWindows(cb, None)
    return out


def _find_window(name):
    """name 可以是 hwnd（数字或 0x 开头），也可以是标题片段。"""
    if isinstance(name, int):
        return name
    text = str(name or '').strip()
    if not text:
        raise ValueError('window 需要 hwnd 或标题片段')
    try:
        if text.lower().startswith('0x'):
            return int(text, 16)
        if text.isdigit():
            return int(text)
    except Exception:
        pass
    wins = list_windows(text)
    if not wins:
        raise ValueError(f'找不到标题含「{text}」的可见窗口')
    # 优先前台那个，其次标题最短的（通常更精确）
    fg = win32gui.GetForegroundWindow()
    for w in wins:
        if w['hwnd'] == fg:
            return w['hwnd']
    wins.sort(key=lambda w: len(w['title']))
    return wins[0]['hwnd']


def grab_rect(x, y, w, h):
    hwnd = win32gui.GetDesktopWindow()
    hdc = win32gui.GetWindowDC(hwnd)
    src = win32ui.CreateDCFromHandle(hdc)
    mem = src.CreateCompatibleDC()
    bmp = win32ui.CreateBitmap()
    try:
        bmp.CreateCompatibleBitmap(src, w, h)
        mem.SelectObject(bmp)
        mem.BitBlt((0, 0), (w, h), src, (x, y), win32con.SRCCOPY)
        info = bmp.GetInfo()
        bits = bmp.GetBitmapBits(True)
        img = Image.frombuffer('RGB', (info['bmWidth'], info['bmHeight']), bits,
                               'raw', 'BGRX', 0, 1)
        return img.copy()
    finally:
        win32gui.DeleteObject(bmp.GetHandle())
        mem.DeleteDC()
        src.DeleteDC()
        win32gui.ReleaseDC(hwnd, hdc)


def grab_window(hwnd):
    """先 PrintWindow（能抓被遮住的经典窗口），黑屏再退回屏幕裁切。"""
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    w, h = right - left, bottom - top
    if w <= 0 or h <= 0:
        raise ValueError('窗口大小是 0（可能已最小化）')
    captured = None
    try:
        hdc = win32gui.GetWindowDC(hwnd)
        src = win32ui.CreateDCFromHandle(hdc)
        mem = src.CreateCompatibleDC()
        bmp = win32ui.CreateBitmap()
        try:
            bmp.CreateCompatibleBitmap(src, w, h)
            mem.SelectObject(bmp)
            ok = ctypes.windll.user32.PrintWindow(hwnd, mem.GetSafeHdc(), 2)
            info = bmp.GetInfo()
            bits = bmp.GetBitmapBits(True)
            img = Image.frombuffer('RGB', (info['bmWidth'], info['bmHeight']), bits,
                                   'raw', 'BGRX', 0, 1).copy()
            if ok and img.convert('L').getextrema()[1] > 0:
                captured = img
        finally:
            win32gui.DeleteObject(bmp.GetHandle())
            mem.DeleteDC()
            src.DeleteDC()
            win32gui.ReleaseDC(hwnd, hdc)
    except Exception:
        captured = None

    if captured is not None:
        return captured, 'printwindow'

    # GPU 窗口（Electron/D3D）PrintWindow 是全黑，只能从屏幕裁。
    # 代价：窗口必须可见、没被完全遮住。
    if win32gui.IsIconic(hwnd):
        raise ValueError('窗口已最小化，抓不到；请先恢复窗口')
    sx, sy = left, top
    vx = win32api.GetSystemMetrics(76)
    vy = win32api.GetSystemMetrics(77)
    vw = win32api.GetSystemMetrics(78)
    vh = win32api.GetSystemMetrics(79)
    cx, cy = max(sx, vx), max(sy, vy)
    cw = min(sx + w, vx + vw) - cx
    ch = min(sy + h, vy + vh) - cy
    if cw <= 0 or ch <= 0:
        raise ValueError('窗口完全在屏幕外，抓不到')
    img = grab_rect(cx, cy, cw, ch)
    if img.size != (w, h):
        padded = Image.new('RGB', (w, h), (0, 0, 0))
        padded.paste(img, (cx - sx, cy - sy))
        img = padded
    return img, 'screen-crop'


def resolve_source(source):
    """source → (PIL.Image, 描述, 像素矩形)。坐标系一律用绝对像素，出口再归一化。"""
    text = str(source or 'screen').strip()
    lower = text.lower()
    if lower in ('screen', 'display:0', 'all'):
        vx = win32api.GetSystemMetrics(76)
        vy = win32api.GetSystemMetrics(77)
        vw = win32api.GetSystemMetrics(78)
        vh = win32api.GetSystemMetrics(79)
        return grab_rect(vx, vy, vw, vh), {'kind': 'screen', 'rect': [vx, vy, vw, vh]}, 'screen'
    if lower.startswith('display:'):
        try:
            idx = int(lower.split(':', 1)[1])
        except Exception:
            raise ValueError('display 后面要跟显示器序号，比如 display:1')
        mons = monitors()
        if not (1 <= idx <= len(mons)):
            raise ValueError(f'没有第 {idx} 块屏（共 {len(mons)} 块）')
        x, y, x2, y2 = mons[idx - 1]['rect']
        return grab_rect(x, y, x2 - x, y2 - y), {'kind': 'display', 'index': idx, 'rect': [x, y, x2 - x, y2 - y]}, f'display:{idx}'
    if lower.startswith('window:'):
        hwnd = _find_window(text.split(':', 1)[1])
        img, how = grab_window(hwnd)
        rect = list(win32gui.GetWindowRect(hwnd))
        title = win32gui.GetWindowText(hwnd)
        return img, {'kind': 'window', 'hwnd': hwnd, 'title': title,
                     'rect': rect, 'capture': how}, f'window:{hwnd}'
    if lower.startswith('file:'):
        path = text.split(':', 1)[1].strip().strip('"')
        img = Image.open(path)
        img.load()
        return img.convert('RGB'), {'kind': 'file', 'path': path}, text
    if lower in ('clipboard', 'clip'):
        data = ImageGrab.grabclipboard()
        if isinstance(data, Image.Image):
            return data.convert('RGB'), {'kind': 'clipboard'}, 'clipboard'
        if isinstance(data, list) and data:
            img = Image.open(data[0])
            img.load()
            return img.convert('RGB'), {'kind': 'clipboard', 'file': data[0]}, 'clipboard'
        raise ValueError('剪贴板里没有图片')
    raise ValueError(f'不认识的 source：{text}（可用 screen / display:1 / window:标题 / file:路径 / clipboard）')


def crop_region(img, region, unit='norm'):
    """region = {x,y,w,h}；默认归一化 0–1，unit=px 时按像素。返回 (crop, 像素矩形)。"""
    if not region:
        return img, [0, 0, img.width, img.height]
    x = float(region.get('x', 0))
    y = float(region.get('y', 0))
    w = float(region.get('w', 1))
    h = float(region.get('h', 1))
    if unit == 'px':
        x1, y1 = int(x), int(y)
        x2, y2 = x1 + int(w), y1 + int(h)
    else:
        x1, y1 = int(round(x * img.width)), int(round(y * img.height))
        x2, y2 = x1 + int(round(w * img.width)), y1 + int(round(h * img.height))
    # 负起点/越界：两侧都夹到画面内，宽度跟着缩，不能只夹起点不改右边界
    px = max(0, min(img.width - 1, x1))
    py = max(0, min(img.height - 1, y1))
    pw = max(1, min(img.width, x2) - px)
    ph = max(1, min(img.height, y2) - py)
    return img.crop((px, py, px + pw, py + ph)), [px, py, pw, ph]


_CJK = r'\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef'


def clean_text(text):
    """Windows OCR 会在每个汉字之间塞空格；中文之间去掉，英文单词之间保留。"""
    text = re.sub(rf'(?<=[{_CJK}])[ \t]+(?=[{_CJK}])', '', text)
    text = re.sub(r'[ \t]{2,}', ' ', text)
    return text.strip()


async def _await_ocr(engine, bitmap):
    """winrt 的 recognize_async 返回 IAsyncOperation，得 await 它，不能直接丢给 asyncio.run。"""
    return await engine.recognize_async(bitmap)


def ocr_image(img):
    """返回 (行列表, 引擎耗时秒)。行框是相对 img 的归一化坐标。"""
    from winrt.windows.media.ocr import OcrEngine  # noqa: F401
    from winrt.windows.graphics.imaging import SoftwareBitmap, BitmapPixelFormat, BitmapAlphaMode
    from winrt.windows.storage.streams import DataWriter

    engine = ocr_engine()
    if engine is None:
        raise RuntimeError(_OCR['error'] or 'OCR 不可用')
    # 灰度对文字 OCR 更友好（实测 2x 灰度把「手能打字」读对，2x 彩色读成「手自了字」）。
    # 另外 Windows OCR 有 max_image_dimension 上限，超过会直接失败；先在 OCR 前压回。
    if img.mode != 'L':
        img = img.convert('L')
    max_side = int(getattr(OcrEngine, 'max_image_dimension', 10000) or 10000)
    if img.width > max_side or img.height > max_side:
        ratio = min(max_side / img.width, max_side / img.height)
        img = img.resize((max(1, int(img.width * ratio)), max(1, int(img.height * ratio))), Image.LANCZOS)
    writer = DataWriter()
    writer.write_bytes(img.convert('RGBA').tobytes())
    ibuf = writer.detach_buffer()
    sb = SoftwareBitmap.create_copy_from_buffer(
        ibuf, BitmapPixelFormat.RGBA8, img.width, img.height, BitmapAlphaMode.PREMULTIPLIED)
    t0 = time.perf_counter()
    result = asyncio.run(_await_ocr(engine, sb))
    took = time.perf_counter() - t0
    lines = []
    for line in result.lines:
        text = clean_text(line.text)
        if not text:
            continue
        words = list(line.words)
        if words:
            x0 = min(w.bounding_rect.x for w in words)
            y0 = min(w.bounding_rect.y for w in words)
            x1 = max(w.bounding_rect.x + w.bounding_rect.width for w in words)
            y1 = max(w.bounding_rect.y + w.bounding_rect.height for w in words)
        else:
            x0 = y0 = 0
            x1, y1 = img.width, img.height
        lines.append({
            'text': text,
            'x': round(x0 / img.width, 4), 'y': round(y0 / img.height, 4),
            'w': round((x1 - x0) / img.width, 4), 'h': round((y1 - y0) / img.height, 4),
        })
    return lines, took


def read_source(body):
    source = body.get('source', 'screen')
    region = body.get('region')
    unit = body.get('unit', 'norm')
    scale = float(body.get('scale', 2) or 1)
    scale = max(1.0, min(3.0, scale))
    t0 = time.perf_counter()
    img, desc, name = resolve_source(source)
    t1 = time.perf_counter()
    crop, rect = crop_region(img, region, unit)
    base_crop = crop
    if scale != 1.0:
        crop = crop.resize((int(crop.width * scale), int(crop.height * scale)), Image.LANCZOS)
    lines, ocr_took = ocr_image(crop)
    text = '\n'.join(line['text'] for line in lines)
    consensus = None
    if body.get('consensus') is True:
        # Windows OCR 没有置信度：换个缩放再读一遍，用两次文本的相似度当 agreement 信号。
        alt_scale = 3.0 if abs(scale - 2.0) < 0.01 else 2.0
        alt = base_crop
        if alt_scale != 1.0:
            alt = alt.resize((int(alt.width * alt_scale), int(alt.height * alt_scale)), Image.LANCZOS)
        alt_lines, _ = ocr_image(alt)
        alt_text = '\n'.join(line['text'] for line in alt_lines)
        norm = lambda s: re.sub(r'[\s\W_]+', '', s, flags=re.UNICODE)
        sim = difflib.SequenceMatcher(None, norm(text), norm(alt_text)).ratio()
        consensus = {
            'alt_scale': alt_scale,
            'similarity': round(sim, 3),
            'alt_text': alt_text,
            'alt_chars': len(alt_text),
        }
    took = time.perf_counter() - t0
    result = {
        'ok': True,
        'source': desc,
        'source_name': name,
        'rect': rect,               # 相对来源的像素框
        'size': [crop.width, crop.height],
        'text': text,
        'lines': lines,
        'chars': len(text),
        'ms': {'capture': round((t1 - t0) * 1000, 1), 'ocr': round(ocr_took * 1000, 1),
               'total': round(took * 1000, 1)},
        'scale': scale,
    }
    if consensus is not None:
        result['consensus'] = consensus
    return result


def find_source(body):
    """在来源里找一段文字，返回它在来源里的归一化框（可直接拿去点）。"""
    source = body.get('source', 'screen')
    region = body.get('region')
    unit = body.get('unit', 'norm')
    query = str(body.get('text') or '').strip()
    if not query:
        raise ValueError('text 不能为空')
    t0 = time.perf_counter()
    img, desc, name = resolve_source(source)
    crop, rect = crop_region(img, region, unit)
    scale = max(1.0, min(3.0, float(body.get('scale') or 1)))
    base_w, base_h = crop.width, crop.height   # 换算用原始尺寸，别用放大后的
    if scale != 1.0:
        crop = crop.resize((int(crop.width * scale), int(crop.height * scale)), Image.LANCZOS)
    lines, ocr_took = ocr_image(crop)
    q = re.sub(r'\s+', '', query)
    hit = None
    for line in lines:
        flat = re.sub(r'\s+', '', line['text'])
        if query in line['text'] or (q and q in flat):
            hit = dict(line)
            break
    # 区域裁过的话，把框换算回来源坐标
    if hit and region:
        ox, oy = rect[0] / img.width, rect[1] / img.height
        rr, rh = base_w / img.width, base_h / img.height
        hit['x'], hit['y'] = ox + hit['x'] * rr, oy + hit['y'] * rh
        hit['w'], hit['h'] = hit['w'] * rr, hit['h'] * rh
    return {
        'ok': True,
        'found': hit is not None,
        'query': query,
        'line': hit,
        'source_name': name,
        'lines_scanned': len(lines),
        'ms': round((time.perf_counter() - t0) * 1000, 1),
    }


def capture_source(body):
    source = body.get('source', 'screen')
    region = body.get('region')
    unit = body.get('unit', 'norm')
    img, desc, name = resolve_source(source)
    crop, rect = crop_region(img, region, unit)
    os.makedirs(SHOT_DIR, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    out = os.path.join(SHOT_DIR, f'eye-{stamp}-{int(time.time() * 1000) % 1000:03d}.png')
    crop.save(out, 'PNG')
    return {
        'ok': True,
        'path': out,
        'source': desc,
        'source_name': name,
        'rect': rect,
        'size': [crop.width, crop.height],
        'bytes': os.path.getsize(out),
    }


def _hex(rgb):
    return '#%02x%02x%02x' % (int(rgb[0]), int(rgb[1]), int(rgb[2]))


def state_source(body):
    source = body.get('source', 'screen')
    region = body.get('region')
    unit = body.get('unit', 'norm')
    t0 = time.perf_counter()
    img, desc, name = resolve_source(source)
    crop, rect = crop_region(img, region, unit)
    small = crop.convert('RGB')
    stat = ImageStat.Stat(small)
    mean = tuple(stat.mean)
    luma_stat = ImageStat.Stat(small.convert('L'))
    luma_min, luma_max = luma_stat.extrema[0]
    luma_mean = luma_stat.mean[0]
    luma_std = luma_stat.stddev[0]
    colors = {}
    thumb = small.resize((min(128, small.width), min(128, small.height)), Image.Resampling.NEAREST)
    for c in thumb.getdata():
        key = (c[0] // 16 * 16, c[1] // 16 * 16, c[2] // 16 * 16)
        colors[key] = colors.get(key, 0) + 1
    top = sorted(colors.items(), key=lambda kv: -kv[1])[:3]
    total = sum(colors.values()) or 1
    points = []
    for p in (body.get('points') or []):
        try:
            px_x = int(round(float(p.get('x', 0)) * crop.width))
            px_y = int(round(float(p.get('y', 0)) * crop.height))
            px_x = max(0, min(crop.width - 1, px_x))
            px_y = max(0, min(crop.height - 1, px_y))
            color = crop.getpixel((px_x, px_y))
            points.append({'x': round(px_x / crop.width, 4), 'y': round(px_y / crop.height, 4),
                           'hex': _hex(color)})
        except Exception:
            continue
    return {
        'ok': True,
        'source': desc,
        'source_name': name,
        'rect': rect,
        'size': [crop.width, crop.height],
        'mean': _hex(mean),
        'luma': {'min': round(luma_min, 1), 'max': round(luma_max, 1),
                 'mean': round(luma_mean, 1), 'std': round(luma_std, 1)},
        'contrast': round(luma_max - luma_min, 1),
        'colors': [{'hex': _hex(k), 'share': round(v / total, 3)} for k, v in top],
        'points': points,
        'ms': round((time.perf_counter() - t0) * 1000, 1),
    }


# ─── 屏幕流：常驻抓帧 + 只在变了的地方花 OCR ──────────────────────────────
# 设计要点：抓帧免费、帧差免费，OCR 只在变化的块上做一次。
# 不做 30 帧，2–5 帧就够——要的是"变了没"，不是流畅。

SIG_W, SIG_H = 64, 36     # 缩略签名，用来比帧
SIG_THRESHOLD = 18        # 每个格子平均灰度差超过这个算变了
SIG_MIN_CELLS = 12        # 至少这么多格同时变，才算一次变化（防气泡/光标抖动）

_WATCH = {
    'thread': None, 'stop': None, 'source': 'screen', 'fps': 5,
    'frame': None, 'source_name': None, 'pending': [], 'changes': 0,
    'last_change': 0.0, 'error': None, 'generation': 0,
}


def _signature(img):
    small = img.convert('L').resize((SIG_W, SIG_H), Image.BILINEAR)
    return list(small.getdata())


def _diff_rects(prev, cur):
    if not prev or len(prev) != len(cur):
        return []
    xs, ys = [], []
    for i, (a, b) in enumerate(zip(prev, cur)):
        if abs(a - b) > SIG_THRESHOLD:
            xs.append(i % SIG_W)
            ys.append(i // SIG_W)
    if len(xs) < SIG_MIN_CELLS:
        return []
    x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
    pad = 1
    return [{
        'x': max(0.0, (x0 - pad) / SIG_W), 'y': max(0.0, (y0 - pad) / SIG_H),
        'w': min(1.0, (x1 - x0 + 1 + 2 * pad) / SIG_W),
        'h': min(1.0, (y1 - y0 + 1 + 2 * pad) / SIG_H),
    }]


def watch_stop(_body=None):
    stop = _WATCH.get('stop')
    thread = _WATCH.get('thread')
    if stop is not None:
        stop.set()
    if thread is not None and thread is not threading.current_thread():
        thread.join(timeout=1.0)
    _WATCH['generation'] = _WATCH.get('generation', 0) + 1
    _WATCH['stop'] = None
    _WATCH['thread'] = None
    return {'ok': True, 'was': bool(stop)}


def watch_start(body):
    watch_stop()
    generation = _WATCH['generation'] = _WATCH.get('generation', 0) + 1
    source = body.get('source', 'screen')
    fps = float(body.get('fps') or 5)
    fps = max(0.5, min(10.0, fps))
    max_seconds = float(body.get('seconds') or 15)
    max_seconds = max(5.0, min(3600.0, max_seconds))
    deadline = time.time() + max_seconds
    stop = threading.Event()
    _WATCH.update({'source': source, 'fps': fps, 'frame': None, 'source_name': None,
                   'pending': [], 'changes': 0, 'last_change': 0.0, 'error': None,
                   'stop': stop, 'deadline': deadline})

    def loop():
        prev = None
        while not stop.is_set() and time.time() < deadline:
            try:
                img, desc, name = resolve_source(source)
                sig = _signature(img)
                # 旧代线程收尾时别再写 _WATCH（start 的 watch_stop 已把它 stop 掉）
                if _WATCH.get('generation') != generation or stop.is_set():
                    break
                rects = _diff_rects(prev, sig)
                if rects:
                    _WATCH['pending'] = (rects + _WATCH['pending'])[:4]
                    _WATCH['last_change'] = time.time()
                    _WATCH['changes'] += 1
                _WATCH['frame'] = img
                _WATCH['source_name'] = name
                prev = sig
            except Exception as exc:  # noqa: BLE001
                _WATCH['error'] = str(exc)
            stop.wait(1.0 / fps)

    t = threading.Thread(target=loop, daemon=True)
    _WATCH['thread'] = t
    t.start()
    return {'ok': True, 'source': source, 'fps': fps, 'seconds': max_seconds,
            'stops_at': time.strftime('%H:%M:%S', time.localtime(deadline))}


def watch_status(_body=None):
    stop = _WATCH.get('stop')
    deadline = _WATCH.get('deadline') or 0
    running = bool(stop is not None and not stop.is_set() and time.time() < deadline)
    return {
        'ok': True,
        'running': running,
        'source': _WATCH.get('source'),
        'source_name': _WATCH.get('source_name'),
        'fps': _WATCH.get('fps'),
        'changes': _WATCH.get('changes', 0),
        'remaining': max(0, round(deadline - time.time(), 1)) if running else 0,
        'error': _WATCH.get('error'),
    }


def watch_poll(_body=None):
    pending = _WATCH.get('pending') or []
    _WATCH['pending'] = []
    frame = _WATCH.get('frame')
    base = {'ok': True, 'changes': _WATCH['changes'], 'error': _WATCH.get('error'),
            'source_name': _WATCH.get('source_name'), 'fps': _WATCH.get('fps')}
    if not pending or frame is None:
        since = round(time.time() - _WATCH['last_change'], 1) if _WATCH['last_change'] else None
        return {**base, 'changed': False, 'rects': [], 'text': '', 'quiet_for': since}
    texts = []
    for r in pending[:2]:
        crop, _ = crop_region(frame, r, 'norm')
        if crop.width < 4 or crop.height < 4:
            continue
        lines, _ = ocr_image(crop)
        got = clean_text(' '.join(l['text'] for l in lines))
        if got:
            texts.append(got[:300])
    return {**base, 'changed': True, 'rects': pending, 'text': '\n'.join(texts).strip()}


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):  # 别把请求日志写进 stderr
        pass

    def _send(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('content-type', 'application/json; charset=utf-8')
        self.send_header('content-length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        try:
            if self.path.startswith('/health'):
                return self._send(200, {
                    'ok': True,
                    'port': PORT,
                    'ocr': ocr_engine() is not None,
                    'ocrError': _OCR['error'],
                    'monitors': monitors(),
                    'uptime': round(time.time() - STARTED_AT, 1),
                })
            if self.path.startswith('/monitors'):
                return self._send(200, {'ok': True, 'monitors': monitors()})
            if self.path.startswith('/windows'):
                from urllib.parse import urlparse, parse_qs
                q = parse_qs(urlparse(self.path).query).get('q', [''])[0]
                wins = list_windows(q)
                return self._send(200, {'ok': True, 'windows': wins,
                                        'count': len(wins)})
            return self._send(404, {'ok': False, 'error': 'not found'})
        except Exception as exc:  # noqa: BLE001
            return self._send(500, {'ok': False, 'error': str(exc)})

    def do_POST(self):
        try:
            length = int(self.headers.get('content-length', '0') or 0)
            raw = self.rfile.read(length) if length else b'{}'
            body = json.loads(raw.decode('utf-8')) if raw else {}
            path = self.path.split('?')[0]
            if path == '/read':
                return self._send(200, read_source(body))
            if path == '/find':
                return self._send(200, find_source(body))
            if path == '/capture':
                return self._send(200, capture_source(body))
            if path == '/state':
                return self._send(200, state_source(body))
            if path == '/watch/start':
                return self._send(200, watch_start(body))
            if path == '/watch/poll':
                return self._send(200, watch_poll(body))
            if path == '/watch/status':
                return self._send(200, watch_status(body))
            if path == '/watch/stop':
                return self._send(200, watch_stop(body))
            if path == '/windows':
                wins = list_windows(body.get('q', ''))
                return self._send(200, {'ok': True, 'windows': wins, 'count': len(wins)})
            return self._send(404, {'ok': False, 'error': 'not found'})
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            return self._send(500, {'ok': False, 'error': str(exc)})


def main():
    # 先把 OCR 引擎预热：第一次调用要初始化 WinRT，别让首个请求吃延迟
    try:
        ocr_engine()
    except Exception:
        pass
    server = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    print(f'eye sidecar on 127.0.0.1:{PORT}', file=sys.stderr, flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
