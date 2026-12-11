/**
 * 六识（Host 侧）。
 *
 * 一个插件、四张卡：声音 / 听觉 / 视觉 / 触觉。现在只有「声音」真的通了——
 * 其余三张在面板上如实标「未接入」，不假装有。
 *
 * 为什么用系统 SAPI 而不是 TTS 模型：本机已装中文女声（Microsoft Huihui），
 * 零依赖、不联网、不占显存。代价是音色像导航。
 *
 * @module @local/dsh-six-senses
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'

const SPEAK_SCRIPT = fileURLToPath(new URL('./speak.ps1', import.meta.url))
const SYNTH_SCRIPT = fileURLToPath(new URL('./sidecar/synth_edge.py', import.meta.url))
const PLAY_SCRIPT = fileURLToPath(new URL('./sidecar/play_mp3.py', import.meta.url))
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

/** 音色列表缓存：列音色要起 PowerShell，两秒起步，不能每次 GET 都跑。 */
const voicesCache = { at: 0, list: [] }
const VOICES_TTL = 10 * 60 * 1000

/** edge-tts 的中文音色（联网查一次，缓存 10 分钟）。 */
const edgeVoicesCache = { at: 0, list: [] }

/** 设备列表缓存：同理，30 秒内复用。 */
const devicesCache = { at: 0, data: null }
const DEVICES_TTL = 30 * 1000

/** 当前这句。同一时刻只留一个。 */
let current = null

/** 语音侧车进程（SenseVoice）。只留一个。 */
let sidecar = null

/** 面板可调的设置。落盘到 plugin-data，重启不丢。 */
const DEFAULT_SETTINGS = {
  engine: 'sapi',
  rate: 0,
  voice: '',
  edgeVoice: '',
  volume: 100,
  pitch: 0,
  silenceMs: 800,
  minSpeechMs: 300,
  listenSeconds: 8,
  gain: true,
  speakReplies: false,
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
  if (patch.rate !== undefined) settings.rate = clamp(patch.rate, -10, 10, settings.rate)
  if (patch.voice !== undefined) settings.voice = String(patch.voice).trim()
  if (patch.engine !== undefined) settings.engine = String(patch.engine) === 'edge' ? 'edge' : 'sapi'
  if (patch.edgeVoice !== undefined) settings.edgeVoice = String(patch.edgeVoice).trim()
  if (patch.volume !== undefined) settings.volume = clamp(patch.volume, 0, 100, settings.volume)
  if (patch.pitch !== undefined) settings.pitch = clamp(patch.pitch, -50, 50, settings.pitch)
  if (patch.silenceMs !== undefined) settings.silenceMs = clamp(patch.silenceMs, 300, 3000, settings.silenceMs)
  if (patch.minSpeechMs !== undefined) settings.minSpeechMs = clamp(patch.minSpeechMs, 100, 2000, settings.minSpeechMs)
  if (patch.listenSeconds !== undefined) settings.listenSeconds = clamp(patch.listenSeconds, 2, 30, settings.listenSeconds)
  if (patch.gain !== undefined) settings.gain = patch.gain === true
  if (patch.speakReplies !== undefined) settings.speakReplies = patch.speakReplies === true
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

function killCurrent() {
  if (current && current.child && current.child.exitCode === null) {
    try { current.child.kill() } catch { /* 已经退了 */ }
  }
  current = null
}

/**
 * 起一个 PowerShell 进程读文件念。文本走文件不走命令行，中文和引号都安全。
 * @returns {Promise<number|null>} 退出码；wait=false 时返回 null
 */
/**
 * Node 版 edge-tts（和桌宠同一套）。优先从当前 profile 借——
 * 那个包随桌宠一起装了，省得再装一份；借不到再退回按依赖名加载。
 */
/** 合成缓存：同一句话 + 同一音色不重复请求微软（会被 429）。 */
const synthCache = new Map()
const SYNTH_CACHE_MAX = 40

/**
 * 合成一段话，返回 mp3 Buffer。音量不在这里——播放时再乘。
 * 合成走 Python 的 edge-tts：Node 那个库（@andresaya/edge-tts 1.9.1）
 * 在这台机器上一直吃 429，同一时刻 Python 版正常。
 */
async function synthEdge({ text, voice = settings.edgeVoice || 'zh-CN-XiaoxiaoNeural', rate = settings.rate, pitch = settings.pitch }) {
  const key = `${voice}|${rate}|${pitch}|${text}`
  const hit = synthCache.get(key)
  if (hit) return hit

  let lastError = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-six-senses-synth-'))
    const outFile = path.join(dir, 'say.mp3')
    try {
      const code = await new Promise((resolve) => {
        const child = spawn(pythonPath(), [
          SYNTH_SCRIPT,
          '--text', text,
          '--out', outFile,
          '--voice', voice,
          '--rate', String(rate),
          '--pitch', String(pitch),
        ], { stdio: 'ignore', windowsHide: true })
        child.once('error', () => resolve(-1))
        child.once('exit', (exitCode) => resolve(exitCode ?? -1))
      })
      if (code === 0) {
        const buffer = await readFile(outFile)
        if (synthCache.size >= SYNTH_CACHE_MAX) synthCache.delete(synthCache.keys().next().value)
        synthCache.set(key, buffer)
        return buffer
      }
      lastError = new Error(`合成退出码 ${code}`)
    } catch (error) {
      lastError = error
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
    await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)))
  }
  throw lastError ?? new Error('合成失败')
}

