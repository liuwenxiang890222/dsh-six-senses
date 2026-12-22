# 六识 · 新机部署说明书

> 给 agent 的执行手册：按顺序做，不要跳。适用 **Windows 10/11 x64 + DSH Desktop**。
> 本仓库是 DSH 插件，不是独立 exe。已测：DSH 0.3.0-rc.4、Python 3.11、Node 自带在 DSH。

## 0. 先准备

1. 已安装并能打开 **DeepSeek Harness Desktop**；确认有一个可用的 profile（`~/.dsh/profiles/desktop`，即 `%USERPROFILE%\.dsh\profiles\desktop`）。
2. 装 **Python 3.11 x64**（默认 `%LOCALAPPDATA%\Programs\Python\Python311\python.exe`）。下文用 `python` 代表它；找不到时设环境变量 `DSH_SIX_SENSES_PYTHON=<python.exe 绝对路径>`。
3. 装 git，然后取本仓库到任意目录，例如 `C:\dsh-six-senses`（**不要**放进 `.dsh/profiles/desktop`，DSH 的 install_bundle 会替你链接）：

```powershell
git clone https://gitee.com/liuwenxiang890222/dsh-six-senses.git C:\dsh-six-senses
# GitHub 镜像（若已存在）：git clone https://github.com/liuwenxiang890222/dsh-six-senses.git C:\dsh-six-senses
cd C:\dsh-six-senses
```

下面 `$REPO = (Get-Location).Path`。

## 1. 装系统 Python 依赖（眼睛、耳识、手）

Windows 11 的「中文(简体)」系统语言包提供 OCR。**只装 Visual 基础依赖**：

```powershell
python -m pip install -r requirements-windows.txt
```

或逐个：`pillow psutil pywin32 sherpa-onnx sounddevice soundfile edge-tts numpy` 以及 WinRT 包：
`winrt-runtime winrt-Windows.Foundation winrt-Windows.Foundation.Collections winrt-Windows.Globalization winrt-Windows.Graphics.Imaging winrt-Windows.Media.Ocr winrt-Windows.Storage winrt-Windows.Storage.Streams`。

OCR 需要 Windows 中文 OCR 语言包（已装中文系统一般自带）。没有 OCR 时眼识会明确报错，不会假装。

## 2. 下载耳识/声音模型

### 2.1 耳识：SenseVoice + silero VAD（必需，约 230MB）

```powershell
$m = "$env:USERPROFILE\.dsh\speech-to-text\sensevoice\models"
New-Item -ItemType Directory -Force $m | Out-Null
# 官方 SenseVoice int8 模型（k2-fsa/sherpa-onnx asr-models），解到 sensevoice-onnx
$u = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2"
Invoke-WebRequest $u -OutFile "$env:TEMP\sensevoice.tar.bz2"
tar -xjf "$env:TEMP\sensevoice.tar.bz2" -C $env:TEMP
$src = Get-ChildItem $env:TEMP -Directory -Filter 'sherpa-onnx-sense-voice-*' | Select-Object -First 1
New-Item -ItemType Directory -Force "$m\sensevoice-onnx" | Out-Null
Copy-Item "$($src.FullName)\model.int8.onnx","$($src.FullName)\tokens.txt" "$m\sensevoice-onnx" -Force
# silero VAD
Invoke-WebRequest "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx" -OutFile "$m\silero\silero_vad.onnx"
```

若没有 `tar.exe`，用 7-Zip 解 `.tar.bz2`；也可把模型放到任意目录，然后设环境变量
`SIX_SENSES_MODEL_DIR=<...>\sensevoice-onnx`、`SIX_SENSES_VAD_MODEL=<...>\silero_vad.onnx`。
没装模型时 `senses_listen` 会退 Windows 内置中文识别器（`voice_live` 则不可用），这是降级不是完整状态。

### 2.2 声音：主声线 Edge TTS（默认）＋子声线溯之音（可选）

**主声线（默认 `voice_speak`）**：Edge TTS `zh-CN-XiaoyiNeural`（+6%），由系统 Python 的 `edge-tts==7.4.2`（第 1 节依赖已含）联网合成，**不需要**下面的本地模型/venv。验证：`python -m edge_tts --list-voices` 能出中文列表 → 有网可用。

**子声线（`voice_speak voice:"sub"`）**：旧溯之音机械声，留给 `voice-ears` 子代理；需要下面这些本地模型和 venv。

小权重（5MB 声码器 + 0.8MB 语气权重）已在本仓库 `voice/models/`。还差 FS2 官方预训练模型（466MB，**不随 git**）：

```powershell
powershell -ExecutionPolicy Bypass -File voice\fetch_models.ps1
```

它下载官方 `fastspeech2_nosil_baker_ckpt_0.4.zip` 并解压到
`voice\models\paddlespeech\fs2\fastspeech2_nosil_baker_ckpt_0.4\`（里面应有 `snapshot_iter_76000.pdz` 等）。
随后建语音 venv：

```powershell
python -m venv voice\venv-ps
.\voice\venv-ps\Scripts\python.exe -m pip install -r voice\requirements-ps.txt
```

可选覆盖：`DSH_SIX_SENSES_MAIN_VOICE`（默认 `zh-CN-XiaoyiNeural`）/`DSH_SIX_SENSES_MAIN_RATE`（默认 `+6%`）改主声线；
`DSH_SIX_SENSES_PROSODY_PY`=语音 venv 的 python；`DSH_SIX_SENSES_PROSODY_DAEMON`=voice_daemon.py 路径；
`SIX_SENSES_VOICE_MODELS` / `SIX_SENSES_PROSODY_WEIGHTS` / `SIX_SENSES_PROSODY_VOCAB` 可覆盖模型位置。
默认就是本仓库 `voice/`。

## 3. 把插件装进 DSH

**推荐：让 DSH 会话里的 agent 调 `plugin_manager`：**

```json
{"action":"install_bundle","target":"C:\\dsh-six-senses"}
```

（`target` 必须是本仓库根的**绝对路径**。无此工具时，在 DSH 的 Plugins 页面选择「Add plugin / 添加插件」再选这个目录；不要手改 profile 的 package.json/ cordis.patch.yml。）
安装后看返回的 `application`/`warnings`：应为 applied。重启 DSH 或新开会话确认插件卡显示「六识」。

## 4. 验收（做一遍，别只 install）

新会话里让 agent 调：

1. `senses_state source:"screen" region:{"x":0,"y":0,"w":0.2,"h":0.2} points:[{"x":0.5,"y":0.5}]`
   → 应显示平均色、亮度 min/mean/max/σ、对比、主色、`点 (0.5,0.5)=#xxxxxx`。
