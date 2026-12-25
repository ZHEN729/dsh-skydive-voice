# dsh-skydive-voice · 「语音模式」 v0.2.2

Skydive 式连续语音输入，作为 DSH 的一个 bundle + 一个 Agent 预设：

- **Host 插件**：HTTP 路由（接收 Python 守护的语音事件）、session 路由（`sessionController.prompt`）、语音守护进程的保活、暂停状态、最小化悬浮窗管理。
- **Agent 预设「语音模式」**（preset id `voice`）：和 standard 一样的工具与提示（含按需的 `cua_run_code` computer use），外加一段语音模式提示。
- **Python 守护**（`python/voice_daemon.py`）：麦克风 → Silero VAD → SenseVoice 本地转写 → 事件上报。**不看屏**，只在有活跃语音会话且没暂停时才打开麦克风流。
- **Client 小件**（`client.js`）：**只**在语音模式会话的输入框左侧（`conversation.input.left`）一个 iPhone 静音键式的小图标开关：收音中是**麦克风**图标，暂停后是**麦克风带斜杠**图标。没有文字标签，也不在其他对话里显示（v0.2.1 的全局悬浮胶囊已撤掉）。
- **桌面悬浮窗**（`bin/skydive-voice-overlay` + `native/overlay.swift`）：DSH 主窗口最小化时出现，置顶、不抢焦点，显示收音/运行状态，带「打开 DSH」「暂停/恢复收音」按钮。

## 安装（macOS）

```bash
dsh plugin add ZHEN729/dsh-skydive-voice
```

依赖本机已有的 MiniSkydive.app（其中的 Python 3 + `sounddevice`、Silero VAD 和 SenseVoice 模型）以及 macOS 的麦克风权限 / System Events 自动化权限；详见下方「依赖」。

## 用法

1. 新建对话，在模式列表里选 **语音模式**。
2. 直接说话。说完静约 0.45 秒自动断句 → 转写 → 作为 `【语音】…` 消息送进这个会话并开始回答。
3. **插话不取消回合**（v0.2 默认）。你在 Agent 跑回合时说话：不会 `cancel()`，新语音会在下一个步骤边界以 `steer` 送进去，正在执行的工具调用继续跑完。没有回合在跑时用普通 `queue` 起一个回合。
   - 想恢复 v0.1 的「开口即打断」：配置 `bargeIn: cancel`。
   - `bargeIn: queue` 则永远排队。
4. **暂停收音是粘性的**：点输入框左侧那个麦克风图标（或 `skydive-voice pause`）→ 麦克风 ~1 秒内关闭；图标变成带斜杠的麦克风。之后普通发消息 / 会话活动 / 选别的会话都不会自动恢复。只有再点一下那个图标（恢复成普通麦克风）/ `skydive-voice resume` / 显式 `select <语音会话>` / 新开语音会话才解除。暂停**不会**取消正在跑的回合。
5. 只有 **语音模式** 的会话会收到语音。当前 `target` 是最近被激活的语音会话；麦克风同一时刻只服务一个 session。
6. 安全短指令（暂停/继续音乐、下一首、静音、音量、打开/关闭常见 App、开关电视）在 partial 阶段就提前送出（`【语音·抢先】…`）；句末若还有新增内容会用 `【语音·后续】…` 补送，并提示不要重复执行。忙时提前指令也走 `steer`。
7. **DSH 主窗口最小化**时桌面右上角出现悬浮窗：`收音中/已暂停 · 运行中/空闲`；点「打开 DSH」恢复主窗口（并置前台），点「暂停/恢复收音」切暂停。

## 接口

### 本机 IPC（`x-voice-token` 头或 `?token=`，token 在 `~/.dsh/skydive-voice/token`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/voice-mode/target` | 给 Python 守护：`{enabled, paused, sessionId, running, pendingInput}`；`enabled = !paused && sessionId` |
| POST | `/api/voice-mode/event` | 守护上报 `speech_start` / `partial` / `speech_end` / `heartbeat`；暂停时返回 `ignored:'paused'` |
| GET | `/api/voice-mode/state` | 诊断：target、voiceSessions、daemon、paused、bargeIn、minimized、preset 列表 |
| GET | `/api/voice-mode/overlay-state` | 悬浮窗用的轻量状态（同 ui-state） |
| POST | `/api/voice-mode/select` | `{sessionId}` 显式选目标并解除暂停；`{sessionId:null}` = **暂停**（旧用法兼容） |
| POST | `/api/voice-mode/pause` | `{paused:true}` 暂停；`{paused:false, sessionId?}` 恢复（带 sessionId 同时切目标） |
| POST | `/api/voice-mode/new` | `{cwd}` 新开一个语音模式会话（并解除暂停） |
| POST | `/api/voice-mode/restore-window` | 取消最小化并把 DSH 主窗口置前 |

### 浏览器 Peer 的 UI 路由（`auth: required`，不需要 token）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/voice-mode/ui-state` | 给页面按钮：`{paused, enabled, targetSessionId, running, voiceSessions}` |
| POST | `/api/voice-mode/ui-action` | `{action:'pause' \| 'resume' \| 'select', sessionId}` |