/**
 * 宿主侧朗读网络音色：合成 mp3 → 写临时文件 → python 只负责解码播放。
 * 音量在播放端乘（gain），所以调音量不必重新合成。
 */
/**
 * 把一段话切成短句：先念第一句，后面边念边合成。
 * 整句一次合成的话，长段落要等半秒到一秒才出声；切句之后第一声几乎立刻到。
 */
function splitForSpeech(text, maxLen = 60) {
  const raw = String(text).replace(/\s+/g, ' ').trim()
  if (!raw) return []
  const parts = raw.match(/[^。！？!?；;\n]+[。！？!?；;\n]?/g) || [raw]
  const out = []
  let buf = ''
  for (const piece of parts) {
    if (buf && (buf + piece).length > maxLen) {
      out.push(buf)
      buf = piece
    } else {
      buf += piece
    }
  }
  if (buf.trim()) out.push(buf)
  return out.map((x) => x.trim()).filter(Boolean).slice(0, 40)
}

/**
 * 宿主侧朗读网络音色：切句 → 合成一句 → 立刻播 → 同时合成下一句。
 * 打断 = killCurrent，把正在播的那个播放器进程掐掉，后面的合成也不再排。
 */
async function runSpeechEdge({ text, voice, rate = settings.rate, volume = settings.volume, pitch = settings.pitch }) {
  killCurrent()
  const chunks = splitForSpeech(text)
  if (!chunks.length) return 0
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-six-senses-edge-'))
  const gain = String(Math.max(0, Math.min(1.5, Number(volume) / 100)))

  const synth = (chunk) => synthEdge({ text: chunk, voice, rate, pitch })
  let next = synth(chunks[0])
  let code = 0

  try {
    for (let i = 0; i < chunks.length; i += 1) {
      let buffer
      try {
        buffer = await next
      } catch {
        return -1
      }
      // 上一句还在播的时候，下一句已经在合成了
      next = i + 1 < chunks.length ? synth(chunks[i + 1]).catch(() => null) : null

      const file = path.join(dir, `part-${i}.mp3`)
      await writeFile(file, buffer)
      const child = spawn(pythonPath(), [PLAY_SCRIPT, '--file', file, '--gain', gain], {
        stdio: 'ignore',
        windowsHide: true,
      })
      const entry = { child, dir: null }
      current = entry
      const exitCode = await new Promise((resolve) => {
        child.once('error', () => resolve(-1))
        child.once('exit', (value) => resolve(value ?? -1))
      })
      const interrupted = current !== entry
      if (current === entry) current = null
      if (interrupted) { code = -1; break }
      if (exitCode !== 0) { code = exitCode; break }
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
  return code
}

/**
 * 按当前引擎说一句话。
 * edge 失败（断网、服务抽风）会自动落到系统语音——宁可换个声音，也不能变哑巴。
 */
async function speakByEngine(options) {
  const engine = options.engine ?? settings.engine
  const wait = options.wait === true
  const sapiOptions = { ...options, engine: 'sapi', voice: settings.voice }

  if (engine !== 'edge') return runSpeech(options)

  if (wait) {
    const code = await runSpeechEdge(options)
    if (code === 0) return 0
    return runSpeech(sapiOptions) // 同步降级
  }

  // 不等：后台跑，失败了再补一句系统语音
  runSpeechEdge(options)
    .then((code) => {
      if (code !== 0) return runSpeech(sapiOptions)
      return code
    })
    .catch(() => {})
  return null
}

async function runSpeech({ text, rate = settings.rate, voice = settings.voice, volume = settings.volume, pitch = settings.pitch, wait = false }) {
  killCurrent()
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-six-senses-'))
  const textFile = path.join(dir, 'say.txt')
  await writeFile(textFile, text, 'utf8')

  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy', 'Bypass',
    '-File', SPEAK_SCRIPT,
    '-TextFile', textFile,
    '-Rate', String(rate),
    '-Volume', String(volume),
    '-Pitch', String(pitch),
  ]
  if (voice) args.push('-Voice', voice)

  const child = spawn(POWERSHELL, args, { stdio: 'ignore', windowsHide: true })
  const entry = { child, dir }
  current = entry

  const exited = new Promise((resolve) => {
    child.once('error', () => resolve(-1))
    child.once('exit', (code) => resolve(code ?? -1))
  })

  const cleanup = exited.then(async (code) => {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    if (current === entry) current = null
    return code
  })

  if (!wait) {
    cleanup.catch(() => {})
    return null
  }
  return cleanup
}

/** 列音色的真实实现（起 PowerShell，慢）。外面套缓存，别让 GET 直接等它。 */
function listVoicesUncached() {
  return new Promise((resolve) => {
    const script = 'Add-Type -AssemblyName System.Speech; '
      + '(New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | '
      + 'ForEach-Object { $_.VoiceInfo.Name + "|" + $_.VoiceInfo.Culture }'
    const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    let out = ''
    const timer = setTimeout(() => { try { child.kill() } catch { } resolve([]) }, 8000)
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8') })
    child.once('error', () => { clearTimeout(timer); resolve([]) })
    child.once('exit', () => {
      clearTimeout(timer)
      const rows = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
        const [name, culture] = line.split('|')
        return { name: name?.trim() ?? '', culture: culture?.trim() ?? '' }
      }).filter((row) => row.name && row.culture.toLowerCase().startsWith('zh'))
      resolve(rows)
    })
  })
}

