"""One-process voice core: numpy prosody MLP -> FS2 acoustic -> ONNX PWG vocoder.

Run inside venv-ps python (has paddle, onnxruntime, jieba, pypinyin).
"""
import os

os.environ.setdefault('OMP_NUM_THREADS', '16')

import json
import math
import re
import time

import numpy as np
import paddle
import soundfile as sf
import yaml
import jieba
import onnxruntime as ort
from pypinyin import lazy_pinyin, Style
from yacs.config import CfgNode

from paddlespeech.t2s.frontend.zh_frontend import Frontend
from paddlespeech.t2s.models.fastspeech2 import FastSpeech2, StyleFastSpeech2Inference
from paddlespeech.t2s.modules.normalizer import ZScore

_HERE = os.path.dirname(os.path.abspath(__file__))
_MODELS = os.path.join(_HERE, 'models')
ROOT = os.environ.get('SIX_SENSES_VOICE_MODELS') or os.path.join(_MODELS, 'paddlespeech')
FS2 = os.path.join(ROOT, 'fs2', 'fastspeech2_nosil_baker_ckpt_0.4')
ONNX = os.path.join(ROOT, 'pwg_vocoder.onnx')
W = os.environ.get('SIX_SENSES_PROSODY_WEIGHTS') or os.path.join(_MODELS, 'prosody_aishell_mlp9_weights.npz')
VOC = os.environ.get('SIX_SENSES_PROSODY_VOCAB') or os.path.join(_MODELS, 'prosody_aishell_mlp9_vocab.json')
BASE_HZ = 260.9

# 句尾括号形容词 → 语气标签（手调先验，后面可用数据校准）
STYLE_TAGS = {
    '开心': {'shift': 1.2, 'range': 1.15, 'rate': 1.06},
    '温柔': {'shift': -0.5, 'range': 0.92, 'rate': 0.95},
    '困': {'shift': -1.2, 'range': 0.85, 'rate': 0.88},
    '委屈': {'shift': -1.0, 'range': 0.85, 'rate': 0.95},
    '着急': {'shift': 0.8, 'range': 1.15, 'rate': 1.12},
    '生气': {'shift': 0.8, 'range': 1.22, 'rate': 1.08},
    '平静': {'shift': 0.0, 'range': 1.0, 'rate': 1.0},
    '好奇': {'shift': 0.6, 'range': 1.1, 'rate': 1.0},
}
_TAG_RE = re.compile(r'[（(]\s*([^（）()]{1,8})\s*[）)]\s*$')


def pop_style_tag(text):
    """末尾的（形容词）若在词表里就摘下来，返回 (净文本, tag)。"""
    m = _TAG_RE.search(text)
    if m and m.group(1).strip() in STYLE_TAGS:
        return text[:m.start()].rstrip(), m.group(1).strip()
    return text, None