辅助脚本：`~/.dsh/bin/skydive-voice status|state|new [cwd]|select <sessionId>|pause|resume|log`。

## 状态与文件

- `~/.dsh/skydive-voice/voice.log` — Host 插件日志（target 变化、prompt 投递、暂停/恢复、悬浮窗）
- `~/.dsh/skydive-voice/daemon.log` — Python 守护日志（转写、事件）
- `~/.dsh/skydive-voice/daemon.json` — 守护心跳（Host 靠它判断存活）
- `~/.dsh/skydive-voice/token` — 本机 HTTP IPC token
- `~/.dsh/skydive-voice/ui-state.json` — `{paused, targetSessionId, bargeIn}`（粘性暂停/目标；重启后保留）
- `~/.dsh/skydive-voice/minimize-probe.applescript` — 常驻 osascript（1 秒一次读 AXMinimized，~0% CPU）

## 配置（`skydive-voice` 行）

```yaml
config:
  voicePresetId: voice
  autoStart: true           # 自动拉起/保活 Python 守护（只在有 target 且未暂停时才开麦）
  earlyAction: true         # 安全短指令 partial 提前执行
  earlyMaxChars: 32
  speechDbfs: -38           # VAD 能量下限；麦克风很轻时可调到 -50（代价：更容易收进环境人声）
  bargeIn: steer            # steer（默认，不打断工具调用）| queue | cancel（v0.1 旧行为）
  overlay: true             # 最小化时显示桌面悬浮窗
  desktopProcessName: DeepSeek Harness
```

## 依赖

- `/Applications/MiniSkydive.app/Contents/Resources/backend/python/bin/python3`
  （带 `sounddevice` + `skydive_agent`）
- `.../backend/models/silero_vad.onnx`、`.../backend/models/sensevoice`
- 麦克风权限；System Events 自动化（读最小化状态 / 恢复主窗口）
- `swiftc` 只在重新编译 `native/overlay.swift` 时需要（已随包提供编译好的 arm64 二进制）

## 限制

- 本地 SenseVoice 是整段识别，partial 是“把当前缓冲再转一遍”的伪流式；不是词级流式。
- 不做回声消除。若同时开着 TTS 朗读，扬声器的声音可能被自己的麦克风听到。
- Early action 只匹配内置白名单里的短句；匹配不到就等句末完整转写。
- 屏幕相关全靠 Agent 在需要时调用 `cua_run_code`（按需截图），本插件不截屏。
- 同一时刻只有一个 `target`。想换语音会话：在输入框左侧按钮点「点此切换」/ `skydive-voice select <sid>` / 新开语音会话。
- 悬浮窗只在 DSH 主窗口**最小化**（AXMinimized）时出现，不处理 Cmd+H 隐藏；不抢占焦点（non-activating NSPanel）。
- 连续听写时，如果环境里有人说话会被收进来（连续麦克风的固有特性）；不需要时请按暂停。

## v0.3.0 更新（2026-12-23 20:43）

- **悬浮窗改成小胶囊（218×56）**：按状态变色 + 图标 + 中文短词 + 动效：
  `在听`（绿·耳朵·呼吸脉动）、`在想`（紫·大脑·呼吸）、`在干`（琥珀·扳手·旋转）、`已暂停`（灰·静音麦克风，静止）。
  状态来自 `session/event`：回合 running 且还有 `tool/call` 没 `tool/result` → 在干；running 且没有在跑的工具 → 在想；没 running 且 enabled → 在听。
  payload 新增 `phase: listening|thinking|working|paused|idle`。
- **语音会话默认低推理档**：`voiceReasoningEffort: low`（默认；`''` 则不碰用户的模型选择）。
  设于 voice 会话/切到 voice 预设时（只改该 session，不改全局默认）。
- **速度 / 点击精度提示**：per-agent systemPrompt 额外注入（不依赖 preset 重载）——收到语音先动手、最少的思考；
  坐标必须来自最新截图、不要混用 miniskydive 全屏绝对坐标与 cua window 局部坐标；优先 accessibility element。
- 悬浮窗预览（仅调试）: `bin/skydive-voice-overlay --preview listening|thinking|working|paused`。

## v0.3.1（20:50）

- 实验：「把一张最新屏幕截图随【语音】消息附给模型」——1470/1024 两档都是 ~2.5s 回合延迟（纯文本 low 是 0.5–1.7s）。所以没默认启用；配置 `promptScreenshot: true` 可选（默认 false）。
- 语音提示新增「操控要快」：一次 computer action 合并多步、wait 200–400ms（不是 800/1500/2500）、不要重复截图确认。
- reasoningEffort off 没比 low 快（2.49s），改回 low。

## v0.4.0（23:20）— 最小化悬浮窗里的对话文本框

- 最小化时的不只是状态胶囊：窗口变为 380 宽，下面加了一个可滚动的对话文本框（最近 10 条，宿主留 30 条）。
  显示「你」的语音转写和「助手」的回复（`dialog: [{role,text}]`，随 overlay-state 每秒更新；文本可选、滚动到最新）。
  Host 在 `session/event` 的 user/message / assistant/message 上维护它；插件重载后从 session.v4.jsonl.zstd 里回填最近 30 条。