/** 带缓存的音色列表。 */
async function listVoices() {
  if (Date.now() - voicesCache.at < VOICES_TTL && voicesCache.list.length) return voicesCache.list
  const list = await listVoicesUncached()
  voicesCache.at = Date.now()
  voicesCache.list = list
  return list
}

/** 带缓存的 edge 音色列表；侧车没起就返回上次结果。 */
async function listEdgeVoices() {
  if (Date.now() - edgeVoicesCache.at < VOICES_TTL && edgeVoicesCache.list.length) return edgeVoicesCache.list
  try {
    const res = await fetch(`${SIDECAR_URL}/edge-voices`, { signal: AbortSignal.timeout(8000) })
    if (res.ok) {
      const data = await res.json()
      if (data?.ok && Array.isArray(data.voices)) {
        edgeVoicesCache.at = Date.now()
        edgeVoicesCache.list = data.voices
        return data.voices
      }
    }
  } catch {
    // 离线或侧车没起
  }
  return edgeVoicesCache.list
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
            const voices = await listVoices()
            const health = await sidecarHealth(800)
            // 侧车没起就顺手拉一把（不阻塞本次响应），下次刷新面板就有设备列表了
            if (!health?.ok) ensureSidecar().catch(() => {})
            const devices = health?.ok ? await listDevices() : (devicesCache.data ?? null)
            const edgeVoices = health?.ok ? await listEdgeVoices() : edgeVoicesCache.list
            return send(200, {
              ok: true,
              settings: { ...settings },
              voices,
              edgeVoices,
              devices,
              speaking: current !== null,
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
            if (settings.engine === 'edge') {
              // 和桌宠一样：合成交给宿主，播放交给浏览器——音量即时生效，不用重新合成
              try {
                const buffer = await synthEdge({ text })
                return send(200, { ok: true, audio: buffer.toString('base64'), mime: 'audio/mpeg' })
              } catch (error) {
                await runSpeech({ text }) // 降级到系统语音，至少不哑
                return send(200, { ok: true, fallback: true, reason: String(error?.message ?? error) })
              }
            }
            await runSpeech({ text })
            return send(200, { ok: true })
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
            const was = current !== null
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
    description: 'Speak a line out loud. Two engines: "sapi" is the offline Windows voice, "edge" is the online neural voice (softer; four Chinese voices kept: Xiaoxiao, Xiaoyi, Yunxia, Yunyang). Defaults to the panel setting. Returns immediately unless wait=true; a new call interrupts the previous sentence. Needs network only for edge.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: 'What to say. Plain text; punctuation drives pauses.' },
        engine: { type: 'string', enum: ['sapi', 'edge'], description: 'sapi = offline system voice; edge = online neural voice (softer, many Chinese voices). Defaults to the panel setting.' },
        rate: { type: 'number', description: 'Speaking rate, -10 (slowest) to 10 (fastest). Defaults to the panel setting.' },
        volume: { type: 'number', description: 'Loudness 0-100. Defaults to the panel setting.' },
        pitch: { type: 'number', description: 'Pitch shift -50..50 (percent). Defaults to the panel setting.' },
        voice: { type: 'string', description: 'Voice name: a SAPI name like "Microsoft Kangkang", or an edge name like "zh-CN-XiaoxiaoNeural". Defaults to the panel setting for the chosen engine.' },
        wait: { type: 'boolean', description: 'Wait until the sentence finishes before returning. Default false.' },
      },
      required: ['text'],
    },
    async execute(args) {
      const text = String(args?.text ?? '').trim()
      if (!text) throw new Error('text 不能为空')
      if (text.length > MAX_CHARS) throw new Error(`一次最多 ${MAX_CHARS} 字，这段是 ${text.length} 字`)
      const rate = args?.rate === undefined ? settings.rate : Math.max(-10, Math.min(10, Number(args.rate) || 0))
      const volume = args?.volume === undefined ? settings.volume : Math.max(0, Math.min(100, Number(args.volume)))
      const pitch = args?.pitch === undefined ? settings.pitch : Math.max(-50, Math.min(50, Number(args.pitch)))
      const wait = args?.wait === true
      const engine = args?.engine === 'sapi' || args?.engine === 'edge' ? args.engine : settings.engine
      const voice = args?.voice === undefined
        ? (engine === 'edge' ? (settings.edgeVoice || 'zh-CN-XiaoxiaoNeural') : settings.voice)
        : String(args.voice).trim()
      const code = await speakByEngine({ text, engine, rate, voice, volume, pitch, wait })
      if (!wait) return `开始朗读（${text.length} 字）`
      if (code !== 0) return `朗读进程异常退出（code=${code}）`
      return `朗读完成（${text.length} 字）`
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_read',
    description: 'Look at the screen WITHOUT taking a screenshot: runs the Windows built-in OCR engine on a window, the desktop, an image file, or the clipboard, and returns the text plus per-line boxes in normalized 0-1 coordinates. Costs tens of tokens instead of image tokens, so prefer it over screenshots whenever the question is "what does it say". Call senses_windows first if you do not know the window id.',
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
        scale: { type: 'number', description: 'Upscale factor before OCR, 1-3. Use 2 for small UI text. Default 1.' },
      },
      required: ['source'],
    },
    async execute(args) {
      const source = String(args?.source ?? 'screen').trim() || 'screen'
      const data = await eyeCall('/read', { source, region: args?.region, unit: 'norm', scale: args?.scale })
      const size = Array.isArray(data.size) ? `${data.size[0]}x${data.size[1]}` : '?'
      const ms = data?.ms?.total ?? '?'
      const body = String(data.text ?? '').trim()
      if (!body) return `（${data.source_name} ${size}：没读到文字，${ms}ms）`
      const head = `（${data.source_name} ${size}，${data.chars} 字，${ms}ms）`
      return `${head}\n${body}`
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_state',
    description: 'Sample the pixels of a screen region and return numbers instead of words: average colour, brightness, contrast and the dominant colours. Cheapest way to answer "is it red / how full is the bar / did it change" — a few tokens per call. Not for reading text; use senses_read for that.',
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
      },
      required: ['source'],
    },
    async execute(args) {
      const source = String(args?.source ?? 'screen').trim() || 'screen'
      const data = await eyeCall('/state', { source, region: args?.region, unit: 'norm' })
      const parts = []
      if (data.mean) parts.push(`平均 ${data.mean}`)
      if (data.luma != null) parts.push(`亮度 ${data.luma}`)
      if (data.contrast != null) parts.push(`对比 ${data.contrast}`)
      if (Array.isArray(data.colors)) parts.push(`主色 ${data.colors.slice(0, 3).join(' / ')}`)
      return `（${data.source_name ?? source}）${parts.join('，') || JSON.stringify(data).slice(0, 200)}`
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_capture',
    description: 'Take an actual screenshot of a window or region and save it to disk, returning the file path. This is the expensive fallback: the image costs many tokens if you then read it. Use senses_read / senses_state first; use this only when you need a picture (layout, colours, "how does it look").',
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
    description: 'List visible top-level windows with id, title, size and position. Use it to find the "window:<hwnd>" id that senses_read / senses_state / senses_capture need. Pass q to filter by title fragment.',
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
    description: 'Act on the desktop: click a point, type text, send a key combination, or focus a window. Coordinates are screen pixels; pass `window` (title fragment) plus normalized nx/ny to click inside that window without doing the arithmetic yourself. Typing goes through the clipboard, so Chinese never garbles. It does not read the screen — pair it with senses_read / senses_windows.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['click', 'type', 'key', 'focus'], description: 'click a point; type text; send a key combo; focus a window.' },
        window: { type: 'string', description: 'Title fragment of the target window. For click it is used to compute nx/ny into screen pixels; for focus it is the window to bring forward.' },
        nx: { type: 'number', description: 'Normalized x inside the window (0-1), as returned by eye reading.' },
        ny: { type: 'number', description: 'Normalized y inside the window (0-1).' },
        x: { type: 'integer', description: 'Absolute screen x, when not using window + nx.' },
        y: { type: 'integer', description: 'Absolute screen y.' },
        text: { type: 'string', description: 'For action=type.' },
        key: { type: 'string', description: 'For action=key, e.g. "ctrl+s", "alt+F4", "enter".' },
        double: { type: 'boolean', description: 'Double click. Default false.' },
      },
      required: ['action'],
    },
    async execute(args) {
      const action = String(args?.action ?? '').trim()
      let hwnd = null
      if (args?.window) {
        const data = await eyeCall('/windows', { q: String(args.window) })
        const hit = (Array.isArray(data.windows) ? data.windows : [])[0]
        if (!hit) return `没找到窗口「${args.window}」`
        hwnd = hit.hwnd
      }
      let x = args?.x
      let y = args?.y
      if (action === 'click' && hwnd && args?.nx != null && args?.ny != null) {
        const data = await eyeCall('/windows', { q: String(args.window) })
        const w = (Array.isArray(data.windows) ? data.windows : [])[0]
        if (!w || !w.w) return '拿不到窗口尺寸'
        x = Math.round(w.x + Number(args.nx) * w.w)
        y = Math.round(w.y + Number(args.ny) * w.h)
      }
      const argv = [HANDS_SCRIPT, action]
      if (hwnd) argv.push('--hwnd', String(hwnd))
      if (x != null && y != null) argv.push('--x', String(Math.round(x)), '--y', String(Math.round(y)))
      if (args?.text) argv.push('--text', String(args.text))
      if (args?.key) argv.push('--key', String(args.key))
      if (args?.double === true) argv.push('--double')
      const code = await new Promise((resolve) => {
        const child = spawn(pythonPath(), argv, { stdio: 'ignore', windowsHide: true })
        child.once('error', () => resolve(-1))
        child.once('exit', (value) => resolve(value ?? -1))
      })
      if (code !== 0) return `手没动成（退出码 ${code}）`
      if (action === 'click') return `点了 (${x},${y})${args?.double ? '，双击' : ''}`
      if (action === 'type') return `输入了 ${String(args?.text ?? '').length} 个字`
      if (action === 'key') return `按了 ${args?.key}`
      return `已把「${args?.window ?? ''}」提到前面`
    },
  }))

  ctx.tools.register(textTool({
    name: 'senses_find',
    description: 'Find a piece of text on screen and return where it is, so you can click it: OCRs a window or '
      + 'region, matches the text (spaces ignored) and reports the line box in normalized 0-1 coordinates of '
      + 'that source. Like senses_read it costs tens of tokens, not image tokens. Use it for buttons and labels '
      + 'whose position you do not know; pair it with hands_act to click.',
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
    description: 'Keep an eye on a screen source in the background: a resident loop grabs frames a few times a second, compares them, and remembers only what changed. Then each poll returns "did anything change, and what does the changed patch now say" — a few dozen tokens per poll instead of image tokens. This is how to wait for something on screen without staring at it: start, do other work, poll, stop when done. Nothing is recorded while nobody polls; it is not a logger.',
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
    description: 'Listen through the default microphone for a few seconds and return what was said as text. Primary engine is a local SenseVoice model (offline, no API); if the sidecar is unavailable it falls back to the Windows built-in Chinese recognizer. The call blocks for the whole listening window, so keep it short (4-10 seconds) and tell the user to speak before calling. Silence returns an empty transcript; near-silence is filtered before recognition because the model hallucinates words on pure silence. Quote the transcript as what was heard, not as established fact.',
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
    description: 'Interrupt the sentence currently being spoken, if any.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    async execute() {
      const was = current !== null
      killCurrent()
      return was ? '已停。' : '本来就没在说话。'
    },
  }))
}
