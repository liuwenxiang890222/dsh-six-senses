# 六识

眼、耳、鼻、舌、身、意。一个插件，六识各一张卡，外加一张声音（嘴）——**面板不许比现实乐观**。

现在已经能用：**眼识（读屏）、耳识（听 + 实时对话）、身识（键鼠手脚）**，外加一张声音（嘴/表达，不是六识之一）。鼻识、舌识留位等硬件；意就是 agent 自己。

## 眼识 · 屏幕（可用）

按需看，不常驻。本地 Windows OCR + 像素读数，零模型。

- `senses_windows`：列可见窗口的 hwnd / 标题 / 位置 / 进程 / 是否 foreground。
- `senses_read`：OCR 读字，返回全文 + 归一化行框。默认 **2x 灰度**（小字可 `scale=3`）；`consensus=true` 会按另一尺度再读一遍，返回 0–1 的 agreement（实测 95%，约2倍耗时；<90% 会附另一种读法）。
- `senses_state`：不读字，给平均色、亮度 min/mean/max/σ、对比、主色占比；`points` 可采几个点的 hex。大区域用 `ImageStat`，不把全图像素拉成 Python list。
- `senses_find`：OCR 找一句文字，返回归一化中心/框，可直接喂 `hands_act` 的 `window + nx/ny`。
- `senses_capture`：截屏存盘（贵，兜底；图再看就 `read_image`）。
- `senses_watch`：后台帧差 + 只在变化处 OCR，`start/poll/stop`。到 `seconds` 自动停，状态不再假装 running。
- `voice_anchor`：**眼识×耳识**——每次 `voice_live` 听到 `speech_start`，异步抓全屏 + 记前台窗口 + OCR；final 回来贴回同一 turn。查看最近一条/列表/清空。这是一帧证据，**不自动认脸**，也不常驻抓屏。

限制：没有摄像头；OCR 会认错个别字（可用 consensus 看一致度）；看屏幕外要另加 source。详见 `docs/EYE-HANDS-POLISH.md`。

## 耳识 · 听（可用）

- `senses_listen`：短听（`seconds` 秒），默认 `source=mic`，也可 `source=system` 听系统环回。本地 SenseVoice，离线；侧车不可用退 Windows 中文识别器。静音返回空（近静音过滤，模型在纯静音上会胡编）。
- `voice_live`：**实时耳朵**。start 后常听，**单次默认 1800 秒（30 分钟，`maxSeconds` 15–1800 可调）**，poll 摘要会报「本次耳朵还剩 mm:ss」；到点 `expired` 自动停，剩得不多时再 start 续耳。VAD 判开口/说完，约每 0.3 秒刷 partial；语义等待（说「…然后」停一下不抢话）；你插话约 **0.44s** 停当前朗读；外放自回声用 partial↔朗读文本相似度门控忽略，回声 final 也过滤，poll 摘要会把像回声的 final 标成「已忽略」；每次开口记录 `voice_anchor`。默认 mic，测试可用 system。stop 收耳。长时间陪小朋友聊天用独立 `voice-ears` 子代理，见 `docs/VOICE-EARS.md`。
- 对话回路：`voice_chat`（单轮）→ `voice_conversation`（多轮，带最近4轮上下文，自动等 final → LLM → 逐句 TTS → 再等；说完说「停/停下/别说了/结束」提前收，默认结束后自动关耳）。
- 模型：SenseVoice 本地转写；默认 LLM 当前为 `deepseek-account/deepseek-flash`。听写不等于事实，引用时要说「听到」。

更详细：`../../../voice/realtime/README.md`（功能/演示脚本），`../../../voice/realtime/PLAN.md`（实测与边界）。

## 声音 · 嘴（可用）

`senses`里这张卡叫「声音」，但它**不是第六识，是表达**。

- `voice_speak`：**双轨**。默认 `voice:"main"` = 大肥鱼新声线：Edge TTS **Xiaoyi 自然少女声**（`zh-CN-XiaoyiNeural`，+6%），句级流式合成，需联网；`voice:"sub"` = 旧溯之音·语气谱机械声（本地 FS2 + ONNX，首次约10秒、热态约2秒），留给 `voice-ears` 子代理专用。两轨可同时播、互不打断；同一轨新句打断该轨上一句。`wait=false` 立即返回。
- `voice_stop`：两轨一起停当前朗读。
- 流式：`voice_chat` / `voice_conversation` 把 LLM 的 token 按句切，边生成边合成；读流和播放并发，句间无缝。
- 边界：short 答的 TTS 首声还是 ~2s；不是无限常驻；语音错误/空回复有口头兜底。

## 身识 · 手和脚（可用）

手和脚都在这里。**`hands_act`** 是其他操作失效时的最底层兜底：

- Windows `SendInput` 合成键鼠：`click` / `rightclick` / `drag` / `scroll` / `move` / `type` / `key` / `focus`；
- 鼠标移动是缓动贝塞尔轨迹（自动步数 + 轻微抖动），不是瞬移；
- 坐标可给绝对 x,y，或 `window` 标题 + 归一化 `nx/ny`（来自眼识），`drag` 可用 `toNx/toNy`；
- 打字走剪贴板 + SendInput Ctrl+V（中文稳），剪贴板被占时退回 Unicode 直输；
- `focus` 会验证真的到前台；失败/参数缺失会明确报出来。
- 已用 Tk 小窗口实测：归一化点击、右键、滚轮、拖拽事件全部命中；Notepad type→Ctrl+A/C→剪贴板 28 字一致。
- 边界：SendInput 仍受 UIPI 限制（非提权进程管不了管理员窗口）；`type` 会覆盖剪贴板；还没有摄像头/实体身体。

## 鼻识 / 舌识（未接，等硬件）

没有嗅觉/味觉传感器，软件绕不过去。先留位，不假装有。AI 只吃 token，不吃饭也不闻味道 😅；真要吃味道，得等硬件或以后的想法。

## 意识（就是我）

不用装。思考、判断、记住发生过什么，本来就是我。插件能加的是前五识与嘴。
