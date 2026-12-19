# 眼识 + 身识 打磨记录（2026-12-19）

> 手和脚都归「身识」。与 `EYE-PLAN.md`（12-02 设计稿）相比，这里记的是**已经实现后的实测与修复**。

## 这轮改了什么

### 眼：senses_state
- 修显示 bug：主机曾把 `luma` 对象和 `colors` 对象直接拼进字符串，用户看到 `亮度 [object Object]，主色 [object Object]`。
- 服务端 `state_source` 改用 `PIL.ImageStat`（不再 `list(img.getdata())` 全量遍历大图）：mean 用 RGB 统计、luma 用灰度统计并补 `std`；新增 `contrast`（max−min）和 `ms`。
- 新增 `points`：[{x,y}] 归一化采样点，返回每个点的 hex。
- 实测（20% × 20% 屏幕区域，91ms）：
  `（screen，91ms）平均 #42575d，亮度 82（0–255，σ59.6），对比 255，主色 #203030 13% / #102020 8% / #102030 8%，点 (0.5,0.5)=#1f4961；(0.1003,0.0995)=#181e1d`
- 改前：`（screen）平均 #42575d，亮度 [object Object]，主色 [object Object] / [object Object] / [object Object]`

### 眼：senses_watch
- 修 `watch_status`：到 deadline 后旧实现 `stop` 事件没置位，`running` 永远 true（`remaining:0`）。现在 `running = stop未set 且 now < deadline`。
- 修重启竞态：加 `generation`；旧线程停止后即使刚从 `resolve_source` 回来，也不能再写 `_WATCH`。`watch_stop` 现在会 `thread.join(timeout=1.0)` 再清 thread。
- 实测：`senses_watch start source=screen fps=1 seconds=5` → 等 6s 查 `/watch/status`：**改前 `running:true, remaining:0`；改后 `running:false, remaining:0`**。
- 还没压测：连续 start/stop 很多次是否完全稳；`watch_poll` 的 pending 最多 4 块只 OCR 前 2 块是设计；没改。

### 手：hands_act / hands.py
- `hands.py` 设置和眼识相同的 per-monitor DPI aware，避免缩放屏上“眼给的点”和“手点的点”差 DPI。
- `focus` 现在验证 `GetForegroundWindow() == hwnd`；被前台锁拦住时用 `AttachThreadInput` 重试；还不成功就抛错（不再默默对错误窗口操作）。
- 主机层校验：`focus` 必须有 `window`，`type` 必须有 text，`key` 必须有 key，`click` 必须有 x/y 或 window+nx/ny；错误返回一句人话。`click` + nx/ny 不再调两次 `/windows`。
- 子进程改为收 stderr（UTF-8）并转成“手没动成（退出码 X）：原因”，不再只给退出码。
- 实测：新开 Notepad → `hands_act type window=无标题-记事本` 输入「六识打磨测试：手能打字，眼能读回。123 abc」→ `ctrl+a` → `ctrl+c` → `Get-Clipboard` 取回 **24 字完全一致**。说明 type 的剪贴板路径正确（中文没乱码）。
- 注意：`type` 会**覆盖剪贴板**（原设计如此）。`focus` 不成功会报出来。
- 未做：右键 / 滚轮 / 拖拽 / 保存 Ctrl+S 专项；click 的 nx/ny 映射没做真人验证（只做了 type/key 闭环）。

## OCR 准确率（15:35 已修一版）
- 同一张 Notepad 截图对照：原始/2x 彩色把「手能打字」读成「手自了字」；**2x 灰度**、3x、2x+unsharp、2x autocontrast 都能读对。
- 因此 `ocr_image` 现在先转灰度再送 Windows OCR；`read_source` 默认 `scale` 从 1 改为 **2**（host 主工具 `senses_read` 也默认传2）。小字仍建议 3。
- 同时修了 Windows OCR 的 `max_image_dimension` 上限：放大后超过 10000 的图片会先等比压回，避免 4K×3 直接失败。
- 复测（同一张截图）：改前 scale2 彩色 =「六识打磨测试：手自了字，眼能读回。123 abcl」；改后默认 =「六识打磨测试：手能打字，眼能读回。 123 abc」**关键句读对了**，218.5ms / 3360x1998。`senses_find` 同图找「手能打字」→ 命中，归一化框中心 (0.105,0.063)。
- 注意：菜单栏/状态栏等仍会被 OCR 读成怪字（「文旧编辑…」等），这是 Windows OCR 的局限；不是全图都完美。没换引擎，仍没有置信度分数。

## 复跑入口
- `senses_state` 传入 `region:{x:0,y:0,w:.2,h:.2}` + `points` 看格式化。
- `senses_watch` start(seconds=5,fps=1) → 等 6s → POST `http://127.0.0.1:7350/watch/status` 应 `running:false`。
- Notepad 手测（已做，窗口已关）：开 Notepad → senses_windows 找 hwnd → hands_act type → key ctrl+a/ctrl+c → Get-Clipboard 对比。

## Round 2 · 听声看人 + 底层键鼠兜底（15:41–15:46）

