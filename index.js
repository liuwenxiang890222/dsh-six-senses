/**
 * 六识（Host 侧）。
 *
 * 眼（senses_*：屏幕 OCR/像素/找字/变化/窗口 + voice_anchor 听声看人锚点）
 * 耳（senses_listen + voice_live：SenseVoice；实时 VAD/会等/打断/回声门控）
 * 身（hands_act：SendInput 键鼠，点击/右键/滚轮/拖拽/轨迹；手脚都归身识）
 * 声音（voice_speak/voice_chat/voice_conversation：溯之音的嘴）
 * 鼻、舌：等硬件的留位；意：就是 agent 自己。
 *
 * @module @local/dsh-six-senses
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'

const STREAM_PLAYER = fileURLToPath(new URL('./sidecar/stream_player.py', import.meta.url))
// 语气谱这条线（FS2 + ONNX 声码器）。优先用仓库内 voice/；旧的本机布局 ../../voice 仍兼容。
const _urlToPath = (u) => fileURLToPath(new URL(u, import.meta.url))
const PROSODY_DAEMON = process.env.DSH_SIX_SENSES_PROSODY_DAEMON
  || [_urlToPath('./voice/voice_daemon.py'), _urlToPath('../../voice/voice_daemon.py')].find((p) => existsSync(p))
  || _urlToPath('./voice/voice_daemon.py')
const PROSODY_PY = process.env.DSH_SIX_SENSES_PROSODY_PY
  || [_urlToPath('./voice/venv-ps/Scripts/python.exe'), _urlToPath('../../voice/venv-ps/Scripts/python.exe')].find((p) => existsSync(p))
  || _urlToPath('./voice/venv-ps/Scripts/python.exe')
const HANDS_SCRIPT = fileURLToPath(new URL('./sidecar/hands.py', import.meta.url))
const LISTEN_SCRIPT = fileURLToPath(new URL('./listen.ps1', import.meta.url))
const SIDECAR_SCRIPT = fileURLToPath(new URL('./sidecar/voice_server.py', import.meta.url))
const SIDECAR_PORT = 7349
const SIDECAR_URL = `http://127.0.0.1:${SIDECAR_PORT}`

// 眼识是另一个侧车，走自己的端口；只读屏幕，不写、不注入。
const EYE_PORT = Number(process.env.SIX_SENSES_EYE_PORT || 7350)
const EYE_URL = `http://127.0.0.1:${EYE_PORT}`
const EYE_SCRIPT = fileURLToPath(new URL('./sidecar/eye_server.py', import.meta.url))
let eyeProcess = null

/** 眼识侧车活没活。超时就算没活。 */
async function eyeHealth(timeoutMs = 1200) {
  try {
    const res = await fetch(`${EYE_URL}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/** 确保眼识侧车在跑；拉不起来返回 null，工具层负责报错，不让插件崩。 */
async function ensureEye() {
  const alive = await eyeHealth()
  if (alive?.ok) return alive
  const child = eyeProcess
  if (!child || child.exitCode !== null) {
    try {
      eyeProcess = spawn(pythonPath(), [EYE_SCRIPT], {
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, SIX_SENSES_EYE_PORT: String(EYE_PORT) },
      })
      eyeProcess.once('error', () => { eyeProcess = null })
      eyeProcess.once('exit', () => { eyeProcess = null })
    } catch {
      eyeProcess = null
      return null
    }
  }
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 400))
    const health = await eyeHealth()
    if (health?.ok) return health
  }
  return null
}

// ─── 网页结构：开关自己拉一个专用 Edge，走 CDP ────────────────────────
// 不碰他日常那个浏览器：独立 user-data-dir + 独立调试端口，关掉进程就没了。
const CDP_PORT = Number(process.env.SIX_SENSES_CDP_PORT || 9222)
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`
let webProcess = null

function edgePath() {
  const cands = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]
  for (const c of cands) {
    try { if (existsSync(c)) return c } catch { /* next */ }
  }
  return null
}

async function webVersion(timeoutMs = 1200) {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return await res.json()
  } catch { return null }
}

async function webStart(url) {
  const alive = await webVersion()
  if (alive) return { ok: true, already: true, browser: alive.Browser }
  const exe = edgePath()
  if (!exe) throw new Error('没找到 msedge.exe')
  const profile = path.join(os.tmpdir(), 'dsh-six-senses-web')
  const home = String(url || settings.webStartUrl || '').trim()
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
  ]
  if (home) args.push(home)
  webProcess = spawn(exe, args, { stdio: 'ignore', windowsHide: false })
  webProcess.once('exit', () => { webProcess = null })
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400))
    const v = await webVersion()
    if (v) return { ok: true, already: false, browser: v.Browser }
  }
  throw new Error('浏览器起来了但调试端口没响应')
}

async function webStatus() {
  const v = await webVersion(800)
  if (!v) return { running: false }
  let title = null
  let url = null
  try {
    const list = await (await fetch(`${CDP_URL}/json/list`, { signal: AbortSignal.timeout(1200) })).json()
    const page = (Array.isArray(list) ? list : []).find((t) => t.type === 'page')
    if (page) { title = page.title; url = page.url }
  } catch { /* 读不到标题不影响"在跑"这个结论 */ }
  return { running: true, browser: v.Browser, title, url }
}

