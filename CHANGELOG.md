# 更新记录

## 1.0.0 — 2026-12-22

语音里程碑：更长的耳朵、更懂忙闲的“语音主权”，以及主/子双轨声线。

### 新增
- **双轨 TTS**：`voice_speak` 的 `voice:"main"`（默认）走 Edge TTS **Xiaoyi 自然少女声**（`zh-CN-XiaoyiNeural`，+6%，在线）；`voice:"sub"` 走旧的本地溯之音机械声。两轨可同时播放、互不打断；同一轨的新句只抢占自己这一轨；`voice_stop`／真人插话两轨一起停。
- `voice_chat`、`voice_conversation` 也可选 `voice:"main"|"sub"`，默认主声线。
- `docs/VOICE-EARS.md`、`docs/VOICE-EARS-BRIEF.md`、`tools/voice_owner.py`：小朋友语音陪聊子代理的上岗手册、执行提示词，以及 MAIN/SUB “语音主权”状态工具（原子切换 + 审计日志）。

### 改进
- `voice_live start` 默认单次听 **1800 秒（30 分钟）**，可传 `maxSeconds`（15–1800）；poll 摘要显示「本次耳朵还剩 mm:ss」。
- `voice_live poll` 把像刚念过的 TTS 回声 final 直接标为「已忽略」；`voice_live start` 不再清空近期回声记忆。
- 双轨场景下，插话回声判定对比所有活跃声轨的朗读文本，避免把另一条声线误判成真人。
- 修复同一轨快速连续调用时的启动竞态（await 期间旧调用不会覆盖新调用）。
- 子代理定位明确：只临时替身；主代理一空闲，`voice_owner` 切回 MAIN，由主代理亲口回话。

### 环境
- `requirements-windows.txt` 已包含 `edge-tts==7.4.2`；主声线需联网，子声线才需本地 FS2/溯之音模型与 venv。
- 新环境变量：`DSH_SIX_SENSES_MAIN_VOICE`（默认 `zh-CN-XiaoyiNeural`）、`DSH_SIX_SENSES_MAIN_RATE`（默认 `+6%`）。