### 声音→画面锚点（voice_anchor）
- `index.js` 新增 `voiceAnchors` 环（最多8条）/`captureVoiceAnchor`：`voice_live` watcher 收到 `speech_start` 就异步 `/capture source=screen` 抓全屏 + `/windows` 找 foreground（eye_server 的 `list_windows` 新增 `foreground` 布尔）+ `/read file:<shot>` OCR（scale1，1600字）；final 事件按 turnId 把「听到了什么」贴回同一锚点。
- 新增工具 `voice_anchor`：`last`（最新完整：听到/前台窗口/截图路径/画面说话线索/OCR）、`list`、`clear`。
- 实测：source=system 播「你在我眼里就是卧底，等着出局吧。」→ `voice_anchor last`：turn1，听到原文；前台窗口 `[132010] 我的大肥鱼“溯” — DeepSeek Harness（DeepSeek Harness.exe，1296×828 @1244,600）`；截图 `...shots\eye-20261219-154146-471.png`（3840×2160）；`画面里的说话线索` 抓到一行包含「语音说话练习活…」的 OCR（有错字，只算弱线索）。
- 局限：还没有人脸/主动说话高亮识别，锚点是“截图+OCR+窗口”证据，让模型能看；不默认把图/OCR 塞进上下文（用 `voice_anchor` 拉）。环形只存在内存，reload 丢；截图文件仍在 shots 目录。截图可能含隐私：展示/上传前清。

### hands：SendInput + 鼠标轨迹 + rightclick/scroll/drag/move
- `hands.py` 重写：鼠标/键盘全部用 Windows `SendInput`（INPUT 结构），不再用 keybd_event/mouse_event；type 仍走剪贴板+SendInput Ctrl+V（剪贴板被占则退回 Unicode 逐字）。
- 鼠标移动：`move_path` 走二次贝塞尔，smoothstep 缓动 + 轻微随机抖动；步数由距离自动定（最多80步、每步4–11ms）。
- 真实采样：从 (2010,1320)→(1200,1000)，20ms 采样到 19 个不同位置，路径长871.1 vs 直线870.9，最大偏差1.7px（太直）→ 把弧度参数调大。复测 (1200,1000)→(2000,1300)：18个不同位置、路径854.7 vs 直线854.4、最大偏差4.3px。有缓动弧线，不是瞬移。
- 新 action：`rightclick`、`scroll`（delta 格，正=上）、`drag`（x,y → toX,toY / 可选 toNx,toNy）、`move`；`click` 也带轨迹。host 仍支持 window+nx/ny。
- 回归：新 SendInput 路径下在 Notepad 输入 28字「底层键盘兜底：SendInput 轨迹测试 012345」→ Ctrl+A/C → 剪贴板 28字完全一致。`rightclick` 后 `senses_read` 看到“剪切/复制/粘贴/删除”菜单→Esc 关闭；`scroll -2` 接口正常返回（没有视觉验证滚动效果）。drag 只实现未视觉验证。
- 注意：`type` 仍会覆盖剪贴板。SendInput 底层但受 UIPI 限制（非提权进程无法操作管理员窗口）；遇到游戏 anti-cheat/raw input 也不保证。所谓 99.999% 现实里别写死，但这是最底线的后备路线。

## Round 3 · OCR 一致性 + 归一化点击/右键/滚轮/拖拽实测（15:51–15:55）

- OCR 无 confidence → 加可选 `consensus=true`（`eye_server.read_source`）：默认2x灰度 + 另一遍3x（即 `alt_scale`），用 difflib 比较去标点后的文本，返回 `consensus:{alt_scale, similarity, alt_text, alt_chars}`；host `senses_read` 头部显示「两遍一致度 NN%」；<0.9 时把另一遍的读法列出来。实测同一张 Notepad shot：580.5ms（约2倍）、**两遍一致度95%**、关键句正确。
- 注：这个是 agreement（一致性），不是真概率置信度；Windows OCR 本身无 confidence。若要真 per-word confidence 需接 RapidOCR/PaddleOCR。
- 新建 `<开发机>\voice\realtime\eye_input_probe.py`（测试探针，未随插件发布）：Tk 小窗口（标题 SixSensesInputProbe，760x460+400+260），记录 left/right/wheel/drag 事件到 `%TEMP%\six-senses-input-probe.json`。验证后已关窗。
- 实测：
  - `senses_find window:984002 TARGET` → 命中「CL ℃ K TARG ET」在 (0.604,0.191)；`hands_act click window+nx/ny` → 屏幕 (869,355); Tk log `left,869,355` ✓。
  - `hands_act scroll window+nx/ny delta=2` → Tk log 2 个 `wheel,788,559` ✓。
  - `hands_act drag window+nx/ny .3,.65 → toNx/toNy .7,.65` → 计算 (633,584)→(943,584)，Tk log **22 个 drag 事件**从638,584到943,584 ✓。
  - `hands_act rightclick window+nx/ny .5,.6` → Tk log `right,788,559` ✓。
- 全部回归通过。Tk 窗口已关闭、Notepad 已关闭。

## Round 4 · 代码清理与效率检查（16:00 左右）

- 用 pyflakes 静态检查两个侧车（临时装到 %TEMP%\pyflakes_tmp，不进项目依赖），先报 4 项，修完 **exit 0**：
  - eye_server: 删 unused `win32clipboard` import；`find_source` 删 unused `rw,rh`，简化区域换算。
  - hands: 删 unused `sys` import。
- host index.js 删掉两个只增不读的废计数 `liveBargeIns` / `liveEchoIgnores` 及其 += 行（打断/回声仍有 preview.log 文字证据，不依赖计数器）。
- `crop_region` 边界修正：负起点/越界现在会同时缩右边界（旧的 x=-0.1,w=0.5 会变成 [0,0,50,50]；现在 [0,0,40,40]），合法区域结果不变（x0.2,w0.5 → [20,20,50,30] 已验证）。
- 清理后回归：senses_state 87.1ms（显示正确）；同一截图 consensus 95%；senses_find 命中 (0.105,0.063)；node --check / py_compile OK。
- 未找到其它只定义未引用的顶层符号（AST/regex 扫过）；未做进一步算法重写（没有靠谱收益就不动）。