async function webStop() {
  // 先用 CDP 让浏览器自己退出——这样它是不是本进程起的都能关掉
  try {
    const list = await (await fetch(`${CDP_URL}/json/list`, { signal: AbortSignal.timeout(1500) })).json()
    const page = (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    if (page) {
      const ws = new WebSocket(page.webSocketDebuggerUrl)
      const opened = await new Promise((resolve) => {
        ws.onopen = () => resolve(true)
        ws.onerror = () => resolve(false)
        setTimeout(() => resolve(false), 2000)
      })
      if (opened) {
        ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
        await new Promise((resolve) => setTimeout(resolve, 600))
      }
      try { ws.close() } catch { /* ignore */ }
    }
  } catch { /* 已经关了也无所谓 */ }
  if (webProcess) {
    try { webProcess.kill() } catch { /* ignore */ }
    webProcess = null
  }
  await new Promise((resolve) => setTimeout(resolve, 400))
  return { ok: true }
}

/** 用一个最小 CDP 客户端在一页上执行表达式，返回值。 */
async function cdpEval(expression) {
  const list = await (await fetch(`${CDP_URL}/json/list`, { signal: AbortSignal.timeout(3000) })).json()
  const page = (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!page) throw new Error('没有可用的页面标签')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  const opened = await new Promise((resolve) => {
    ws.onopen = () => resolve(true)
    ws.onerror = () => resolve(false)
    setTimeout(() => resolve(false), 5000)
  })
  if (!opened) throw new Error('连不上调试端口')
  try {
    const ask = (method, params) => new Promise((resolve, reject) => {
      ws.onmessage = (ev) => {
        let msg
        try { msg = JSON.parse(ev.data) } catch { return }
        if (msg.id !== 1) return
        msg.error ? reject(new Error(msg.error.message || 'CDP 出错')) : resolve(msg.result)
      }
      ws.send(JSON.stringify({ id: 1, method, params }))
      setTimeout(() => reject(new Error('CDP 超时')), 12000)
    })
    if (expression.startsWith('NAV:')) {
      await ask('Page.navigate', { url: expression.slice(4) })
      await new Promise((resolve) => setTimeout(resolve, 1500))
      return { navigated: true }
    }
    if (expression.startsWith('CLICK:')) {
      const [, x, y] = expression.split(':')
      const px = Number(x)
      const py = Number(y)
      for (const type of ['mousePressed', 'mouseReleased']) {
        await ask('Input.dispatchMouseEvent', { type, x: px, y: py, button: 'left', clickCount: 1 })
      }
      return { clicked: true, x: px, y: py }
    }
    const r = await ask('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    return r?.result?.value
  } finally {
    try { ws.close() } catch { /* ignore */ }
  }
}

const CLICKABLE_JS = `(() => {
  const out = [];
  const sel = 'a,button,input,textarea,select,[role="button"],[onclick]';
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (r.width < 6 || r.height < 6) continue;
    if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
    const t = String(el.innerText || el.value || el.getAttribute('aria-label') || el.title || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    if (!t) continue;
    out.push({ tag: el.tagName.toLowerCase(), text: t, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) });
  }
  return { url: location.href, title: document.title, items: out.slice(0, 120) };
})()`
async function eyeWatchStatus() {
  try {
    const health = await eyeHealth(600)
    if (!health?.ok) return null
    const res = await fetch(`${EYE_URL}/watch/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/** 调眼识侧车。body 原样透传；失败抛错，由工具层转成人话。 */
async function eyeCall(pathname, body = {}, timeoutMs = 30000) {
  const health = await ensureEye()
  if (!health?.ok) throw new Error('眼识侧车没起来，检查 python 与 pywin32')
  const res = await fetch(`${EYE_URL}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data?.ok === false) throw new Error(data?.error || `眼识返回 ${res.status}`)
  return data
}
const POWERSHELL = process.env.DSH_SENSES_POWERSHELL || 'powershell.exe'
const ROUTE = '/dsh-six-senses'
const MAX_CHARS = 4000

/** 设备列表缓存：同理，30 秒内复用。 */
const devicesCache = { at: 0, data: null }
const DEVICES_TTL = 30 * 1000

/**
 * 双轨 TTS：
 *   legacy = 溯之音（原机械声，留给 voice-ears 子代理）
 *   main   = Xiaoyi 自然少女声（主会话的声线，Edge TTS）
 * 同一轨上新的一句打断上一句；两轨之间可以同时播放、互不打断。
 */
const speechTracks = { legacy: null, main: null }
// 每次 start 领一张票；await 回来若票已过期就放弃，避免旧调用覆盖新调用。
const speechStartTickets = { legacy: 0, main: 0 }

function latestSpeechToken() {
  let latest = null
  for (const token of Object.values(speechTracks)) {
    if (token && (!latest || token.id > latest.id)) latest = token
  }
  return latest
}

function hasActiveSpeech() { return latestSpeechToken() !== null }

function killSpeechToken(token) {
  if (!token) return
  for (const child of [token.child, token.synthChild]) {
    if (child && child.exitCode === null) {
      try { child.kill() } catch { /* 已经退了 */ }
    }
  }
}

function stopSpeechTrack(track) {
  const token = speechTracks[track]
  if (!token) return
  speechTracks[track] = null
  killSpeechToken(token)
}

/** 全收：voice_stop / 真人插话打断 / 面板停止。 */
function killCurrent() {
  for (const track of Object.keys(speechTracks)) stopSpeechTrack(track)
}

/** 语音侧车进程（SenseVoice）。只留一个。 */
let sidecar = null

/** 实时耳朵：宿主轮询侧车快照，发现说话开始就打断自己的 TTS。 */
let livePollTimer = null
let livePollBusy = false
let livePollSeq = 0
let liveUiSeq = 0
let liveBargeCandidate = null
let recentSpoken = [] // 最近 TTS 念过的句子：waitForNextLiveFinal 用来过滤「自己回声成的 final」
let voiceAnchors = [] // 听声看人：每一次 speech_start 抓一张屏 + 前台窗口 + OCR，final 回来再贴上「说了什么」
let voiceAnchorSeq = 0
let voiceAnchorBusy = false
const VOICE_LIVE_DEFAULT_SECONDS = 1800
const VOICE_LIVE_MAX_SECONDS = 1800

/** 面板可调的设置。落盘到 plugin-data，重启不丢。 */
const DEFAULT_SETTINGS = {
  volume: 100,
  silenceMs: 800,
  minSpeechMs: 300,
  listenSeconds: 8,
  gain: true,
  inputDevice: null,
  outputDevice: null,
  monitorGain: 1.0,
  monitorGate: 0.0,
  webStartUrl: '',
  warmMic: false,
}

const CONFIG_FILE = path.join(
  process.env.USERPROFILE ?? '',
  '.dsh',
  'plugin-data',
  'dsh-six-senses',
  'config.json',
)

function loadSettings() {
  try {
    const raw = readFileSync(CONFIG_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    return { ...DEFAULT_SETTINGS, ...parsed }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

const settings = loadSettings()

function saveSettings() {
  try {
    mkdirSync(path.dirname(CONFIG_FILE), { recursive: true })
    writeFileSync(CONFIG_FILE, JSON.stringify(settings, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

/** 只接受已知字段，并把数值夹到合理区间，防止面板传疯值。 */
function applySettingsPatch(patch = {}) {
  const clamp = (value, min, max, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
  }
  if (patch.volume !== undefined) settings.volume = clamp(patch.volume, 0, 100, settings.volume)
  if (patch.silenceMs !== undefined) settings.silenceMs = clamp(patch.silenceMs, 300, 3000, settings.silenceMs)
  if (patch.minSpeechMs !== undefined) settings.minSpeechMs = clamp(patch.minSpeechMs, 100, 2000, settings.minSpeechMs)
  if (patch.listenSeconds !== undefined) settings.listenSeconds = clamp(patch.listenSeconds, 2, 30, settings.listenSeconds)
  if (patch.gain !== undefined) settings.gain = patch.gain === true
  if (patch.inputDevice !== undefined) {
    settings.inputDevice = patch.inputDevice === null || patch.inputDevice === '' ? null : Number(patch.inputDevice)
  }
  if (patch.outputDevice !== undefined) {
    settings.outputDevice = patch.outputDevice === null || patch.outputDevice === '' ? null : Number(patch.outputDevice)
  }
  if (patch.monitorGain !== undefined) settings.monitorGain = clamp(patch.monitorGain, 0.2, 5, settings.monitorGain)
  if (patch.monitorGate !== undefined) settings.monitorGate = clamp(patch.monitorGate, 0, 0.05, settings.monitorGate)
  if (patch.warmMic !== undefined) settings.warmMic = patch.warmMic === true
  if (patch.webStartUrl !== undefined) {
    let url = String(patch.webStartUrl).trim().slice(0, 500)
    // 补协议头：只填 www.bilibili.com 时，Edge 有时会当成搜索词
    if (url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = 'https://' + url
    settings.webStartUrl = url
  }
  saveSettings()
  return { ...settings }
}

// —— 语气谱引擎（实验）：常驻的 FS2 + ONNX 声码器进程 ————————————————
let prosodyProc = null
let prosodyReady = null
const prosodyQueue = []
let lastProsodyError = null
// 主会话（大肥鱼）的声线：Edge TTS。子代理默认继续走 legacy 的溯之音机械声。
const MAIN_VOICE = process.env.DSH_SIX_SENSES_MAIN_VOICE || 'zh-CN-XiaoyiNeural'
const MAIN_VOICE_RATE = process.env.DSH_SIX_SENSES_MAIN_RATE || '+6%'
const PROSODY_START_TIMEOUT_MS = Math.max(1000, Number(process.env.DSH_SIX_SENSES_PROSODY_START_TIMEOUT_MS) || 20_000)
const PROSODY_REQUEST_TIMEOUT_MS = Math.max(1000, Number(process.env.DSH_SIX_SENSES_PROSODY_REQUEST_TIMEOUT_MS) || 60_000)

/** 让所有排队的请求立刻拿到失败结果（daemon 卡死/退出时用）。 */
function failProsodyQueue(reason) {
  while (prosodyQueue.length) {
    const waiter = prosodyQueue.shift()
    clearTimeout(waiter.timer)
    waiter.resolve({ ok: false, error: reason })
  }
}

/** 丢掉当前 daemon：它卡死了，下一次调用重新拉起一个。 */
function dropProsody(reason) {
  const proc = prosodyProc
  prosodyProc = null
  prosodyReady = null
  failProsodyQueue(reason)
  if (proc && proc.exitCode === null) {
    try { proc.kill() } catch { /* 已经退了 */ }
  }
}

function ensureProsody() {
  if (prosodyProc && prosodyProc.exitCode === null && prosodyReady) return prosodyReady
  const proc = spawn(PROSODY_PY, [PROSODY_DAEMON], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    env: { ...process.env, OMP_NUM_THREADS: process.env.OMP_NUM_THREADS || '16', PYTHONIOENCODING: 'utf-8' },
  })
  prosodyProc = proc
  prosodyReady = new Promise((resolve, reject) => {
    let ready = false
    let timer = null
    const rl = createInterface({ input: proc.stdout })
    rl.on('line', (line) => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (!ready) {
        if (msg.ready) {
          ready = true
          clearTimeout(timer)
          resolve(msg)
        }
        return
      }
      const waiter = prosodyQueue.shift()
      if (waiter) {
        clearTimeout(waiter.timer)
        waiter.resolve(msg)
      }
    })
    // 启动看门狗：以前的版本启动失败/退出/卡死都没兜底，整轮会吊上几小时。
    timer = setTimeout(() => {
      if (ready) return
      if (prosodyProc === proc) { prosodyProc = null; prosodyReady = null }
      try { rl.close() } catch { /* 已经关了 */ }
      try { proc.kill() } catch { /* 已经退了 */ }
      failProsodyQueue('prosody daemon not ready')
      reject(new Error(`语气谱 daemon 启动超时（${Math.round(PROSODY_START_TIMEOUT_MS / 1000)}s），已杀掉卡住的进程`))
    }, PROSODY_START_TIMEOUT_MS)
    proc.once('error', (error) => {
      clearTimeout(timer)
      if (!ready) reject(error)
      if (prosodyProc === proc) { prosodyProc = null; prosodyReady = null }
      failProsodyQueue(`prosody daemon error: ${String(error?.message ?? error)}`)
    })
    proc.once('exit', () => {
      clearTimeout(timer)
      if (!ready) reject(new Error('语气谱 daemon 还没就绪就退出了'))
      if (prosodyProc === proc) { prosodyProc = null; prosodyReady = null }
      if (ready) failProsodyQueue('prosody daemon exited')
    })
  })
  return prosodyReady
}

function prosodyRequest(body) {
  return new Promise((resolve) => {
    const waiter = { resolve, timer: null }
    waiter.timer = setTimeout(() => {
      const i = prosodyQueue.indexOf(waiter)
      if (i >= 0) prosodyQueue.splice(i, 1)
      dropProsody('prosody daemon request timeout')
      const reason = `语气谱 daemon 响应超时（${Math.round(PROSODY_REQUEST_TIMEOUT_MS / 1000)}s），已杀掉并会在下次调用重拉`
      resolve({ ok: false, error: reason })
    }, PROSODY_REQUEST_TIMEOUT_MS)
    prosodyQueue.push(waiter)
    try {
      prosodyProc.stdin.write(JSON.stringify(body) + '\n')
    } catch (error) {
      const i = prosodyQueue.indexOf(waiter)
      if (i >= 0) prosodyQueue.splice(i, 1)
      clearTimeout(waiter.timer)
      resolve({ ok: false, error: String(error) })
    }
  })
}

let speechSeq = 0

/**
 * 分块规则：先用逗号/句号等切成最小小句，再攒出「够长」的第 1 块（总字数的 ~40%），
 * 余下整块放后面。首块太短（如只有「你好，我是溯。」）时，下一块还没合成完就会露缝；
 * 首块攒长一点，合成后续的时间能藏在这段播音里。
 */
function splitSpeechChunks(text) {
  const raw = String(text)
  const units = (raw.match(/[^。！？!?；;，,：:\n]+[。！？!?；;，,：:]*|[。！？!?；;，,：:]+/gu) || [raw])
    .map((x) => x.trim()).filter(Boolean)
  if (units.length <= 1) return [raw]
  const total = raw.replace(/\s/g, '').length
  let idx = 0
  let count = 0
  while (idx < units.length - 1 && count < total * 0.4) {
    count += units[idx].replace(/\s/g, '').length
    idx += 1
  }
  if (idx < 1) idx = 1
  const first = units.slice(0, idx).join('')
  const rest = units.slice(idx).join('')
  return rest ? [first, rest] : [first]
}

/**
 * 语气谱引擎：AISHELL 学来的 MLP 出谱 → FS2 → ONNX 声码器 → 播放。
 * 首次调用要把 daemon 拉起来（约 9 秒）；之后就快了（一句 2 秒出头）。
 * 现在按标点分块：边播第 i 块，边让 daemon 合成第 i+1 块，压首声延迟。
 */
async function runSpeechProsody({ text, wait = false, volume = settings.volume }) {
  const log = (msg) => {
    try {
      appendFileSync(path.join(os.tmpdir(), 'six-senses-preview.log'),
        `${new Date().toISOString()} prosody: ${msg}\n`)
    } catch { /* log only */ }
  }
  const chunks = splitSpeechChunks(text)
  log(`start textLen=${text.length} chunks=${chunks.length}`)
  const ticket = ++speechStartTickets.legacy
  stopSpeechTrack('legacy')
  const gain = String(Math.max(0, Math.min(1.5, Number(volume) / 100)))
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-six-senses-prosody-'))
  if (ticket !== speechStartTickets.legacy) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    return -1
  }
  // 两次调用几乎同时到达时，较老的调用可能在 await 期间已经登记过了。
  stopSpeechTrack('legacy')
  const token = { id: ++speechSeq, child: null, dir, startedAt: Date.now(), text }
  if (String(text || '').trim()) {
    recentSpoken.push({ text: String(text), at: Date.now() })
    if (recentSpoken.length > 12) recentSpoken.splice(0, recentSpoken.length - 12)
  }
  speechTracks.legacy = token
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => {})
  const startedAt = Date.now()
  const run = (async () => {
    lastProsodyError = null
    try {
      await ensureProsody()
      if (speechTracks.legacy !== token) { await cleanup(); return -1 }
      // 一个常驻 playing 进程吃所有块：不再每块新起 Python（省 ~300ms 的启动缝）。
      // 先把它拉起来并发 ready，与第一块合成并行；块文件一到就排队播。
      const player = spawn(pythonPath(), [STREAM_PLAYER, '--gain', gain], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      })
      token.child = player
      let firstAudioAt = null
      let chunksDone = 0
      const exitPromise = new Promise((resolve) => {
        player.once('error', () => resolve(-1))
        player.once('exit', (value) => resolve(value ?? -1))
      })
      const reader = createInterface({ input: player.stdout })
      reader.on('line', (line) => {
        let ev
        try { ev = JSON.parse(line) } catch { return }
        if (ev.event === 'start') {
          if (firstAudioAt === null) {
            firstAudioAt = Number(ev.at) || Date.now()
            log(`first_audio_ms=${firstAudioAt - startedAt}`)
          }
        } else if (ev.event === 'done') {
          chunksDone += 1
          log(`chunk done n=${chunksDone} at_ms=${(Number(ev.at) || Date.now()) - startedAt}`)
        } else if (ev.event === 'error') {
          log(`player chunk error ${ev.error || ''}`)
        }
      })
      let pending = prosodyRequest({ text: chunks[0], out: path.join(dir, 'say_0.wav') })
      for (let i = 0; i < chunks.length; i++) {
        const res = await pending
        if (speechTracks.legacy !== token) { try { player.kill() } catch { /* */ } await cleanup(); return -1 }
        if (!res.ok) {
          lastProsodyError = String(res.error || '语气谱合成失败')
          log(`synth fail chunk=${i} ${res.error || ''}`)
          try { player.kill() } catch { /* */ }
          await cleanup()
          return 1
        }
        log(`synth ok chunk=${i}/${chunks.length} ready_ms=${Date.now() - startedAt} ${JSON.stringify(res.meta)}`)
        try {
          player.stdin.write(JSON.stringify({ file: path.join(dir, `say_${i}.wav`) }) + '\n')
        } catch (error) { log(`stdin write error ${error?.message || error}`) }
        // 这一块刚交给播放器去排队，马上让常驻 daemon 合成下一块（不 await）。
        if (i + 1 < chunks.length) {
          pending = prosodyRequest({ text: chunks[i + 1], out: path.join(dir, `say_${i + 1}.wav`) })
        }
      }
      try {
        player.stdin.write('{"action":"quit"}\n')
        player.stdin.end()
      } catch { /* 可能已经退了 */ }
      const exitCode = await exitPromise
      reader.close()
      token.child = null
      if (speechTracks.legacy !== token) { log(`interrupted during playback`); await cleanup(); return -1 }
      if (exitCode !== 0) {
        lastProsodyError = `播放器退出码 ${exitCode}`
        log(`player exit=${exitCode}`)
        await cleanup()
        return exitCode
      }
      if (speechTracks.legacy === token) speechTracks.legacy = null
      log(`done ms=${Date.now() - startedAt}`)
      await cleanup()
      return 0
    } catch (error) {
      lastProsodyError = String(error?.message ?? error)
      log(`error ${error?.message || error}`)
      if (speechTracks.legacy === token) speechTracks.legacy = null
      await cleanup()
      return -1
    }
  })()
  if (!wait) {
    run.catch(() => {})
    return null
  }
  return run
}

/**
 * 调 edge-tts 合成一个句子到 outFile（mp3）。返回 {child, promise}。
 * 独立成一个子进程：主声线失败/超时不会拖垮旧的溯之音声线。
 */
function startEdgeTts(text, outFile, timeoutMs = 45_000) {
  let child = null
  try {
    child = spawn(pythonPath(), [
      '-m', 'edge_tts',
      '--voice', MAIN_VOICE,
      `--rate=${MAIN_VOICE_RATE}`,
      '--text', String(text),
      '--write-media', outFile,
    ], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    })
  } catch (error) {
    return { child: null, promise: Promise.resolve({ ok: false, error: String(error?.message ?? error) }) }
  }
  let stderr = ''
  if (child.stderr) child.stderr.on('data', (chunk) => { if (stderr.length < 1800) stderr += chunk.toString() })
  const promise = new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* */ }
      resolve({ ok: false, error: `Edge TTS 合成超时（${Math.round(timeoutMs / 1000)}s）` })
    }, timeoutMs)
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, error: `Edge TTS 启动失败：${String(error?.message ?? error)}` })
    })
    child.once('exit', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(code === 0 ? { ok: true } : { ok: false, error: `Edge TTS 退出码 ${code}${stderr ? '：' + stderr.trim().slice(-500) : ''}` })
    })
  })
  return { child, promise }
}