2. `senses_read source:"screen" consensus:true` → 应返回屏幕文字，并显示「两遍一致度 NN%」（耗时约 2 倍）。
3. `senses_windows q:"记事本"` → 列窗口；`senses_find source:"window:<hwnd>" text:"某词"` → 归一化中心。
4. `voice_live action:"start"` → 对麦说话 → `voice_live poll waitMs:15000` 应见 `speech_start/endpoint/final`。
5. 主声线：`voice_speak text:"六识部署验收" wait:true` → 应返回「朗读完成（Xiaoyi／主声线…）」，听到 Xiaoyi 自然少女声（需 `edge-tts`＋网络）。
   子声线：`voice_speak voice:"sub" text:"子声线验收" wait:true`（需 2.2 本地模型/venv 已做）→ 听到旧机械声。
   双轨：先 `voice_speak text:"…" wait:false`，立即 `voice_speak voice:"sub" text:"…" wait:false` → 两个声音同时播、互不打断；`voice_stop` 两条一起停。
6. `hands_act action:"focus" window:"记事本"`、`hands_act action:"type" window:"记事本" text:"六识 test"` → Notepad 里出现字。
7. `voice_conversation turns:3 timeoutSec:120` → 应能自动等 final→回复→再等；说完说「停一下」→ `stop-word` 且 `liveClosed:true`。

## 5. 环境变量（都可在 DSH 启动前的系统环境里设置）

| 变量 | 默认 | 作用 |
|---|---|---|
| `DSH_SIX_SENSES_PYTHON` | 自动找 LocalAppData Python311/312/310 | 系统 Python（眼识/手/耳识侧车） |
| `DSH_SIX_SENSES_MAIN_VOICE` | `zh-CN-XiaoyiNeural` | 主声线（Edge TTS）的 voice |
| `DSH_SIX_SENSES_MAIN_RATE` | `+6%` | 主声线语速 |
| `DSH_SIX_SENSES_PROSODY_PY` | 仓库 `voice\venv-ps\Scripts\python.exe` | 溯之音 TTS venv |
| `DSH_SIX_SENSES_PROSODY_DAEMON` | 仓库 `voice\voice_daemon.py` | 语气 daemon |
| `SIX_SENSES_MODEL_DIR` | `%USERPROFILE%\.dsh\speech-to-text\sensevoice\models\sensevoice-onnx` | SenseVoice |
| `SIX_SENSES_VAD_MODEL` | 同目录 `silero\silero_vad.onnx` | silero VAD |
| `SIX_SENSES_VOICE_MODELS` | 仓库 `voice\models\paddlespeech` | FS2 模型目录 |
| `SIX_SENSES_PROSODY_WEIGHTS` / `_VOCAB` | 仓库 `voice\models\...` | 语气权重/词表 |

## 6. 常见卡点

- **没读到字**：Windows 语言选项里要有「中文(简体)」且 OCR 可用；先 `senses_read source:file:...` 验证。
- **主声线不来（默认 Xiaoyi）**：确认系统 Python 已装 `edge-tts` 且有网络：`python -m edge_tts --list-voices`；`voice_speak wait:true` 会显示 Edge TTS 的失败原因。
- **子声线不来（voice:"sub"）**：看有没有 `voice\models\...\snapshot_iter_76000.pdz`、`voice\venv-ps\Scripts\python.exe`；确认 `voice\venv-ps\Scripts\python.exe voice\voice_daemon.py` 能启动（首次加载约 10s）。
- **听不到**：先 `voice_live stop`，再 start；别与 `senses_listen` 同时用；确认设备列表里有默认麦克风。
- **手没动成**：返回会带失败原因；管理员窗口可能受 UIPI 限制（非提权进程无法输入）。
- **日志**：`%TEMP%\six-senses-live.log`（耳识事件）、`%TEMP%\six-senses-preview.log`（TTS/打断）、`%TEMP%\six-senses-voice-server.err.log`；截图在 `%USERPROFILE%\.dsh\plugin-data\dsh-six-senses\shots\`。
- 隐私：上述日志/截图可能包含屏幕文字和对话内容；演示前清掉，别外传。

## 7. 可选：维护 / 排障

- 插件工具：`senses_*`（眼识）、`senses_listen`/`voice_live`（耳识）、`hands_act`（身识）、`voice_speak`/`voice_stop`/`voice_chat`/`voice_conversation`、`voice_anchor`。
- 文档：`docs/DETAIL.md`（总览）；`docs/EYE-HANDS-POLISH.md`（真实测试与已知边界）。
- 手动重载插件：在 DSH 会话里 `plugin_manager set_plugin target:"include:dsh-six-senses" enabled:false` → 再 `true`。**不**用 pnpm 在 profile 目录里手装。
