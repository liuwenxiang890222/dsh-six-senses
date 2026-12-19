"""Resident voice daemon: JSON lines on stdin/stdout.

Start (venv-ps python):  python voice_daemon.py
Then send: {"text": "你好", "out": "out.wav"}
Reply: {"ok": true, "out": "...", "meta": {...}}
Send {"action":"quit"} to stop.
"""
import json
import os
import sys

import numpy as np
import soundfile as sf

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from voice_core import VoiceCore


def main():
    core = VoiceCore()
    print(json.dumps({'ready': True, 'load_s': core.load_s}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as e:
            print(json.dumps({'ok': False, 'error': 'bad json: ' + str(e)}, ensure_ascii=False), flush=True)
            continue
        if req.get('action') == 'quit':
            break
        try:
            wav, sr, meta = core.synth(req['text'])
            out = req.get('out')
            if out:
                sf.write(out, wav, sr)
            print(json.dumps({'ok': True, 'out': out, 'meta': meta}, ensure_ascii=False), flush=True)
        except Exception as e:
            print(json.dumps({'ok': False, 'error': str(e)}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