class VoiceCore:
    def __init__(self):
        t0 = time.time()
        self.alpha_pitch = float(os.environ.get('SIX_SENSES_ALPHA_PITCH', '0.3'))
        self.alpha_dur = float(os.environ.get('SIX_SENSES_ALPHA_DUR', '0.3'))
        self.weights = np.load(W)
        self.vec = json.load(open(VOC, encoding='utf-8'))
        self.vocab = self.vec['vocab']; self.fvocab = self.vec['fvocab']
        self.fs2_config = CfgNode(yaml.safe_load(open(os.path.join(FS2, 'default.yaml'), encoding='utf-8')))
        self.phn = [l.strip().split() for l in open(os.path.join(FS2, 'phone_id_map.txt'), encoding='utf-8')]
        self.id2ph = {int(v): k for k, v in self.phn}
        self.frontend = Frontend(phone_vocab_path=os.path.join(FS2, 'phone_id_map.txt'), g2p_model='pypinyin')
        stat = np.load(os.path.join(FS2, 'speech_stats.npy'))
        norm = ZScore(paddle.to_tensor(stat[0]), paddle.to_tensor(stat[1]))
        self.model = FastSpeech2(idim=len(self.phn), odim=self.fs2_config.n_mels, **self.fs2_config['model'])
        self.model.set_state_dict(paddle.load(os.path.join(FS2, 'snapshot_iter_76000.pdz'))['main_params']); self.model.eval()
        self.fs2 = StyleFastSpeech2Inference(norm, self.model, os.path.join(FS2, 'pitch_stats.npy'), os.path.join(FS2, 'energy_stats.npy'))
        self.fs2.eval()
        so = ort.SessionOptions(); so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.sess = ort.InferenceSession(ONNX, so, providers=['CPUExecutionProvider'])
        self.inp = self.sess.get_inputs()[0].name
        self.pm, self.ps = np.load(os.path.join(FS2, 'pitch_stats.npy'))[:, 0]
        self.load_s = round(time.time() - t0, 2)

    def _emb(self, name, ids):
        return self.weights[name][ids]

    def predict(self, text):
        chars = [c for c in text if '\u4e00' <= c <= '\u9fff']
        n = len(chars)
        pys = lazy_pinyin(''.join(chars), style=Style.TONE3)
        tones = [int(p[-1]) if p and p[-1].isdigit() else 0 for p in pys]
        fins = [p[:-1] if p and p[-1].isdigit() else p for p in pys]
        words = list(jieba.cut(''.join(chars)))
        wf = [[0.0, 0.0, 0.0, 0.0] for _ in range(n)]
        if sum(len(w) for w in words) == n:
            k = 0
            for w in words:
                L = len(w)
                for j in range(L):
                    wf[k + j] = [float(j == 0), float(j == L - 1), math.log(L), j / max(1, L - 1)]
                k += L
        v = self.vocab; fv = self.fvocab
        char_ids = np.array([v.get(c, 0) for c in chars], dtype=np.int64)
        fin_ids = np.array([fv.get(f, 0) for f in fins], dtype=np.int64)
        tone = np.array(tones, dtype=np.int64)
        pt = np.array([tones[i - 1] if i > 0 else 0 for i in range(n)], dtype=np.int64)
        nt = np.array([tones[i + 1] if i + 1 < n else 0 for i in range(n)], dtype=np.int64)
        pc = np.array([char_ids[i - 1] if i > 0 else 0 for i in range(n)], dtype=np.int64)
        nc = np.array([char_ids[i + 1] if i + 1 < n else 0 for i in range(n)], dtype=np.int64)
        x = np.array([[i / max(1, n - 1), float(i == 0), float(i == n - 1), math.log(n), i / n] + wf[i]
                      for i in range(n)], dtype=np.float32)
        E = np.concatenate([self._emb('ec_weight', char_ids), self._emb('ef_weight', fin_ids),
                            self._emb('et_weight', tone), self._emb('ep_weight', pt), self._emb('en_weight', nt),
                            self._emb('epc_weight', pc), self._emb('enc_weight', nc), x], axis=1).astype(np.float32)
        w = self.weights
        h = np.maximum(0, E @ w['mlp_0_weight'].T + w['mlp_0_bias'])
        h = np.maximum(0, h @ w['mlp_2_weight'].T + w['mlp_2_bias'])
        out = h @ w['mlp_4_weight'].T + w['mlp_4_bias']
        return chars, pys, out

    def synth(self, text):
        t0 = time.time()
        text, style = pop_style_tag(text)
        chars, pys, pred = self.predict(text)
        n = len(chars)
        if style:
            sp = STYLE_TAGS[style]
            pred = pred.copy()
            pred[:, 1] = pred[:, 1] * sp['range'] + sp['shift']
        ids = self.frontend.get_input_ids(text, merge_sentences=True, robot=False)
        phone_ids = ids['phone_ids'][0]
        phones = [self.id2ph[int(i)] for i in phone_ids.numpy().tolist()]
        groups = []; cur = []
        for i, p in enumerate(phones):
            if p in ('sp', 'sil'):
                continue
            cur.append(i)
            if p[-1].isdigit():
                groups.append(cur); cur = []
        if cur:
            groups.append(cur)
        if len(groups) != n:
            raise ValueError(f'group/char mismatch {len(groups)} vs {n}')
        with paddle.no_grad():
            _, d_outs, p_outs, _ = self.fs2.acoustic_model.inference(phone_ids)
        d = np.asarray(d_outs.numpy(), dtype=np.float32).reshape(-1)
        pd = np.exp(pred[:, 0]).astype(np.float32); pd = np.clip(pd, 0.75, 1.5); pd = pd / pd.mean()
        # 轻推：不硬换，默认谱留 (1-alpha)，我们的谱只占 alpha
        pd_eff = (1.0 - self.alpha_dur) + self.alpha_dur * pd
        if style:
            pd_eff = pd_eff * (1.0 / STYLE_TAGS[style]['rate'])
        new_d = d.copy()
        pn = np.asarray(p_outs.numpy(), dtype=np.float32).reshape(-1)
        p_ours = pn.copy()
        for g, i in zip(groups, range(n)):
            for j in g:
                new_d[j] = d[j] * pd_eff[i]
            hz = BASE_HZ * 2 ** (float(pred[i, 1]) / 12)
            p_ours[g] = (np.log(hz) - self.pm) / self.ps
        pitch = (1.0 - self.alpha_pitch) * pn + self.alpha_pitch * p_ours
        # 句尾柔化：倒数第二、最后一个音节少一点我们的谱，时长不压缩
        if n >= 2:
            g = groups[-2]; i = n - 2
            pitch[g] = 0.75 * pitch[g] + 0.25 * pn[g]
            for j in g:
                new_d[j] = d[j] * max(pd_eff[i], 0.95)
        if n >= 1:
            g = groups[-1]; i = n - 1
            pitch[g] = 0.5 * pitch[g] + 0.5 * pn[g]
            for j in g:
                new_d[j] = d[j] * pd_eff[i] * 1.10
        with paddle.no_grad():
            mel = self.fs2(phone_ids, durations=new_d, pitch=pitch.reshape(-1, 1), energy=None, robot=False)
        m = mel.numpy().astype(np.float32)
        t1 = time.time()
        wav = self.sess.run(None, {self.inp: m})[0]
        t2 = time.time()
        wav = np.asarray(wav).reshape(-1).astype(np.float32)
        # 收尾留 180ms 静音：不然句尾会显得被掐断（最后一个字没走完的听感）
        wav = np.concatenate([wav, np.zeros(int(0.18 * self.fs2_config.fs), dtype=np.float32)])
        meta = {'mel_s': round(t1 - t0, 2), 'voc_s': round(t2 - t1, 2), 'total_s': round(time.time() - t0, 2),
                'audio_s': round(len(wav) / self.fs2_config.fs, 2), 'style': style or ''}
        return wav, self.fs2_config.fs, meta