/**
 * 主会话的 Xiaoyi 声线（Edge TTS，自然少女声）。和 legacy 的溯之音是两条独立轨：
 *   - 同一条 main 轨的新调用会打断上一条主声线；
 *   - 正在播的 legacy（子代理陪聊）不受影响，可以同时说话；
 *   - 真人插话 / voice_stop 时由 killCurrent() 把两轨一起停。
 * 文本仍按旧引擎的 splitSpeechChunks 分块，边合成边播，降低首声延迟。
 */
async function runSpeechMain({ text, wait = false, volume = settings.volume }) {
  const log = (msg) => {
    try {
      appendFileSync(path.join(os.tmpdir(), 'six-senses-preview.log'),
        `${new Date().toISOString()} xiaoyi: ${msg}\n`)
    } catch { /* log only */ }
  }
  const chunks = splitSpeechChunks(text)
  log(`start textLen=${text.length} chunks=${chunks.length} voice=${MAIN_VOICE} rate=${MAIN_VOICE_RATE}`)
  const ticket = ++speechStartTickets.main
  stopSpeechTrack('main')
  const gain = String(Math.max(0, Math.min(1.5, Number(volume) / 100)))
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-six-senses-xiaoyi-'))
  if (ticket !== speechStartTickets.main) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    return -1
  }
  // 两次调用几乎同时到达时，较老的调用可能在 await 期间已经登记过了。
  stopSpeechTrack('main')
  const token = { id: ++speechSeq, child: null, synthChild: null, dir, startedAt: Date.now(), text, track: 'main' }
  if (String(text || '').trim()) {
    recentSpoken.push({ text: String(text), at: Date.now() })
    if (recentSpoken.length > 12) recentSpoken.splice(0, recentSpoken.length - 12)
  }
  speechTracks.main = token
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => {})
  const startedAt = Date.now()
  const run = (async () => {
    let player = null
    try {
      player = spawn(pythonPath(), [STREAM_PLAYER, '--gain', gain], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      })
      token.child = player
      let firstAudioAt = null
      let chunksDone = 0
      const exitPromise = new Promise((resolve) => {
        player.once('error', () => resolve(-1))
        player.once('exit', (value) => resolve(value ?? -1))
      })
      const reader = createInterface({ input: player.stdout })
      reader.on('line', (line) => {
        let ev
        try { ev = JSON.parse(line) } catch { return }
        if (ev.event === 'start') {
          if (firstAudioAt === null) {
            firstAudioAt = Number(ev.at) || Date.now()
            log(`first_audio_ms=${firstAudioAt - startedAt}`)
          }
        } else if (ev.event === 'done') {
          chunksDone += 1
          log(`chunk done n=${chunksDone} at_ms=${(Number(ev.at) || Date.now()) - startedAt}`)
        } else if (ev.event === 'error') {
          log(`player chunk error ${ev.error || ''}`)
        }
      })
      const beginSynth = (i) => {
        const job = startEdgeTts(chunks[i], path.join(dir, `say_${i}.mp3`))
        token.synthChild = job.child
        return job
      }
      let pending = beginSynth(0)
      for (let i = 0; i < chunks.length; i++) {
        const res = await pending.promise
        if (speechTracks.main !== token) { try { player.kill() } catch { /* */ } await cleanup(); return -1 }
        token.synthChild = null
        if (!res.ok) {
          lastProsodyError = String(res.error || 'Edge TTS 合成失败')
          log(`synth fail chunk=${i} ${res.error || ''}`)
          try { player.kill() } catch { /* */ }
          if (speechTracks.main === token) speechTracks.main = null
          await cleanup()
          return 1
        }
        log(`synth ok chunk=${i}/${chunks.length} ready_ms=${Date.now() - startedAt}`)
        try {
          player.stdin.write(JSON.stringify({ file: path.join(dir, `say_${i}.mp3`) }) + '\n')
        } catch (error) { log(`stdin write error ${error?.message || error}`) }
        if (i + 1 < chunks.length) pending = beginSynth(i + 1)
      }
      try {
        player.stdin.write('{"action":"quit"}\n')
        player.stdin.end()
      } catch { /* 可能已经退了 */ }
      const exitCode = await exitPromise
      reader.close()
      token.child = null
      if (speechTracks.main !== token) { log('interrupted during playback'); await cleanup(); return -1 }
      if (exitCode !== 0) {
        lastProsodyError = `Xiaoyi 播放器退出码 ${exitCode}`
        log(`player exit=${exitCode}`)
        speechTracks.main = null
        await cleanup()
        return exitCode
      }
      speechTracks.main = null
      log(`done ms=${Date.now() - startedAt}`)
      await cleanup()
      return 0
    } catch (error) {
      lastProsodyError = String(error?.message ?? error)
      log(`error ${error?.message || error}`)
      if (player) { try { player.kill() } catch { /* */ } }
      if (speechTracks.main === token) speechTracks.main = null
      await cleanup()
      return -1
    }
  })()
  if (!wait) {
    run.catch(() => {})
    return null
  }
  return run
}


/** 带缓存的设备列表：侧车慢或没起来时退回上次结果，不让 GET 卡住。 */
async function listDevices() {
  if (Date.now() - devicesCache.at < DEVICES_TTL && devicesCache.data) return devicesCache.data
  try {
    const res = await fetch(`${SIDECAR_URL}/devices`, { signal: AbortSignal.timeout(1200) })
    if (res.ok) {
      devicesCache.at = Date.now()
      devicesCache.data = await res.json()
      return devicesCache.data
    }
  } catch {
    // 侧车不在，退回缓存（可能为 null，面板给「系统默认」）
  }
  return devicesCache.data
}

/**
 * 听 N 秒：用 Windows 自带的中文识别器（SAPI 8.0 zh-CN），本地、离线。
 * 结果写 UTF-8 文件再读回来——不靠 stdout，避开 PowerShell 重定向的编码坑。
 * @returns {Promise<{ok:boolean, text:string, segments:string[], error:string|null}>}
 */
async function listenAudio({ seconds = 8, culture = 'zh-CN' } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-six-senses-listen-'))
  const outFile = path.join(dir, 'heard.json')
  try {
    const code = await new Promise((resolve) => {
      const child = spawn(POWERSHELL, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', LISTEN_SCRIPT,
        '-Seconds', String(seconds),
        '-Culture', culture,
        '-OutFile', outFile,
      ], { stdio: 'ignore', windowsHide: true })
      child.once('error', () => resolve(-1))
      child.once('exit', (exitCode) => resolve(exitCode ?? -1))
    })
    if (code !== 0) return { ok: false, text: '', segments: [], error: `听写进程退出码 ${code}` }
    const raw = await readFile(outFile, 'utf8').catch(() => '')
    if (!raw) return { ok: false, text: '', segments: [], error: '听写没有产出结果文件' }
    const data = JSON.parse(raw)
    return {
      ok: data.ok !== false,
      text: String(data.text ?? '').trim(),
      segments: Array.isArray(data.segments) ? data.segments : [],
      error: data.error ? String(data.error) : null,
    }
  } catch (error) {
    return { ok: false, text: '', segments: [], error: String(error?.message ?? error) }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 找 Python：优先环境变量，其次本机常见安装位置，最后退回 PATH 里的 python。
 * 新机器上装法可能不同，所以不写死一个路径。
 */
function pythonPath() {
  const fromEnv = String(process.env.DSH_SIX_SENSES_PYTHON ?? '').trim()
  if (fromEnv) return fromEnv
  const candidates = [
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Python', 'Python311', 'python.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Python', 'Python310', 'python.exe'),
  ]
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate)) return candidate
    } catch {
      // 下一个
    }
  }
  return 'python'
}

