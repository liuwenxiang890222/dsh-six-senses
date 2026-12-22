"""Shared state for handing the microphones to a voice-ears subagent.

MAIN = main agent replies (idle / no task)
SUB  = voice-ears subagent replies (main is busy)

Usage (PowerShell):
  python tools/voice_owner.py get
  python tools/voice_owner.py set sub "打游戏忙"
  python tools/voice_owner.py set main "任务完成，接管"
  python tools/voice_owner.py is main

The state directory defaults to ~/.dsh/plugin-data/dsh-six-senses/voice_state
and can be overridden with the VOICE_OWNER_DIR environment variable.
"""
import datetime
import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(os.environ.get('VOICE_OWNER_DIR') or (
    Path.home() / '.dsh' / 'plugin-data' / 'dsh-six-senses' / 'voice_state'
))
STATE = ROOT / 'voice_owner.json'
LOG = ROOT / 'voice_owner.log'


def now():
    return datetime.datetime.now().astimezone().isoformat(timespec='seconds')


def read_state():
    try:
        s = json.loads(STATE.read_text(encoding='utf-8'))
        owner = str(s.get('owner', '')).upper()
        if owner in ('MAIN', 'SUB'):
            return s
    except Exception:
        pass
    return {'owner': 'MAIN', 'seq': 0, 'updatedAt': '', 'note': ''}


def write_state(owner, note=''):
    owner = owner.upper()
    if owner not in ('MAIN', 'SUB'):
        raise SystemExit('owner must be MAIN or SUB')
    ROOT.mkdir(parents=True, exist_ok=True)
    s = read_state()
    s = {'owner': owner, 'seq': int(s.get('seq', 0)) + 1,
         'updatedAt': now(), 'note': note}
    tmp = STATE.with_suffix('.json.tmp')
    tmp.write_text(json.dumps(s, ensure_ascii=False, indent=2), encoding='utf-8')
    for _ in range(20):
        try:
            os.replace(tmp, STATE)
            break
        except PermissionError:
            # A reader may hold the file briefly on Windows; retry shortly.
            time.sleep(0.05)
    else:
        raise SystemExit('could not replace voice_owner.json (is someone holding it?)')
    try:
        with LOG.open('a', encoding='utf-8') as f:
            f.write('%s\t%s\tseq=%s\t%s\n' % (now(), owner, s['seq'], note))
    except Exception:
        pass
    return s


def main():
    if len(sys.argv) < 2 or sys.argv[1] in ('get', 'status'):
        s = read_state()
        if sys.argv[1:2] == ['get'] and len(sys.argv) > 2 and sys.argv[2] == '--raw':
            print(s['owner'])
        else:
            print('owner=%s seq=%s updatedAt=%s note=%s' % (
                s['owner'], s.get('seq', 0), s.get('updatedAt', ''), s.get('note', '')))
        return 0
    cmd = sys.argv[1].lower()
    if cmd == 'set':
        if len(sys.argv) < 3:
            raise SystemExit('usage: voice_owner.py set main|sub [note]')
        s = write_state(sys.argv[2], ' '.join(sys.argv[3:]))
        print('owner=%s seq=%s note=%s' % (s['owner'], s['seq'], s['note']))
        return 0
    if cmd == 'is':
        want = (sys.argv[2] if len(sys.argv) > 2 else '').upper()
        return 0 if read_state()['owner'] == want else 1
    raise SystemExit('unknown command; use get | set main|sub [note] | is main|sub')


if __name__ == '__main__':
    raise SystemExit(main())
