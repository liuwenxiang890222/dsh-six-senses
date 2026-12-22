# 六识 · dsh-six-senses

给 **DeepSeek Harness (DSH)** 的 Windows 本地感官插件。一个插件，六识各一张卡，外加一张「声音」的嘴：

| 卡 | 状态 | 做什么 |
|---|---|---|
| **眼识** | 可用 | Windows OCR 读字、像素采样、找字定位、截屏、变化监视、窗口列表；听声时自动存 `voice_anchor`（截图 + 前台窗口 + OCR） |
| **耳识** | 可用 | SenseVoice 离线转写；`voice_live` 实时听（VAD、半句、会等、插话打断、回声门控）；`voice_conversation` 自动多轮 |
| **身识** | 可用 | 手和脚都归这里：`hands_act` 用 Windows `SendInput` 模拟键鼠（点击/右键/滚轮/拖拽/移动/键入/组合键/提窗），鼠标带缓动轨迹 |
| **声音** | 可用 | 嘴/表达，不是第六识：`voice_speak` 主会话默认 **Xiaoyi 自然少女声（Edge TTS）**，`voice:"sub"` 走旧的本地溯之音机械声；**双轨可同时说话**、插话同停 |
| **鼻识 / 舌识** | 等硬件 | 没有嗅觉/味觉传感器，先留位，不假装有 |
| **意识** | 就是你 | 思考、判断、记忆是 agent 自己 |

> 没有实体身体，也没有摄像头——眼识看的是屏幕，身识动的是电脑里的键鼠。

## 安装

**完整步骤、依赖、模型下载和验证命令都在 [DEPLOY.md](DEPLOY.md)。** 给 agent 的一句话：
> 先读 `DEPLOY.md`，按顺序装依赖、下模型、用 DSH 的插件管理安装本目录，然后按「验收」跑一遍。

## 已验证环境

- Windows 11，DSH Desktop 0.3.0-rc.4，Python 3.11 x64（系统 Python + 语音 venv）
- 真人麦克风：实时对话、三轮上下文、约 0.44s 插话打断、自回声忽略
- 眼识：senses_read / state / find / capture / watch；OCR 一致性 95%
- 身识：Tk 探针验证 click/rightclick/scroll/drag；Notepad type→Ctrl+A/C→剪贴板 28 字完全一致
- 详见 [docs/DETAIL.md](docs/DETAIL.md) 与 [docs/EYE-HANDS-POLISH.md](docs/EYE-HANDS-POLISH.md)

## 边界

- 仅 Windows（直接调 Windows OCR / SendInput / WASAPI）。
- 不是声学 AEC：回声门控靠 partial 与朗读文本的相似度；用户恰好重复 TTS 原话可能被忽略。
- OCR 会认错个别字；`senses_read consensus=true` 用双遍一致度当 reference。
- 模型：SenseVoice/Silero 按官方下载；溯之音需下载 466MB 官方 FS2 权重（`voice/fetch_models.ps1`）；小的声码器与语气权重已随仓库。
- 日志含 partial/final 文本：`%TEMP%\six-senses-live.log`、`%TEMP%\six-senses-preview.log`、`~/.dsh/plugin-data/dsh-six-senses/shots\`；对外演示前清。
- 无热键/按钮入口；需要 agent 调 `voice_live`/`voice_conversation`。`voice_live` 单次默认听 30 分钟（`maxSeconds` 可调，最长 1800 秒），到点自动停；`voice_conversation` 一次最多 10 轮 / 600 秒。要长时间陪小朋友聊天，荐用独立 `voice-ears` 子代理：见 [docs/VOICE-EARS.md](docs/VOICE-EARS.md)。

## 文档

- [DEPLOY.md](DEPLOY.md) — 新机部署说明书（agent 可执行）
- [docs/DETAIL.md](docs/DETAIL.md) — 六识别总览
- [docs/EYE-HANDS-POLISH.md](docs/EYE-HANDS-POLISH.md) — 眼识/身识打磨记录
- [docs/VOICE-EARS.md](docs/VOICE-EARS.md) — 小朋友语音陪聊子代理：声线双轨、voice_owner 主权切换、值守与信号
- `docs/VOICE-PLAN.md`、`docs/EYE-PLAN.md` — 历史设计稿（已实现）