/** 问侧车活没活。1.5 秒超时，慢就算没活。 */
async function sidecarHealth(timeoutMs = 1500) {
  try {
    const res = await fetch(`${SIDECAR_URL}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/**
 * 确保侧车在跑：先探活，没活就拉起来，等最多 20 秒（模型加载约 1–3 秒）。
 * 拉不起来返回 null，调用方降级到 SAPI。
 */
async function ensureSidecar() {
  const alive = await sidecarHealth()
  if (alive?.ok) return alive

  const child = sidecar
  if (!child || child.exitCode !== null) {
    try {
      sidecar = spawn(pythonPath(), [SIDECAR_SCRIPT], {
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          SIX_SENSES_PORT: String(SIDECAR_PORT),
          SIX_SENSES_WARM_MIC: settings.warmMic ? '1' : '0',
        },
      })
      sidecar.once('error', () => { sidecar = null })
      sidecar.once('exit', () => { sidecar = null })
    } catch {
      sidecar = null
      return null
    }
  }

  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    const health = await sidecarHealth()
    if (health?.ok) return health
  }
  return null
}

/** 让侧车听 N 秒。失败返回 null（调用方退回 SAPI）。 */
async function listenViaSidecar(maxSeconds, source) {
  const health = await ensureSidecar()
  if (!health?.ok) return null
  const limit = Number.isFinite(maxSeconds) ? Math.min(maxSeconds, settings.listenSeconds) : settings.listenSeconds
  try {
    const res = await fetch(`${SIDECAR_URL}/listen`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        maxSeconds: limit,
        silenceMs: settings.silenceMs,
        minSpeechMs: settings.minSpeechMs,
        noSpeechTimeout: Math.min(6, limit),
        gain: settings.gain,
        inputDevice: settings.inputDevice,
        source: source === 'system' ? 'system' : 'mic',
      }),
      signal: AbortSignal.timeout(Math.ceil(limit * 1000) + 30_000),
    })
    if (!res.ok) return null
    const data = await res.json()
    if (!data?.ok) return null
    return {
      ok: true,
      text: String(data.text ?? '').trim(),
      silent: data.silent === true,
      stoppedBy: data.stoppedBy ?? null,
      spokeSeconds: data.spokeSeconds ?? null,
      via: 'sensevoice',
    }
  } catch {
    return null
  }
}

/** 实时耳朵的 HTTP 小客户端。 */
async function liveRequest(pathname, { method = 'GET', body = null, timeoutMs = 3000 } = {}) {
  const opts = {
    method,
    signal: AbortSignal.timeout(timeoutMs),
  }
  if (body !== null) {
    opts.headers = { 'content-type': 'application/json' }
    opts.body = JSON.stringify(body)
  }
  const res = await fetch(`${SIDECAR_URL}${pathname}`, opts)
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data?.ok === false) throw new Error(data?.error || `live 返回 ${res.status}`)
  return data
}

function stopLiveWatcher() {
  if (livePollTimer) clearInterval(livePollTimer)
  livePollTimer = null
  livePollBusy = false
  liveBargeCandidate = null
}

function echoNormalize(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

/** 最长公共子串：partial 与当前朗读文本共享多少连续字。 */
function longestCommonSubstring(a, b) {
  if (!a || !b) return 0
  let prev = new Uint16Array(b.length + 1)
  let cur = new Uint16Array(b.length + 1)
  let best = 0
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        const v = prev[j - 1] + 1
        cur[j] = v
        if (v > best) best = v
      } else cur[j] = 0
    }
    const swap = prev; prev = cur; cur = swap; cur.fill(0)
  }
  return best
}

/** 自回声判定：partial 和正在念的文本有 ≥4 字、且达较短串 40% 的公共连续片段。 */
function isEchoLike(partial, spoken) {
  const a = echoNormalize(partial)
  const b = echoNormalize(spoken)
  if (a.length < 2 || b.length < 2) return { echo: false, shared: 0, ratio: 0, lenA: a.length }
  const shared = longestCommonSubstring(a, b)
  const ratio = shared / Math.min(a.length, b.length)
  return { echo: shared >= 4 && ratio >= 0.4, shared, ratio, lenA: a.length }
}

function attachAnchorFinal(turnId, text) {
  if (!voiceAnchors.length) return
  const hit = voiceAnchors.find((a) => a.text === '' && (turnId == null || a.turnId == null || a.turnId === turnId))
  if (hit) hit.text = String(text || '')
}

/** speech_start 的当下抓一帧：全屏图 + 前台窗口 + OCR。只存本地，模型需要时才看。 */
async function captureVoiceAnchor(ev) {
  if (voiceAnchorBusy) return
  voiceAnchorBusy = true
  try {
    let screen = null
    let foreground = null
    try {
      const wins = await eyeCall('/windows', { q: '' })
      foreground = (Array.isArray(wins.windows) ? wins.windows : []).find((w) => w.foreground) || null
    } catch { /* 眼识没起也不挡听 */ }
    try {
      screen = await eyeCall('/capture', { source: 'screen' })
    } catch { /* 同上 */ }
    let ocrText = ''
    let hints = []
    if (screen?.path) {
      try {
        const read = await eyeCall('/read', { source: 'file:' + screen.path, scale: 1 })
        ocrText = String(read.text || '')
        hints = (Array.isArray(read.lines) ? read.lines : [])
          .map((l) => String(l.text || ''))
          .filter((t) => /(正在讲话|正在发言|讲话|发言|麦克风|话筒|语音|主持|说话)/.test(t))
          .slice(0, 6)
      } catch { /* OCR 失败仍保留截图 */ }
    }
    const anchor = {
      id: ++voiceAnchorSeq,
      at: Date.now(),
      speechAt: ev?.at ?? null,
      turnId: ev?.turnId ?? null,
      screen: screen?.path || null,
      size: screen?.size || null,
      foreground: foreground ? {
        hwnd: foreground.hwnd, title: foreground.title, process: foreground.process,
        x: foreground.x, y: foreground.y, w: foreground.w, h: foreground.h,
      } : null,
      hints,
      ocrText: ocrText.slice(0, 1600),
      text: '',
    }
    voiceAnchors.unshift(anchor)
    if (voiceAnchors.length > 8) voiceAnchors.pop()
  } catch { /* 锚点是增强，不致命 */ } finally {
    voiceAnchorBusy = false
  }
}

/**
 * 每 ~70ms 问一次侧车。TTS 在播时见 speech_start 不再立刻杀：先等 live partial，
 * 与当前朗读文本比相似度——像自己（自回声）就忽略；不像（真人插话）才 kill。
 */
function startLiveWatcher(initialSeq = 0) {
  if (livePollTimer) return
  livePollSeq = Math.max(0, Number(initialSeq) || 0)
  livePollTimer = setInterval(async () => {
    if (livePollBusy) return
    livePollBusy = true
    try {
      const res = await fetch(`${SIDECAR_URL}/live?since=${livePollSeq}`, { signal: AbortSignal.timeout(1200) })
      if (!res.ok) return
      const data = await res.json()
      for (const ev of Array.isArray(data.events) ? data.events : []) {
        if (!(ev.seq > livePollSeq)) continue
        livePollSeq = ev.seq
        if (ev.type === 'speech_start') void captureVoiceAnchor(ev)
        else if (ev.type === 'final') attachAnchorFinal(ev.turnId, ev.text)
        if (ev.type === 'speech_start') {
          const active = latestSpeechToken()
          if (active && active.startedAt && ev.at >= active.startedAt) {
            liveBargeCandidate = { token: active, at: Date.now(), speechAt: ev.at }
          }
        }
      }
      if (liveBargeCandidate) {
        const token = liveBargeCandidate.token
        const stillActive = token && (speechTracks.legacy === token || speechTracks.main === token)
        if (!stillActive) {
          liveBargeCandidate = null
        } else {
          const age = Date.now() - liveBargeCandidate.at
          const partial = String(data.partial || '').trim()
          if (partial) {
            const activeTokens = Object.values(speechTracks).filter(Boolean)
            let likeness = { echo: false, shared: 0, ratio: 0, lenA: echoNormalize(partial).length }
            for (const activeToken of activeTokens) {
              const hit = isEchoLike(partial, String(activeToken.text || ''))
              if (hit.echo) { likeness = hit; break }
              if (hit.shared > likeness.shared) likeness = hit
            }
            if (likeness.echo) {
              try {
                appendFileSync(path.join(os.tmpdir(), 'six-senses-preview.log'),
                  `${new Date().toISOString()} prosody: echo_ignored shared=${likeness.shared} ratio=${likeness.ratio.toFixed(2)} partial=${JSON.stringify(partial.slice(0, 40))}\n`)
              } catch { /* log only */ }
              liveBargeCandidate = null
            } else if (likeness.lenA >= 4 && age >= 120) {
              try {
                appendFileSync(path.join(os.tmpdir(), 'six-senses-preview.log'),
                  `${new Date().toISOString()} prosody: barge_in after ${Date.now() - token.startedAt}ms shared=${likeness.shared} ratio=${likeness.ratio.toFixed(2)}\n`)
              } catch { /* log only */ }
              killCurrent()
              liveBargeCandidate = null
            }
          }
          if (liveBargeCandidate && age >= 1200) {
            // partial 太短或没等到：宁可让真人能打断（旧行为兜底）
            try {
              appendFileSync(path.join(os.tmpdir(), 'six-senses-preview.log'),
                `${new Date().toISOString()} prosody: barge_late_decision after ${Date.now() - token.startedAt}ms\n`)
            } catch { /* log only */ }
            killCurrent()
            liveBargeCandidate = null
          }
        }
      }
      if (!data.active) stopLiveWatcher()
    } catch { /* 瞬断不致命，下一拍再问 */ } finally {
      livePollBusy = false
    }
  }, 70)
}

function summarizeLiveSnapshot(data) {
  const lines = []
  const active = data.active ? '在听' : '没开'
  lines.push(`实时耳朵：${active}（${data.phase || 'idle'}）${data.error ? ' 错误：' + data.error : ''}`)
  if (data.active && data.startedAt && data.maxSeconds) {
    const leftMs = Math.max(0, Number(data.startedAt) + Number(data.maxSeconds) * 1000 - Date.now())
    const left = Math.ceil(leftMs / 1000)
    lines.push(`· 本次耳朵还剩 ${Math.floor(left / 60)}分${String(left % 60).padStart(2, '0')}秒；到点会自动停，剩得不多时再 voice_live start 续耳`)
  }
  for (const ev of Array.isArray(data.events) ? data.events : []) {
    if (ev.type === 'speech_start') lines.push(`· 开口（turn ${ev.turnId ?? '?'}）`)
    else if (ev.type === 'turn_hold') lines.push(`· 疑似没说完，先等 ${ev.holdMs ?? '?'}ms（${ev.reason || ''}）`)
    else if (ev.type === 'turn_resume') lines.push('· 又开口了，继续听')
    else if (ev.type === 'endpoint') lines.push('· 判定说完，开始转写')
    else if (ev.type === 'final') {
      const text = String(ev.text || '')
      const now = Date.now()
      recentSpoken = recentSpoken.filter((s) => now - s.at < 25000)
      const echo = text && recentSpoken.some((s) => isEchoLike(text, s.text).echo)
      lines.push(echo
        ? `· 说完：${text}（像是大肥鱼自己刚念过的回声，已忽略；这不一定是小观众说的）`
        : `· 说完：${text || '（没转出字）'}（转写 ${ev.asrAfterEndpointMs ?? '?'}ms）`)
    }
    else if (ev.type === 'expired') lines.push('· 到时自动停')
    else if (ev.type === 'stopped') lines.push('· 已停止')
  }
  if (data.active && data.partial) lines.push(`正在说：${data.partial}`)
  if (data.active && !data.events?.length && !data.partial && data.phase === 'listening') lines.push('（暂时没听到）')
  if (data.finalText && !data.events?.some?.((e) => e.type === 'final')) lines.push(`最近一句：${data.finalText}`)
  return lines.join('\n')
}

/** 等到 voice_live 的下一条 final。返回 {text, seq, data}；调用前必须是 active。 */
async function waitForNextLiveFinal(maxWaitMs = 60000, sinceSeq = null) {
  // 用 liveUiSeq 做持久游标：多轮时上一轮 final 之后到达的新 final 不会被吞掉。
  let since = Number.isFinite(Number(sinceSeq)) ? Math.max(0, Number(sinceSeq)) : liveUiSeq
  const deadline = Date.now() + Math.max(500, Math.min(60000, Number(maxWaitMs) || 15000))
  let snap = null
  while (Date.now() < deadline) {
    snap = await liveRequest(`/live?since=${since}`)
    if (!snap.active) throw new Error('voice_live 被关了')
    const finals = Array.isArray(snap.events) ? snap.events.filter((e) => e.type === 'final') : []
    if (finals.length) {
      const now = Date.now()
      recentSpoken = recentSpoken.filter((s) => now - s.at < 25000)
      const usable = finals.filter((e) => !recentSpoken.some((s) => isEchoLike(e.text || '', s.text).echo))
      if (usable.length) {
        const ev = usable[usable.length - 1]
        liveUiSeq = Math.max(liveUiSeq, Number(snap.seq) || 0)
        return { text: ev.text || '', seq: snap.seq, at: ev.at, data: snap }
      }
      // 全是 TTS 在 25s 内自己念过的文本 → 当回声 final 吃掉，继续等用户真正的下一句
      for (const e of finals) {
        try {
          appendFileSync(path.join(os.tmpdir(), 'six-senses-preview.log'),
            `${new Date().toISOString()} prosody: echo_final_ignored text=${JSON.stringify(String(e.text || '').slice(0, 40))}\n`)
        } catch { /* log only */ }
      }
      liveUiSeq = Math.max(liveUiSeq, Number(snap.seq) || 0)
      since = Number(snap.seq) || 0
      continue
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  if (!snap) {
    try { snap = await liveRequest('/live?since=0') } catch { /* fallthrough */ }
  }
  if (snap && !snap.active) throw new Error('voice_live 没开：先 voice_live start')
  throw new Error(`等了 ${maxWaitMs}ms 没等到 voice_live 的 final`)
}

/** 从累积缓冲中取一个可念的句子；没有句末标点但够长时，在最近的逗号/分号处断。 */
function takeSpeakablePiece(buffer) {
  const text = String(buffer || '')
  const m = text.match(/[。！？!?]/)
  if (m) {
    const i = m.index + 1
    return { piece: text.slice(0, i).trim(), rest: text.slice(i) }
  }
  // LLM 有时候一口气不写句号；攒到 50 字就在最近的逗号/分号/冒号处断，别一直等。
  if (text.length >= 50) {
    let cut = -1
    for (let i = Math.min(text.length - 1, 70); i >= 20; i--) {
      if ('，,；;：:'.includes(text[i])) { cut = i + 1; break }
    }
    if (cut < 0) cut = 50
    return { piece: text.slice(0, cut).trim(), rest: text.slice(cut) }
  }
  return null
}

/**
 * 语音回合的「脑子」：把用户话交给默认 LLM，流式取 text-delta，
 * 每凑出一句就 await 选中的声轨（默认 main=Xiaoyi；可 voice:"sub"）让它马上开念。
 * 等待播放时若被 barge-in（对应轨被 kill），runner 返回 -1 → abort LLM。
 */
async function voiceChatReply(ctx, userText, opts = {}) {
  const llm = ctx.get('llm')
  if (!llm || typeof llm.stream !== 'function') throw new Error('llm 服务不可用')
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.() || {}
  const provider = opts.provider || selection.provider || 'deepseek-account'
  const model = opts.model || selection.model || 'deepseek-flash'
  const maxTokens = Math.max(16, Math.min(400, Number(opts.maxTokens) || 120))
  const speak = opts.speak !== false
  const voiceTrack = opts.voice === 'sub' ? 'sub' : 'main'
  const controller = new AbortController()
  const baseSystem = '你是溯，用口语、短句直接回答。不要用 Markdown、列表、表情符号或括号动作；尽量两句话以内。'
  const historyText = String(opts.historyText || '').trim()
  const system = historyText
    ? baseSystem + '\n\n之前聊过的内容（保持连贯，不要复读）：\n' + historyText
    : baseSystem
  const options = {
    provider,
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
    system,
    maxTokens,
    signal: controller.signal,
  }
  if (selection.reasoningEffort) options.reasoningEffort = selection.reasoningEffort

  const t0 = Date.now()
  let firstTokenAt = null
  let firstSpeakAt = null
  let readDoneAt = null
  let full = ''
  let buffer = ''
  let spokenPieces = 0
  let interrupted = false
  let finishKind = ''
  let errorText = ''

  // 读流和播报解耦：主循环只负责不断从 LLM 收 delta、切句、入队；
  // speaker 在后台逐句 await 上一句播完再起下一句。播放期间 token 照常被读。
  const speechQueue = []
  let speechDone = false
  const speaker = (async () => {
    while (true) {
      if (interrupted) return
      if (speechQueue.length === 0) {
        if (speechDone) return
        await new Promise((resolve) => setTimeout(resolve, 15))
        continue
      }
      const piece = String(speechQueue.shift() || '').trim()
      if (!piece) continue
      if (firstSpeakAt === null) firstSpeakAt = Date.now()
      spokenPieces += 1
      if (!speak) continue
      const code = voiceTrack === 'sub'
        ? await runSpeechProsody({ text: piece, wait: true, volume: settings.volume })
        : await runSpeechMain({ text: piece, wait: true, volume: settings.volume })
      if (code !== 0) {
        interrupted = true
        speechQueue.length = 0
        try { controller.abort() } catch { /* */ }
        return
      }
    }
  })()
  const enqueue = (piece) => {
    const text = String(piece || '').trim()
    if (text) speechQueue.push(text)
  }

  let iter
  try {
    iter = await llm.stream(options)[Symbol.asyncIterator]()
    while (!interrupted) {
      const { value: chunk, done } = await iter.next()
      if (done) break
      if (!chunk) continue
      if (chunk.type === 'text-delta' && chunk.text) {
        if (firstTokenAt === null) firstTokenAt = Date.now()
        full += chunk.text
        buffer += chunk.text
        while (true) {
          const next = takeSpeakablePiece(buffer)
          if (!next) break
          buffer = next.rest
          if (next.piece) enqueue(next.piece)
        }
      } else if (chunk.type === 'finish') {
        finishKind = chunk.reason?.kind || ''
        if (finishKind === 'error' || finishKind === 'aborted') {
          errorText = chunk.reason?.failure?.message || finishKind
        }
      }
    }
    if (!interrupted && buffer.trim()) enqueue(buffer.trim())
    readDoneAt = Date.now()
  } catch (error) {
    if (!interrupted) errorText = error?.message || String(error)
  } finally {
    speechDone = true
    try { await iter?.return?.() } catch { /* iterator may already be closed */ }
    if (interrupted) {
      try { controller.abort() } catch { /* already aborted */ }
    }
    await speaker
  }

  return {
    ok: !errorText && !interrupted,
    heard: userText,
    reply: full.trim(),
    spokenPieces,
    interrupted,
    finishKind,
    error: interrupted ? null : (errorText || null),
    timings: {
      totalMs: Date.now() - t0,
      firstTokenMs: firstTokenAt === null ? null : firstTokenAt - t0,
      firstTtsCallMs: firstSpeakAt === null ? null : firstSpeakAt - t0,
      readDoneMs: readDoneAt === null ? null : readDoneAt - t0,
    },
    model: `${provider}/${model}`,
  }
}

/** LLM 出错/空回复时的口头兜底（不放任用户只看到一行 JSON 干等）。 */
async function speakVoiceErrorFallback(voice = 'main') {
  try {
    const text = '我这边卡了一下，你再说一遍好吗？'
    if (voice === 'sub') await runSpeechProsody({ text, wait: false, volume: settings.volume })
    else await runSpeechMain({ text, wait: false, volume: settings.volume })
  } catch { /* 连 TTS 也坏了就没办法了 */ }
}

function textTool({ name, description, parameters, execute }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    timeoutMs: 300_000,
    execute,
  }
}

export const name = 'dsh-six-senses'
export const inject = ['tools']

export function apply(ctx) {
  // 插件卸下时收掉侧车，别留孤儿进程
  ctx.effect(() => () => {
    stopLiveWatcher()
    if (prosodyProc && prosodyProc.exitCode === null) {
      try { prosodyProc.stdin.write('{"action":"quit"}\n') } catch { /* 已经退了 */ }
      const dying = prosodyProc
      setTimeout(() => { try { dying.kill() } catch { /* 已经退了 */ } }, 800)
    }
    prosodyProc = null
    prosodyReady = null
    failProsodyQueue('插件已卸载')
    if (sidecar && sidecar.exitCode === null) {
      try { sidecar.kill() } catch { /* 已经退了 */ }
    }
    sidecar = null
  }, 'dsh-six-senses: sidecar cleanup')

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: ROUTE,
      handler: async (req, res) => {
        const send = (status, payload) => {
          res.statusCode = status
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(payload))
        }
        try {
          if (req.method === 'GET') {
            const health = await sidecarHealth(800)
            // 侧车没起就顺手拉一把（不阻塞本次响应），下次刷新面板就有设备列表了
            if (!health?.ok) ensureSidecar().catch(() => {})
            const devices = health?.ok ? await listDevices() : (devicesCache.data ?? null)
            return send(200, {
              ok: true,
              settings: { ...settings },
              devices,
              speaking: hasActiveSpeech(),
              speakingTracks: Object.fromEntries(Object.entries(speechTracks).map(([name, token]) => [
                name, token ? { id: token.id, text: String(token.text || '').slice(0, 40) } : null,
              ])),
              monitoring: Boolean(devices?.monitoring),
              hearing: {
                engine: health?.ok ? 'sensevoice' : 'sapi',
                sidecar: health?.ok === true,
                loadedMs: health?.loadedMs ?? null,
                loadError: health?.loadError ?? null,
                modelDir: health?.modelDir ?? null,
                micWarm: health?.micWarm ?? null,
                micError: health?.micError ?? null,
              },
              eye: await eyeWatchStatus(),
              web: await webStatus(),
            })
          }
          if (req.method !== 'POST') return send(405, { ok: false, error: '只支持 GET / POST' })
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
          const action = body.action ?? ''
          if (action === 'settings') {
            const next = applySettingsPatch(body)
            // 常驻麦开关改的是侧车启动参数，得让它重开一次才生效
            if (body.warmMic !== undefined && sidecar) {
              try { sidecar.kill() } catch { /* 已经退了 */ }
              sidecar = null
            }
            // 只有监听确实开着，才按新参数重启；否则绝不能顺手把麦克风打开
            if (body.monitorGain !== undefined || body.monitorGate !== undefined) {
              let monitoring = false
              try {
                const res = await fetch(`${SIDECAR_URL}/devices`, { signal: AbortSignal.timeout(800) })
                if (res.ok) monitoring = (await res.json())?.monitoring === true
              } catch {
                monitoring = false
              }
              if (monitoring) {
                try {
                  await fetch(`${SIDECAR_URL}/monitor`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      action: 'start',
                      inputDevice: next.inputDevice,
                      outputDevice: next.outputDevice,
                      gain: next.monitorGain,
                      gate: next.monitorGate,
                    }),
                    signal: AbortSignal.timeout(8000),
                  })
                } catch {
                  // 侧车刚刚掉了，忽略
                }
              }
            }
            return send(200, { ok: true, settings: next })
          }
          if (action === 'monitor') {
            await ensureSidecar()
            const on = body.on === true
            try {
              const res = await fetch(`${SIDECAR_URL}/monitor`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  action: on ? 'start' : 'stop',
                  inputDevice: settings.inputDevice,
                  outputDevice: settings.outputDevice,
                  gain: settings.monitorGain,
                  gate: settings.monitorGate,
                }),
                signal: AbortSignal.timeout(10_000),
              })
              const data = await res.json()
              return send(200, { ok: true, monitoring: Boolean(data.monitoring), error: data.error ?? null })
            } catch (error) {
              return send(200, { ok: false, monitoring: false, error: String(error?.message ?? error) })
            }
          }
          if (action === 'preview') {
            const text = String(body.text ?? '你好，这是试听。我是溯。').slice(0, 200)
            try {
              appendFileSync(path.join(os.tmpdir(), 'six-senses-preview.log'),
                `${new Date().toISOString()} preview engine=prosody textLen=${text.length}\n`)
            } catch { /* log only */ }
            const code = await runSpeechProsody({ text, wait: true })
            return send(200, { ok: code === 0, error: code === 0 ? null : lastProsodyError })
          }
          if (action === 'web-start') {
            await webStart()
            return send(200, { ok: true, web: await webStatus() })
          }
          if (action === 'web-stop') {
            await webStop()
            return send(200, { ok: true, web: await webStatus() })
          }
          if (action === 'eye-start') {
            const data = await eyeCall('/watch/start', {
              source: String(body.source || 'screen'),
              fps: Number(body.fps) || 3,
              seconds: Number(body.seconds) || 15,
            })
            return send(200, { ok: true, eye: data })
          }
          if (action === 'eye-stop') {
            await eyeCall('/watch/stop', {})
            return send(200, { ok: true, eye: await eyeWatchStatus() })
          }
          if (action === 'listen') {
            const seconds = Math.max(1, Math.min(30, Number(body.seconds) || 8))
            const fast = await listenViaSidecar(seconds, source)
            if (fast) return send(200, { ok: true, heard: { text: fast.text, via: fast.via, stoppedBy: fast.stoppedBy, spokeSeconds: fast.spokeSeconds } })
            const heard = await listenAudio({ seconds })
            return send(200, { ok: true, heard })
          }
          if (action === 'stop') {
            const was = hasActiveSpeech()
            killCurrent()
            return send(200, { ok: true, was })
          }
          return send(400, { ok: false, error: `未知 action：${action}` })
        } catch (error) {
          return send(500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-six-senses: route')
  })

  ctx.tools.register(textTool({
    name: 'voice_speak',
    description: '声音（嘴/表达，不是第六识）：默认 voice="main" 是大肥鱼的新声线——Edge TTS Xiaoyi 自然少女声（zh-CN-XiaoyiNeural，+6%），在线合成；voice="sub" 是留给 voice-ears 子代理的原溯之音机械声（本地 FS2 + AISHELL 语气谱 + ONNX，首次约10秒、热态约2秒）。main 和 sub 是两条可同时播放的独立声轨，互不打断；同一声轨上新调用打断上一句。wait=false 立即返回、true 等播完。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: 'What to say. Plain text; punctuation drives pauses.' },
        volume: { type: 'number', description: 'Loudness 0-100. Defaults to the panel setting.' },
        wait: { type: 'boolean', description: 'Wait until the sentence finishes before returning. Default false.' },
        voice: { type: 'string', enum: ['main', 'sub'], description: '声线：main（默认，大肥鱼的 Xiaoyi 自然少女声，Edge TTS）；sub（voice-ears 子代理用的旧溯之音机械声）。两轨可以同时出声。' },
      },
      required: ['text'],
    },
    async execute(args) {
      const text = String(args?.text ?? '').trim()
      if (!text) throw new Error('text 不能为空')
      if (text.length > MAX_CHARS) throw new Error(`一次最多 ${MAX_CHARS} 字，这段是 ${text.length} 字`)
      const volume = args?.volume === undefined ? settings.volume : Math.max(0, Math.min(100, Number(args.volume)))
      const wait = args?.wait === true
      const voice = args?.voice === 'sub' ? 'sub' : 'main'
      const code = voice === 'sub'
        ? await runSpeechProsody({ text, volume, wait })
        : await runSpeechMain({ text, volume, wait })
      if (!wait) return `开始朗读（${voice === 'sub' ? '旧声线／子代理' : 'Xiaoyi／主声线'}，${text.length} 字）`
      if (code !== 0) return `朗读失败（code=${code}）${lastProsodyError ? `：${lastProsodyError}` : ''}`
      return `朗读完成（${voice === 'sub' ? '旧声线／子代理' : 'Xiaoyi／主声线'}，${text.length} 字）`
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_read',
    description: '眼识 · 读字（不塞图）：Windows 本地 OCR 读 screen / window:<hwnd> / file:<path> / clipboard，返回全文 + 归一化行框，几十 token 而不是图片 token。不知道 hwnd 先 senses_windows。默认 2x 灰度；小字可 scale=3；consensus=true 会换一个尺度再读一遍，返回 0–1 的 agreement（不达标时附另一遍读法，约2倍耗时）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source: { type: 'string', description: 'Where to look: "screen", "window:<hwnd>" (ids from senses_windows), "file:<path>" (png/jpg), or "clipboard".' },
        region: {
          type: 'object',
          description: 'Optional crop inside the source, normalized 0-1 relative to it.',
          properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } },
        },
        scale: { type: 'number', description: 'Upscale factor before OCR, 1-3. Default 2 (grayscale); use 3 for small UI text.' },
        consensus: { type: 'boolean', description: 'Optional: run a second OCR pass at another scale and report agreement (0-1). Costs about 2x time.' },
      },
      required: ['source'],
    },
    async execute(args) {
      const source = String(args?.source ?? 'screen').trim() || 'screen'
      const data = await eyeCall('/read', { source, region: args?.region, unit: 'norm', scale: args?.scale ?? 2, consensus: args?.consensus === true })
      const size = Array.isArray(data.size) ? `${data.size[0]}x${data.size[1]}` : '?'
      const ms = data?.ms?.total ?? '?'
      const body = String(data.text ?? '').trim()
      const cons = data.consensus
      const consText = cons ? `，两遍一致度 ${Math.round(cons.similarity * 100)}%` : ''
      const altNote = cons && cons.similarity < 0.9
        ? `\n（两遍读法不一致；另一遍：${String(cons.alt_text ?? '').trim().slice(0, 500)}）`
        : ''
      if (!body) return `（${data.source_name} ${size}：没读到文字，${ms}ms${consText}）${altNote}`
      const head = `（${data.source_name} ${size}，${data.chars} 字，${ms}ms${consText}）`
      return `${head}\n${body}${altNote}`
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_state',
    description: '眼识 · 像素采样：不读字，直接报数字——平均色、亮度（min/mean/max/σ）、对比、主色占比、耗时；可给 region 和 points（[{x,y}] 归一化采样点，返回各自 hex）。最便宜，适合「红了没 / 进度条多满 / 这块亮不亮」。读字用 senses_read。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source: { type: 'string', description: 'Where to look: "screen", "window:<hwnd>", "file:<path>", or "clipboard".' },
        region: {
          type: 'object',
          description: 'Crop to sample, normalized 0-1 relative to the source.',
          properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } },
        },
        points: {
          type: 'array',
          description: 'Optional sample points, normalized inside the (cropped) source: [{x,y}]. Each returns its hex color.',
          items: {
            type: 'object',
            properties: { x: { type: 'number' }, y: { type: 'number' } },
          },
        },
      },
      required: ['source'],
    },
    async execute(args) {
      const source = String(args?.source ?? 'screen').trim() || 'screen'
      const data = await eyeCall('/state', { source, region: args?.region, unit: 'norm', points: args?.points })
      const parts = []
      if (data.mean) parts.push(`平均 ${data.mean}`)
      if (data.luma && typeof data.luma === 'object') {
        const l = data.luma
        const spread = l.std != null ? `，σ${l.std}` : ''
        parts.push(`亮度 ${l.mean ?? '?'}（${l.min ?? '?'}–${l.max ?? '?'}${spread}）`)
      }
      if (data.contrast != null) parts.push(`对比 ${data.contrast}`)
      if (Array.isArray(data.colors)) {
        const colors = data.colors.slice(0, 3).map((c) => {
          if (typeof c === 'string') return c
          const share = c?.share != null ? ` ${Math.round(Number(c.share) * 100)}%` : ''
          return `${c?.hex ?? '?'}${share}`
        })
        if (colors.length) parts.push(`主色 ${colors.join(' / ')}`)
      }
      if (Array.isArray(data.points) && data.points.length) {
        parts.push(`点 ${data.points.map((p) => `(${p.x},${p.y})=${p.hex}`).join('；')}`)
      }
      const took = data.ms != null ? `，${data.ms}ms` : ''
      return `（${data.source_name ?? source}${took}）${parts.join('，') || JSON.stringify(data).slice(0, 200)}`
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_capture',
    description: '眼识 · 截屏兜底：抓 window / screen / file / clipboard 的实际画面，存到磁盘并返回路径（看布局、颜色、也许只有图能答的问题）。读图很贵：先试 senses_read / senses_state；真需要图才用这个，再对路径 read_image。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source: { type: 'string', description: 'Where to look: "screen", "window:<hwnd>", "file:<path>", or "clipboard".' },
        region: {
          type: 'object',
          description: 'Optional crop, normalized 0-1 relative to the source.',
          properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } },
        },
      },
      required: ['source'],
    },
    async execute(args) {
      const source = String(args?.source ?? 'screen').trim() || 'screen'
      const data = await eyeCall('/capture', { source, region: args?.region, unit: 'norm' })
      return `已保存 ${data.path}（${data.size?.[0]}x${data.size?.[1]}，${Math.round((data.bytes ?? 0) / 1024)} KB）`
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_windows',
    description: '眼识 · 窗口列表：列可见顶层窗口的 hwnd、标题、位置尺寸、进程、是否 foreground；用 q 按标题片段过滤。拿 "window:<hwnd>" 给 senses_read / senses_state / senses_capture / hands_act 用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        q: { type: 'string', description: 'Title fragment to filter by (case-insensitive). Empty lists all.' },
      },
    },
    async execute(args) {
      const data = await eyeCall('/windows', { q: String(args?.q ?? '') })
      const rows = Array.isArray(data.windows) ? data.windows : []
      if (!rows.length) return '没有匹配的窗口'
      return rows
        .slice(0, 30)
        .map((w) => `[${w.hwnd}] ${w.title}  ${w.w ?? '?'}x${w.h ?? '?'} @${w.x ?? '?'},${w.y ?? '?'}`)
        .join('\n')
    },
  }))

  ctx.tools.register(textTool({
    name: 'web_shell',
    description: 'Drive a dedicated Edge browser over the DevTools protocol: start/stop it, list every clickable thing on the page (with text and page coordinates), and click by text. The browser is a separate instance with its own profile — the user\'s daily browser is untouched, and nothing runs until "start". Use this instead of guessing screen coordinates when the task is on a web page.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'list', 'click', 'navigate'], description: 'start launches the dedicated browser (optionally at `text` as a URL); stop kills it; list returns clickables; click clicks the element whose text matches `text`; navigate opens `text` as a URL in that browser.' },
        text: { type: 'string', description: 'For action=click: a fragment of the element text or aria-label. For action=navigate or start: the URL to open.' },
        limit: { type: 'integer', description: 'For action=list: max items to return (default 40).' },
      },
      required: ['action'],
    },
    async execute(args) {
      const action = String(args?.action ?? '').trim()
      if (action === 'start') {
        const r = await webStart(args?.text)
        const home = String(args?.text || settings.webStartUrl || '').trim()
        return `浏览器就绪（${r.browser}${r.already ? '，本来就在跑' : ''}）${home ? '，主页 ' + home : ''}。`
      }
      if (action === 'navigate') {
        const url = String(args?.text ?? '').trim()
        if (!url) throw new Error('要指定网址')
        await cdpEval('NAV:' + url)
        const data = await cdpEval(CLICKABLE_JS)
        return `打开了 ${data?.title || url}（${data?.items?.length || 0} 个可点的）`
      }
      if (action === 'stop') {
        await webStop()
        return '浏览器已关，内存还回去了。'
      }
      if (action === 'list') {
        const data = await cdpEval(CLICKABLE_JS)
        if (!data) throw new Error('页面上没读到东西')
        const items = Array.isArray(data.items) ? data.items.slice(0, Number(args?.limit) || 40) : []
        if (!items.length) return `（${data.title}）页面上没找到可点的东西`
        const rows = items.map((it, i) => `${i + 1}. [${it.tag}] ${it.text}  (${it.x},${it.y})`)
        return `页面：${data.title}\n${data.url}\n共 ${items.length} 个可点：\n${rows.join('\n')}`
      }
      if (action === 'click') {
        const needle = String(args?.text ?? '').trim()
        if (!needle) throw new Error('要指定 text')
        const data = await cdpEval(CLICKABLE_JS)
        const items = Array.isArray(data?.items) ? data.items : []
        const hit = items.find((it) => it.text.includes(needle)) || items.find((it) => needle.includes(it.text))
        if (!hit) return `页面上没找到含「${needle}」的可点元素（共 ${items.length} 个）`
        await cdpEval(`CLICK:${hit.x}:${hit.y}`)
        return `点了「${hit.text}」（${hit.tag}，页面坐标 ${hit.x},${hit.y}）`
      }
      throw new Error(`未知 action：${action}`)
    },
  }))

  ctx.tools.register(textTool({
    name: 'hands_act',
    description: '身识 · hands_act（手和脚都归这里）：最底层兜底——Windows SendInput 合成键鼠。支持 click / rightclick / drag / scroll / move / type / key / focus；鼠标移动带缓动贝塞尔轨迹。坐标可绝对 x,y，或 window 标题 + nx/ny 归一化（避免自己算）；type 走剪贴板中文稳。它不读屏，先配 senses_read / senses_windows。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['click', 'rightclick', 'type', 'key', 'focus', 'scroll', 'drag', 'move'], description: 'click/rightclick a point; drag from x,y to toX,toY; scroll by delta notches; move the cursor; type text; send a key combo; focus a window.' },
        window: { type: 'string', description: 'Title fragment of the target window. For click it is used to compute nx/ny into screen pixels; for focus it is the window to bring forward.' },
        nx: { type: 'number', description: 'Normalized x inside the window (0-1), as returned by eye reading.' },
        ny: { type: 'number', description: 'Normalized y inside the window (0-1).' },
        x: { type: 'integer', description: 'Absolute screen x, when not using window + nx.' },
        y: { type: 'integer', description: 'Absolute screen y.' },
        text: { type: 'string', description: 'For action=type.' },
        key: { type: 'string', description: 'For action=key, e.g. "ctrl+s", "alt+F4", "enter".' },
        double: { type: 'boolean', description: 'Double click. Default false.' },
        toX: { type: 'integer', description: 'For action=drag: absolute target screen x.' },
        toY: { type: 'integer', description: 'For action=drag: absolute target screen y.' },
        toNx: { type: 'number', description: 'For action=drag with window: normalized target x (0-1).' },
        toNy: { type: 'number', description: 'For action=drag with window: normalized target y (0-1).' },
        delta: { type: 'integer', description: 'For action=scroll: wheel notches, positive=up, negative=down.' },
      },
      required: ['action'],
    },
    async execute(args) {
      const action = String(args?.action ?? '').trim()
      let hwnd = null
      let windowInfo = null
      if (args?.window) {
        const data = await eyeCall('/windows', { q: String(args.window) })
        const hit = (Array.isArray(data.windows) ? data.windows : [])[0]
        if (!hit) return `没找到窗口「${args.window}」`
        windowInfo = hit
        hwnd = hit.hwnd
      }
      if (action === 'focus' && !hwnd) return 'focus 要给 window 指定要提到的窗口'
      if (action === 'type' && !args?.text) return 'type 要给 text'
      if (action === 'key' && !args?.key) return 'key 要给 key（如 ctrl+s）'
      let x = args?.x
      let y = args?.y
      let toX = args?.toX
      let toY = args?.toY
      const needXY = action === 'click' || action === 'rightclick' || action === 'drag' || action === 'move'
      if ((needXY || action === 'scroll') && windowInfo && args?.nx != null && args?.ny != null) {
        if (!windowInfo.w) return '拿不到窗口尺寸'
        x = Math.round(windowInfo.x + Number(args.nx) * windowInfo.w)
        y = Math.round(windowInfo.y + Number(args.ny) * windowInfo.h)
      }
      if (needXY && (x == null || y == null)) return `${action} 要给 x/y，或 window + nx/ny`
      if (windowInfo && args?.toNx != null && args?.toNy != null) {
        if (!windowInfo.w) return '拿不到窗口尺寸'
        toX = Math.round(windowInfo.x + Number(args.toNx) * windowInfo.w)
        toY = Math.round(windowInfo.y + Number(args.toNy) * windowInfo.h)
      }
      if (action === 'drag' && (toX == null || toY == null)) return 'drag 还要给 toX/toY（或 window + toNx/toNy）'
      if (action === 'scroll' && args?.delta == null) return 'scroll 要给 delta（格数，正=上滚）'
      const argv = [HANDS_SCRIPT, action]
      if (hwnd) argv.push('--hwnd', String(hwnd))
      if (x != null && y != null) argv.push('--x', String(Math.round(x)), '--y', String(Math.round(y)))
      if (toX != null) argv.push('--to-x', String(Math.round(toX)))
      if (toY != null) argv.push('--to-y', String(Math.round(toY)))
      if (args?.delta != null) argv.push('--delta', String(Math.round(Number(args.delta))))
      if (args?.text) argv.push('--text', String(args.text))
      if (args?.key) argv.push('--key', String(args.key))
      if (args?.double === true) argv.push('--double')
      const run = await new Promise((resolve) => {
        const child = spawn(pythonPath(), argv, {
          stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        })
        let stderr = ''
        child.stderr?.on('data', (d) => { stderr += String(d) })
        child.stdout?.on('data', () => {})
        child.once('error', (error) => resolve({ code: -1, stderr: String(error) }))
        child.once('exit', (value) => resolve({ code: value ?? -1, stderr }))
      })
      if (run.code !== 0) {
        const detail = run.stderr.trim().split('\n').slice(-2).join(' / ').slice(0, 400)
        return `手没动成（退出码 ${run.code}）${detail ? '：' + detail : ''}`
      }
      if (action === 'click') return `点了 (${x},${y})${args?.double ? '，双击' : ''}（带鼠标轨迹）`
      if (action === 'rightclick') return `右键了 (${x},${y})（带鼠标轨迹）`
      if (action === 'scroll') return `滚了 ${args.delta} 格（正=上）`
      if (action === 'drag') return `从 (${x},${y}) 拖到 (${toX},${toY})（带轨迹）`
      if (action === 'move') return `鼠标移到 (${x},${y})（带轨迹）`
      if (action === 'type') return `输入了 ${String(args?.text ?? '').length} 个字`
      if (action === 'key') return `按了 ${args?.key}`
      return `已把「${args?.window ?? ''}」提到前面`
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_find',
    description: '眼识 · 找字定位：在 window/screen/file 里 OCR（默认 2x 灰度）找一段文字（忽略空格），返回命中行的归一化中心/框，可直接喂给 hands_act 的 window+nx/ny。不知道按钮在哪就用它，比截图便宜。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source: { type: 'string', description: 'Where to look: "screen", "window:<hwnd>", "file:<path>", or "clipboard".' },
        text: { type: 'string', description: 'Text to look for. Matching ignores spaces.' },
        region: { type: 'object', description: 'Optional crop inside the source, normalized 0-1.', properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } } },
        scale: { type: 'number', description: 'Upscale before OCR, 1-3. Use 2 for small UI text.' },
      },
      required: ['source', 'text'],
    },
    async execute(args) {
      const source = String(args?.source ?? 'screen').trim() || 'screen'
      const text = String(args?.text ?? '').trim()
      if (!text) throw new Error('text 不能为空')
      // 默认放大 2 倍：1 倍时界面小字基本认不出来（今天踩过）
      const data = await eyeCall('/find', { source, text, region: args?.region, unit: 'norm', scale: args?.scale ?? 2 })
      if (!data.found) return `（${data.source_name ?? source}）没找到「${text}」，扫了 ${data.lines_scanned} 行`
      const line = data.line || {}
      const cx = (line.x + line.w / 2).toFixed(3)
      const cy = (line.y + line.h / 2).toFixed(3)
      return `「${line.text}」在 (${cx},${cy})，框 ${line.w.toFixed(3)}x${line.h.toFixed(3)}（归一化）`
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_watch',
    description: '眼识 · 盯变化：start 后后台按 fps 抓屏，帧差只在变了的块上 OCR；poll 告诉「变了没、变了的地方现在写着什么」，几十 token/次。适合等待屏幕某处变化，不用一直截图瞪着眼。seconds 到点自动停；无人 poll 不记录，不是录屏器。start/poll/stop。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['start', 'poll', 'stop'], description: 'start begins watching (replaces any previous watch); poll returns what changed since the last poll; stop ends it.' },
        source: { type: 'string', description: 'Only for start: "screen" or "window:<hwnd>". Default screen.' },
        fps: { type: 'number', description: 'Only for start: frames per second to sample, 0.5-10. Default 5. Higher only helps catch very fast changes.' },
        seconds: { type: 'number', description: 'Only for start: stop automatically after this many seconds (5-3600, default 15). The safety net so a forgotten watch does not run forever.' },
      },
      required: ['action'],
    },
    async execute(args) {
      const action = String(args?.action ?? '').trim()
      if (action === 'start') {
        const source = String(args?.source ?? 'screen').trim() || 'screen'
        const data = await eyeCall('/watch/start', { source, fps: args?.fps, seconds: args?.seconds ?? 15 })
        return `开始盯着 ${data.source}（${data.fps} 帧/秒，${data.stops_at} 自动停）。变了我在下次 poll 里告诉你。`
      }
      if (action === 'stop') {
        await eyeCall('/watch/stop', {})
        return '不盯了。'
      }
      if (action === 'poll') {
        const data = await eyeCall('/watch/poll', {})
        if (data.error) return `眼识报了错：${data.error}`
        if (!data.changed) {
          const quiet = data.quiet_for == null ? '' : `，已经静了 ${data.quiet_for} 秒`
          return `没变（累计变化 ${data.changes} 次${quiet}）`
        }
        const rects = (data.rects || []).length
        const body = String(data.text ?? '').trim()
        return `变了（${rects} 块，累计 ${data.changes} 次）：\n${body || '（那块没读到字，只有像素在动）'}`
      }
      throw new Error(`未知 action：${action}`)
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_listen',
    description: '耳识 · 听一段：从默认麦克风（source=mic）或系统环回（source=system）听 seconds 秒并转文字。本地 SenseVoice，离线；侧车不可用时退 Windows 中文识别器。调用会阻塞整个窗口（4-10 秒），先说一句再调；静音返回空（近静音会过滤，模型在纯静音上会胡编）。这是短听写，要一直常听请用 voice_live。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        seconds: { type: 'integer', description: 'How long to listen, 1-30 seconds. Default 8.' },
        source: { type: 'string', enum: ['mic', 'system'], description: 'mic (default) listens to the user through the microphone; system listens to whatever the computer is playing, via WASAPI loopback — no microphone, no room echo.' },
      },
    },
    async execute(args) {
      const seconds = Math.max(1, Math.min(30, Number(args?.seconds) || 8))
      const source = args?.source === 'system' ? 'system' : 'mic'
      // 先走侧车（SenseVoice + VAD 断句），不行再退回系统识别器
      const fast = await listenViaSidecar(seconds, source)
      if (fast) {
        if (!fast.text) {
          if (!fast.spokeSeconds || fast.spokeSeconds < 0.2) {
            return source === 'system'
              ? `听了 ${Math.min(6, seconds)} 秒，电脑这边没在放声音。`
              : `等了 ${Math.min(6, seconds)} 秒，没听到有人说话。`
          }
          return `听到约 ${fast.spokeSeconds} 秒人声，但没转出文字。`
        }
        const tail = fast.stoppedBy === 'silence' ? '（说完自动停）' : ''
        return `听到：${fast.text}${tail}`
      }
      const heard = await listenAudio({ seconds })
      if (!heard.ok) throw new Error(heard.error || '听写失败')
      if (!heard.text) return `听了 ${seconds} 秒，没听到可识别的语音。`
      return `听了 ${seconds} 秒，听到：${heard.text}`
    },
  }))

  ctx.tools.register(textTool({
    name: 'voice_stop',
    description: '声音 · 打断当前这句朗读。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    async execute() {
      const was = hasActiveSpeech()
      killCurrent()
      return was ? '已停。' : '本来就没在说话。'
    },
  }))

  ctx.tools.register(textTool({
    name: 'voice_live',
    description: '耳识 · 实时耳朵：start 常听（source 默认 mic，system 听电脑声音）；侧车 VAD 判开口/说完，约每 0.3 秒刷 partial，说完给 final；你插话约 0.44 秒停我当前朗读，外放自回声用相似度门控忽略。每次 speech_start 自动记 voice_anchor（截图+前台窗口+OCR）。poll 看新事件/半截，stop 收耳。先 start，不要和 senses_listen 同时开。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['start', 'poll', 'stop'], description: 'start 开始常听；poll 看新事件/半截；stop 停止。' },
        since: { type: 'integer', description: 'poll 用：从这个事件序号之后看。一般不用填。' },
        source: { type: 'string', enum: ['mic', 'system'], description: 'start 用：mic=用户说话（默认）；system=听电脑正在放的声音（测试/监听见）。' },
        maxSeconds: { type: 'integer', description: 'start 用：这次耳朵最多听多少秒（15–1800，默认1800＝30分钟）。到时自动停，可在剩余不多时再 start 续耳。' },
        waitMs: { type: 'integer', description: 'poll 用：最多等这么多毫秒，等到一条新的 final（说完）或超时才返回。0=立即返回。' },
      },
      required: ['action'],
    },
    async execute(args) {
      const action = String(args?.action ?? '').trim()
      if (action === 'start') {
        const health = await ensureSidecar()
        if (!health?.ok) throw new Error('语音侧车没就绪：' + (health?.loadError || '启动失败'))
        const maxSeconds = Math.max(15, Math.min(VOICE_LIVE_MAX_SECONDS, Math.round(Number(args?.maxSeconds) || VOICE_LIVE_DEFAULT_SECONDS)))
        const data = await liveRequest('/live/start', {
          method: 'POST',
          body: {
            silenceMs: Math.min(settings.silenceMs, 700),
            minSpeechMs: Math.min(120, settings.minSpeechMs),
            partialIntervalMs: 300,
            maxSeconds,
            gain: settings.gain,
            inputDevice: settings.inputDevice,
            source: args?.source === 'system' ? 'system' : 'mic',
          },
          timeoutMs: 5000,
        })
        liveUiSeq = 0
        // 续耳不丢回声记忆：25秒内刚念过的话仍可用来认出自回声。
        recentSpoken = recentSpoken.filter((s) => Date.now() - s.at < 25000)
        startLiveWatcher(0)
        return `实时耳朵开了（本次最多听 ${maxSeconds} 秒，约 ${Math.floor(maxSeconds / 60)} 分 ${maxSeconds % 60} 秒；到时会自动停，可再 start 续耳；说话自动判说完）。我在说话时你一开口，我会立刻停。\n` + summarizeLiveSnapshot(data)
      }
      if (action === 'stop') {
        let data = null
        try {
          data = await liveRequest('/live/stop', { method: 'POST', body: {}, timeoutMs: 5000 })
        } catch { /* 侧车可能已经掉了 */ }
        stopLiveWatcher()
        const last = data?.finalText ? ` 最后一句：${data.finalText}` : ''
        return `实时耳朵关了。${last}`
      }
      if (action === 'poll') {
        const since = Number.isFinite(Number(args?.since)) ? Math.max(0, Number(args.since)) : liveUiSeq
        const waitMs = Math.max(0, Math.min(60000, Number(args?.waitMs) || 0))
        let data = await liveRequest(`/live?since=${since}`)
        const deadline = Date.now() + waitMs
        while (waitMs > 0 && Date.now() < deadline && data.active
          && !(Array.isArray(data.events) && data.events.some((e) => e.type === 'final'))) {
          await new Promise((resolve) => setTimeout(resolve, 120))
          data = await liveRequest(`/live?since=${since}`)
        }
        liveUiSeq = Math.max(liveUiSeq, Number(data.seq) || 0)
        if (data.active && !livePollTimer) startLiveWatcher(data.seq)
        return summarizeLiveSnapshot(data)
      }
      throw new Error(`未知 action：${action}`)
    },
  }))

  ctx.tools.register(textTool({
    name: 'voice_chat',
    description: '语音对话 · 单轮：给 text 直接用默认 LLM 生成回复；不给 text 就等当前 voice_live 的下一条 final 当用户的话。按句流式取 delta，一句齐就交 TTS 开念（边生成边念），读流和播放并发；用户开口触发 barge-in 会停 TTS 并 abort LLM。LLM 出错或空回复有口头兜底。返回 JSON，不写入主会话。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '用户的话。省略则等 voice_live 的 final。' },
        waitMs: { type: 'integer', description: '等 voice_live final 的最长毫秒，默认 60000。' },
        maxTokens: { type: 'integer', description: '回复上限，默认 120。' },
        speak: { type: 'boolean', description: '是否念出来，默认 true。false 只做 LLM 测试。' },
        model: { type: 'string', description: '可选：临时覆盖默认模型（一般不用填；测试对比用）。' },
        voice: { type: 'string', enum: ['main', 'sub'], description: '声线：main（默认，Xiaoyi 自然少女声）或 sub（旧溯之音机械声）。' },
      },
    },
    async execute(args) {
      let heard = String(args?.text ?? '').trim()
      if (!heard) {
        const fin = await waitForNextLiveFinal(args?.waitMs ?? 60000)
        heard = String(fin.text ?? '').trim()
        if (!heard) throw new Error('voice_live 的 final 是空的')
      }
      let result
      try {
        result = await voiceChatReply(ctx, heard, {
          maxTokens: args?.maxTokens,
          speak: args?.speak !== false,
          model: args?.model,
          voice: args?.voice,
        })
      } catch (error) {
        if (args?.speak !== false) await speakVoiceErrorFallback(args?.voice)
        throw error
      }
      if (args?.speak !== false && !result.interrupted && (!result.ok || !String(result.reply || '').trim())) {
        await speakVoiceErrorFallback(args?.voice)
      }
      return JSON.stringify(result, null, 2)
    },
  }))

  ctx.tools.register(textTool({
    name: 'voice_conversation',
    description: '语音对话 · 多轮：voice_live 开着时，每轮等 final → LLM 流式回 → 逐句 TTS → 再等下一句；带最近 4 轮上下文。turns 默认3、timeoutSec 默认120、maxTokens 默认120。说「停/停下/别说了/结束」提前收；默认结束后自动关耳（closeAfter=false 可保留）。会阻塞到轮数或时限。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        turns: { type: 'integer', description: '最多自动回几轮，1-10，默认3。' },
        timeoutSec: { type: 'integer', description: '总时限秒，10-600，默认120。' },
        maxTokens: { type: 'integer', description: '每轮回复上限，默认120。' },
        closeAfter: { type: 'boolean', description: '结束后自动 voice_live stop（默认 true）；还想接着听就传 false。' },
        voice: { type: 'string', enum: ['main', 'sub'], description: '声线：main（默认，Xiaoyi 自然少女声）或 sub（旧溯之音机械声）。' },
      },
    },
    async execute(args) {
      const maxTurns = Math.max(1, Math.min(10, Number(args?.turns) || 3))
      const timeoutSec = Math.max(10, Math.min(600, Number(args?.timeoutSec) || 120))
      const maxTokens = Math.max(16, Math.min(400, Number(args?.maxTokens) || 120))
      const deadline = Date.now() + timeoutSec * 1000
      const initial = await liveRequest('/live?since=0')
      if (!initial.active) throw new Error('先用 voice_live action=start 把耳朵打开（source=mic）')
      if (!livePollTimer) startLiveWatcher(Number(initial.seq) || 0)
      const results = []
      const history = []
      let stopReason = 'turns'
      let attempts = 0
      while (results.filter((r) => r.replied).length < maxTurns) {
        attempts += 1
        if (attempts > maxTurns * 3 + 2) { stopReason = 'too-many-empty'; break }
        const remain = deadline - Date.now()
        if (remain <= 0) { stopReason = 'timeout'; break }
        let fin
        try {
          fin = await waitForNextLiveFinal(Math.min(60000, remain))
        } catch (error) {
          stopReason = /没等到/.test(String(error?.message || error)) ? 'timeout' : 'error'
          results.push({ error: String(error?.message || error) })
          break
        }
        const heard = String(fin.text || '').trim()
        if (!heard) continue
        if (/^(停|停下|停一下|别说了|不要说了|结束|不聊了|拜拜|再见)[。！？!?.~～]*$/u.test(heard)) {
          stopReason = 'stop-word'
          results.push({ heard, stopped: true })
          break
        }
        const historyText = history.slice(-4).map((h) => `用户：${h.heard}\n溯：${h.reply}`).join('\n')
        let r
        try {
          r = await voiceChatReply(ctx, heard, { maxTokens, historyText, voice: args?.voice })
        } catch (error) {
          results.push({ heard, error: String(error?.message || error) })
          stopReason = 'error'
          await speakVoiceErrorFallback(args?.voice)
          break
        }
        results.push({
          heard,
          reply: r.reply,
          replied: true,
          interrupted: r.interrupted,
          spokenPieces: r.spokenPieces,
          timings: r.timings,
          error: r.error,
        })
        history.push({ heard, reply: r.reply })
        if (r.error || !String(r.reply || '').trim()) {
          stopReason = 'error'
          await speakVoiceErrorFallback(args?.voice)
          break
        }
      }
      const stats = results.filter((r) => r.replied)
      let liveClosed = false
      if (args?.closeAfter !== false) {
        try {
          await liveRequest('/live/stop', { method: 'POST', body: {}, timeoutMs: 5000 })
          stopLiveWatcher()
          liveClosed = true
        } catch { /* 侧车可能已经停了 */ }
      }
      return JSON.stringify({
        ok: stopReason === 'turns' || stopReason === 'timeout' || stopReason === 'stop-word',
        stopReason,
        turnsReplied: stats.length,
        liveClosed,
        results,
      }, null, 2)
    },
  }))

  ctx.tools.register(textTool({
    name: 'voice_anchor',
    description: '眼识×耳识 · 听声看人锚点：voice_live 每次 speech_start 会异步抓全屏 + 记前台窗口 + OCR，final 回来把「听到了什么」贴上同一 turn（最多8条）。用 action=last（默认）/list/clear；要看画面就对返回的截图路径用 read_image。这是一帧证据，不自动认脸。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['last', 'list', 'clear'], description: 'last（默认）：最新一条完整内容；list：最近几条摘要；clear：清空。' },
        full: { type: 'boolean', description: 'last 时是否带 OCR 全文，默认 true；只要摘要可传 false。' },
      },
    },
    async execute(args) {
      const action = String(args?.action ?? 'last')
      if (action === 'clear') {
        voiceAnchors = []
        return '语音锚点已清空。'
      }
      if (!voiceAnchors.length) return '还没有语音锚点。先 voice_live start 并说一句话。'
      if (action === 'list') {
        return voiceAnchors.map((a) => {
          const when = new Date(a.at).toLocaleTimeString('zh-CN', { hour12: false })
          const fg = a.foreground ? `${a.foreground.title}（${a.foreground.process}）` : '?'
          return `#${a.id} ${when} turn=${a.turnId ?? '?'} 听到=${JSON.stringify((a.text || '').slice(0, 60))} 前台=${fg}`
        }).join('\n')
      }
      if (action !== 'last') throw new Error(`未知 voice_anchor action：${action}`)
      const a = voiceAnchors[0]
      const fg = a.foreground
        ? `[${a.foreground.hwnd}] 「${a.foreground.title}」 · ${a.foreground.process} · ${a.foreground.w}×${a.foreground.h} @${a.foreground.x},${a.foreground.y}`
        : '（没拿到前台窗口）'
      const lines = [
        `语音锚点 #${a.id} · ${new Date(a.at).toLocaleString('zh-CN', { hour12: false })} · turn ${a.turnId ?? '?'}`,
        `听到：${a.text || '（final 没到 / 没有文字）'}`,
        `前台窗口：${fg}`,
        `截图：${a.screen || '（没抓成）'}${a.size ? `（${a.size[0]}x${a.size[1]}）` : ''}`,
      ]
      if (a.hints?.length) lines.push(`画面里的说话线索：${a.hints.join(' | ')}`)
      if (args?.full !== false && a.ocrText) lines.push(`屏幕 OCR（截到 1600 字）：\n${a.ocrText}`)
      return lines.join('\n')
    },
  }))
}