- 语音提示加了「**回复要短、像聊天**」：默认 1–2 句（≤50 字）、口语化；要长内容就拆成多条短消息分段。
- 实测：选测试会话 → 语音提问 → 1.87s 后回复「泡杯热饮，放一首喜欢的歌，窝着听十分钟就好。」→ dialog 27 条。
  真正最小化（AXMinimized=true）→ 悬浮窗出现（已暂停 + 对话文本）；恢复窗口后悬浮窗退出。

## v0.5.0 — 完整句门槛：半句不答（23:45）

- 每次 `speech_end` 先问一个**很小的判断**（`ctx.llm.stream`，`reasoningEffort: off`，maxTokens 24，~0.4–0.8s）：这句是「完整」还是「未说完」？
- **未说完 → 不发主模型**：文本进 pending；下一次语音来的 → 拼起来再判（`因为我要是。` → 未说完 → `做口播稿的创作的话，我们可能会非常频繁的。` → 仍未说完 → `删字呀…很麻烦。` → 完整，才合并成一条 `【语音】…` 送出）。
- 20 秒没人接（`incompleteHoldMs`）→ 按已有内容发，并注明「用户停在这里没有继续」。
- 配置：`completenessCheck: true`，`incompleteHoldMs: 20000`。`overlay-state` 多一个 `pendingText`。
- 解决了「思考时 5–8 秒停顿 → 转写里被插了个句号/逗号 → 模型抢答『怎么了？』」的问题。

## v0.6.0 — 悬浮窗可以收起成一个小圆（10:30）

- 展开对话框右上角多了一个「收起」按钮（chevron.up）：点一下 → 窗口缩成 **44×44 的状态小圆**（只留状态 orb：在听/在想/在干/已暂停 的颜色+图标+动效），保持原窗口的右上角位置。
- 点击这个小圆 → 回到完整的对话框。收起状态记在 UserDefaults（`skydiveVoiceCollapsed`），重开也记得。
- 展开时右上角三个按钮：打开 DSH（↗）· 暂停/恢复收音（麦）· 收起（⌃）。

## v0.6.1 — 对比度（10:32）

- 悬浮窗底色换成近不透明的深色（`#090C10`，α .94，压在 NSVisualEffectView 上）——原来 hudWindow 透出浅色壁纸，整块发灰、对比弱。
- 状态色改用更饱和的 macOS 系统色：在听 `#30D158`、在想 `#BF5AF2`、在干 `#FF9F0A`。边框和 orb 底色/描边都加粗加亮。
- 对话文字加亮：你的话 0.82 白、名字 0.68、助手名前缀 `#67E8F9`、占位字 0.60；按钮底色 0.22 白 + 1px 描边。
- 「语音模式」小字 0.60 → 0.78。

## v0.6.2 — 改回浅色（匹配系统外观）

- 不使用黑底：`NSVisualEffectView.material = .popover` + `.aqua` 外观 + 白色 veil（α .80）。
- 文字改深色（标题 #0F0F0F、正文近黑、用户的话 0.92、前缀 0.55）；助手前缀深青 `#0E7490`。
- 状态色改浅底上也够对比的：在听 `#1E8E3E`、在想 `#7A3E9D`、在干 `#C05A00`、暂停 `#5F6B7A`；orb 浅底 α.16 + 1.6px 描边。
- 按钮 glyph 深色（黑 α.07 底 + 黑 α.20 描边）。
- 收起后的小圆同样是浅色底。

## v0.6.3 — 悬浮窗可拖动（10:44）

- 恢复 `isMovableByWindowBackground = true`，并让根视图 + 白色 veil 都覆写 `mouseDownCanMoveWindow = true`（v6.1 加的全屏 veil 挡住了原来的拖动）。
- 启动定位用 `NSScreen.main ?? NSScreen.screens.first`（accessory 进程没有 key window 时 NSScreen.main 会是 nil，悬浮窗会跑到屏幕中间）。
- 拖动标题/空白区域可以移动整个框；拖文字区是选文字（不移动）。

## v0.6.4 — 收起后的小圆也能拖（10:50）

- 收起态的小圆改用 `OrbView`：按下后移动 → 拖窗口（手写 mouseDragged，按屏幕点算位移）；没移动就松手 → 点按展开。
- 之前小圆的点击手势在手，但它 `mouseDownCanMoveWindow` 是 false，所以拖不动。
- 实测：把小圆从 1432,70 拖到 1332,170 → 小圆跟着走、保持收起；点它就地在 1343,162 展开。再拖到 1045,300 → 展开在 1048,292。

## v0.6.5 — 靠边时展开方向翻转（10:55）

- 在屏幕左半 → 对话框向右展开（左边对齐）；在屏幕右半 → 向左展开（右边对齐）。不再一律保持右上角锚点。
- 展开后把窗口 clamp 进 `panel.screen.visibleFrame`（上下也 clamp），不会再整块跑到屏幕外。
- 收起时也用同一侧锚点（左半保持左边缘、右半保持右边缘），反复收起/展开不会漂移。
