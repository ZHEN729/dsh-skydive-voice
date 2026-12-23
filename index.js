/**
 * dsh-skydive-voice · host half
 *
 * "Skydive-style" continuous voice input for DeepSeek Harness.
 *
 *   mic → Silero VAD (in Python daemon) → SenseVoice partial/final transcript
 *       → POST /api/voice-mode/event (this plugin)
 *       → sessionController.prompt({ mode: 'queue' | 'steer' }) on the ONE active
 *         session whose Agent preset is `voice` ("语音模式")
 *
 * Design notes
 * - The microphone is a single shared device. This plugin keeps exactly one
 *   `targetSessionId`: the most recently activated session that runs the
 *   `voice` preset. Other presets / sessions never receive voice input.
 * - speech_start: by default it does NOT cancel the running turn. (v0.1.0 did
 *   cancel on every speech_start — that killed in-flight tool calls; see
 *   ISSUES.md ISSUE-001.) `bargeIn` is configurable:
 *      'steer' (default) → final transcript uses sessionController.prompt
 *                          mode 'steer' while running (consumed at the next
 *                          step boundary, current tool call continues);
 *                          'queue' when idle
 *      'queue'           → always queue
 *      'cancel'          → legacy hard barge-in (cancel on speech_start)
 * - partial: only a small whitelist of safe, unambiguous short commands is
 *   forwarded before the sentence ends ("【语音·抢先】"); while a turn is
 *   running the early prompt also uses steer so it lands at a step boundary.
 * - speech_end: the final transcript is prompted (steer when still running,
 *   otherwise queue; see bargeIn above).
 * - `paused` is a sticky, user-owned pause: while true, /target reports
 *   enabled:false no matter what user activity happens; only an explicit
 *   resume/select/new clears it. Toggled from the in-page button (client.js)
 *   or `skydive-voice pause|resume`.
 * - When the DSH desktop main window is minimized an always-on-top AppKit
 *   overlay (bin/skydive-voice-overlay) shows 收音/运行 state and has
 *   打开 DSH / 暂停收音 buttons. It is shown with orderFrontRegardless on a
 *   non-activating panel, so it never takes focus.
 * - No screen capture here. The voice preset keeps the normal standard tools
 *   (including cua_run_code); screen grabs stay on-demand.
 * - The Python daemon is spawned lazily/kept alive by ensureDaemon(); it polls
 *   /api/voice-mode/target and closes the mic stream whenever enabled is false.
 */

import { execFile, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const STATE_DIR = join(DSH_HOME, 'skydive-voice')
const LOG_FILE = join(STATE_DIR, 'voice.log')
const DAEMON_FILE = join(STATE_DIR, 'daemon.json')
const TOKEN_FILE = join(STATE_DIR, 'token')
const UI_STATE_FILE = join(STATE_DIR, 'ui-state.json')
const MIN_PROBE_FILE = join(STATE_DIR, 'minimize-probe.applescript')
const OVERLAY_BIN = join(HERE, 'bin', 'skydive-voice-overlay')
const PY_DAEMON = join(HERE, 'python', 'voice_daemon.py')

export const name = 'dsh-skydive-voice'
export const inject = ['sessionController', 'webServer']

const DEFAULTS = {
  voicePresetId: 'voice',
  autoStart: true,
  earlyAction: true,
  earlyMaxChars: 32,
  python: '/Applications/MiniSkydive.app/Contents/Resources/backend/python/bin/python3',
  sileroModel: '/Applications/MiniSkydive.app/Contents/Resources/backend/models/silero_vad.onnx',
  asrModel: '/Applications/MiniSkydive.app/Contents/Resources/backend/models/sensevoice',
  daemonEnsureMs: 2000,
  defaultCwd: '',
  // Silero VAD energy floor (dBFS). -38 matches the upstream/prototype default
  // and is quiet enough to ignore room speech. Lower it (e.g. -50) for very
  // low-gain microphones at the cost of more false triggers.
  speechDbfs: -38,
  // 'steer' (default, no cancel) | 'queue' | 'cancel' (legacy hard barge-in)
  bargeIn: 'steer',
  // Voice sessions trade thinking depth for response latency: when the voice
  // preset becomes active we set the session's reasoningEffort to this value
  // ('' = leave the user's model choice untouched).
  voiceReasoningEffort: 'low',
  // Hold an obviously unfinished utterance (thinking pause) instead of
  // letting the model answer the half-sentence. Tiny classifier call decides.
  completenessCheck: true,
  incompleteHoldMs: 20000,
  // Attach a fresh screenshot to the 【语音】 prompt. Measured 2026-12-23: the
  // image adds ~1.8-2 s of vision latency per turn (0.5-1.7 s → 2.5 s), so it
  // is OFF by default. The agent still screenshots on demand via its tools.
  promptScreenshot: false,
  // floating status window when the DSH desktop main window is minimized
  overlay: true,
  desktopProcessName: 'DeepSeek Harness',
}

/** Strip punctuation and common sentence-final particles for command matching. */
function normalizeCommand(text) {
  return String(text || '')
    .replace(/[\s\u3000]/g, '')
    .replace(/[，。！？、,.!?…~～"'“”‘’（）()【】[\]]/g, '')
    .replace(/(吧|啊|呀|呢|哦|哈)+$/g, '')
    .trim()
}

/**
 * Safe short commands that may be acted on from a partial transcript.
 * Deliberately conservative: an ambiguous single verb ("暂停") never matches;
 * a media target / app name / TV is required.
 */
const EARLY_RULES = [
  /^(请|帮我|麻烦)?(暂停|停止|停一下|停掉|继续|恢复|接着放)(播放|放)?(音乐|歌|歌曲|视频|电视)(播放)?(一下)?$/,
  /^(请|帮我|麻烦)?(暂停|停止|继续)?(播放)(一下)?$/,
  /^(请|帮我|麻烦)?(下一首|下一曲|上一首|上一曲|切歌|静音|取消静音|关闭静音)$/,
  /^(请|帮我|麻烦)?(把)?(音量|声音)(调)?(大|小|高|低)(一点|一点点|点)?$/,
  /^(请|帮我|麻烦)?(调大|调小|加大|减小)(一点|点)?(音量|声音)$/,
  /^(打开|开|启动|关闭|关|关掉)(微信|浏览器|Safari|Chrome|备忘录|计算器|日历|邮件|终端|设置|访达|Finder|QQ|钉钉|飞书|抖音|音乐|网易云音乐|地图|相机|FaceTime|AppStore)(应用|app)?$/i,
  /^(打开|开|关闭|关掉|关)(客厅)?电视$/,
]

export function isEarlySafeCommand(text) {
  const t = normalizeCommand(text)
  if (!t || t.length > 32) return false
  return EARLY_RULES.some((re) => re.test(t))
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** Read or create the persistent local IPC token (0600). */
function loadOrCreateToken() {
  try {
    const existing = readFileSync(TOKEN_FILE, 'utf8').trim()
    if (/^[0-9a-f]{32,}$/.test(existing)) return existing
  } catch {
    /* create below */
  }
  const token = randomBytes(16).toString('hex')
  try {
    writeFileSync(TOKEN_FILE, token + '\n', { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* best effort */
  }
  return token
}

function rotateLogIfNeeded() {
  try {
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > 2_000_000) {
      renameSync(LOG_FILE, LOG_FILE + '.1')
    }
  } catch {
    /* ignore */
  }
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig || {}) }
  const VOICE = String(config.voicePresetId || 'voice')

  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
  } catch {
    /* ignore */
  }
  const token = loadOrCreateToken()

  const bargeIn = ['steer', 'queue', 'cancel'].includes(String(config.bargeIn))
    ? String(config.bargeIn)
    : 'steer'
  const savedUi = readJson(UI_STATE_FILE, null)
  let paused = !!(savedUi && typeof savedUi === 'object' && savedUi.paused)

  function osaOnce(script, timeoutMs = 4000) {
    return new Promise((resolve) => {
      try {
        execFile('/usr/bin/osascript', ['-e', script], { timeout: timeoutMs }, (error, stdout) => {
          resolve(error ? null : String(stdout).trim())
        })
      } catch {
        resolve(null)
      }
    })
  }

  let logWrites = 0
  function log(...args) {
    if (++logWrites % 200 === 0) rotateLogIfNeeded()
    const line = `${new Date().toISOString()} ${args
      .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')}\n`
    try {
      appendFileSync(LOG_FILE, line)
    } catch {
      /* ignore */
    }
    try {
      ctx.logger?.info?.(`[skydive-voice] ${args.join(' ')}`)
    } catch {
      /* ignore */
    }
  }

  // ── state ────────────────────────────────────────────────────────────────
  let disposed = false
  /** @type {string | null} the only session that may receive voice input now */
  let targetSessionId = null
  let targetReason = ''
  if (savedUi && typeof savedUi === 'object' && typeof savedUi.targetSessionId === 'string') {
    targetSessionId = savedUi.targetSessionId
    targetReason = 'restored'
  }
  /** @type {Map<string, {updatedAt:number, running:boolean}>} */
  const voiceSessions = new Map()
  /** @type {Map<string, {sessionId:string, startedAt:number, earlyFired:boolean, earlyText:string}>} */
  const utterances = new Map()
  const daemonState = {
    lastSeenAt: 0,
    lastSpawnAt: 0,
    child: null,
    lastError: null,
    timer: null,
  }
  let uiStateRequests = 0
  /**
   * Agent 的实时阶段，用于桌面悬浮窗：
   *   paused   → 用户暂停了收音
   *   listening→ 没在跑回合，麦克风在等下一句
   *   thinking → 回合在跑，模型在生成（还没有在执行的工具调用）
   *   working  → 回合在跑，至少一个工具调用还没返回
   * toolDepth 由 session/event 的 tool/call、tool/result 维护。
   */
  const activity = { toolDepth: 0 }
  /** Recent dialog for the minimized overlay's text box. [{role:'user'|'assistant', text}] */
  const dialog = []
  let dialogSeedFor = null

  function extractTextBlocks(content) {
    if (!Array.isArray(content)) return ''
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim()
  }

  function pushDialog(role, text) {
    const t = String(text || '').trim()
    if (!t) return
    const last = dialog[dialog.length - 1]
    if (last && last.role === role && last.text === t) return
    dialog.push({ role, text: t })
    while (dialog.length > 30) dialog.shift()
  }

  /** Reload the last turns from the persisted session log (for after restart). */
  async function seedDialog(sessionId) {
    if (!sessionId) return
    dialogSeedFor = sessionId
    try {
      const z = await import('node:zlib')
      if (typeof z.zstdDecompressSync !== 'function') return
      const sessionsRoot = join(DSH_HOME, 'sessions')
      let file = null
      try {
        for (const d of readdirSync(sessionsRoot)) {
          const f = join(sessionsRoot, d, sessionId, 'session.v4.jsonl.zstd')
          if (existsSync(f)) { file = f; break }
        }
      } catch {}
      if (!file) return
      const raw = z.zstdDecompressSync(readFileSync(file)).toString('utf8')
      const picked = []
      for (const line of raw.split('\n')) {
        if (!line) continue
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (ev.type === 'user/message' && ev.data && ev.data.source && ev.data.source.kind === 'user') {
          const tx = extractTextBlocks(ev.data.content).replace(/^【语音[^】]*】\s*/, '')
          if (tx) picked.push({ role: 'user', text: tx })
        } else if (ev.type === 'assistant/message') {
          const tx = extractTextBlocks(ev.data && ev.data.message && ev.data.message.content)
          if (tx) picked.push({ role: 'assistant', text: tx })
        }
      }
      if (dialogSeedFor !== sessionId) return
      dialog.length = 0
      for (const m of picked.slice(-30)) dialog.push(m)
      log(`dialog seeded: ${dialog.length} messages for ${sessionId.slice(0, 24)}…`)
    } catch (error) {
      log('seedDialog failed:', String(error && error.message ? error.message : error))
    }
  }

  function ensureDialogSeed(sessionId) {
    if (!sessionId || dialogSeedFor === sessionId) return
    void seedDialog(sessionId)
  }

  // ── incomplete-utterance gate ────────────────────────────────────────
  // Voice ASR inserts punctuation at thinking pauses; a half sentence is not
  // a prompt. A tiny LLM call asks "完整 / 未说完" before the real agent sees
  // anything. Held text is merged with the next utterance and re-checked.
  let pendingSpeech = null
  let pendingHoldTimer = null

  const COMPLETENESS_SYSTEM = [
    '你是语音输入断句判断器：判断一段语音转写（SenseVoice，标点不可靠——标点可能只是说话人思考时停顿造成的）是否已经是一句「可以回答、可以执行」的完整发言。',
    '如果句子语法/语义明显还没说完（例如停在「因为」「的」「就是」「一次」「打算」「然后」等，后面还需要接着说），判为：未说完',
    '如果它是完整的问题、指令或陈述（可以有口头语/重复/语气词），判为：完整',
    '如果只是「嗯」「那个」「我」「就是」之类不成句的碎片，判为：未说完',
    '只输出一个词：完整 或 未说完。不要解释。',
    '',
    '示例：',
    '输入：因为我要是。 → 未说完',
    '输入：做口播稿的创作的话，我们可能会非常频繁的。 → 未说完',
    '输入：另外还有一个就是以现在这种这个这个状态。 → 未说完',
    '输入：等于就是我们完成一次任务，我们就。 → 未说完',
    '输入：哦，明白了。也就是说比如说我写完一次。 → 未说完',
    '输入：把这一句话先删掉。 → 完整',
    '输入：那这个界面会一直保留在前端吗？ → 完整',
    '输入：你先打开我的QQ音乐。 → 完整',
  ].join('\n')

  function clearPendingSpeech(reason) {
    if (pendingHoldTimer) {
      clearTimeout(pendingHoldTimer)
      pendingHoldTimer = null
    }
    if (pendingSpeech) log(`pending utterance cleared (${reason || 'clear'}): ${pendingSpeech.text.slice(0, 80)}`)
    pendingSpeech = null
  }

  function mergeSpeech(a, b) {
    const x = String(a || '').trim()
    const y = String(b || '').trim()
    if (!x) return y
    if (!y) return x
    if (y.startsWith(x)) return y
    if (x.endsWith(y)) return x
    return x + y
  }

  /** 'complete' | 'incomplete' | 'unknown' (classifier unavailable/error) */
  async function classifyUtterance(sessionId, text) {
    if (!config.completenessCheck) return 'complete'
    try {
      const llm = (typeof ctx.get === 'function' && ctx.get('llm')) || ctx.llm
      if (!llm || typeof llm.stream !== 'function') return 'unknown'
      const agents = (typeof ctx.get === 'function' && ctx.get('agents')) || ctx.agents
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
      const cur = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
      if (!cur || !cur.provider || !cur.model) return 'unknown'
      const ac = new AbortController()
      const to = setTimeout(() => ac.abort(), 8000)
      let out = ''
      const types = new Set()
      let fin = ''
      try {
        for await (const chunk of llm.stream({
          provider: cur.provider,
          model: cur.model,
          reasoningEffort: 'off',
          system: COMPLETENESS_SYSTEM,
          messages: [{ role: 'user', content: [{ type: 'text', text: '判断这句话：\n' + text }] }],
          temperature: 0,
          maxTokens: 24,
          signal: ac.signal,
        })) {
          if (chunk && chunk.type) types.add(chunk.type)
          if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
          if (chunk && chunk.type === 'finish') fin = JSON.stringify(chunk.reason || {}).slice(0, 120)
        }
      } finally {
        clearTimeout(to)
      }
      const verdict = /未|不完整|not complete/i.test(out) ? 'incomplete' : /完整|complete/i.test(out) ? 'complete' : 'unknown'
      log(`completeness: ${verdict} (${out.trim().slice(0, 30)}) types=${[...types].join(',')} finish=${fin}`)
      return verdict
    } catch (error) {
      log('classifyUtterance failed:', String(error && error.message ? error.message : error))
      return 'unknown'
    }
  }

  function setPendingSpeech(sessionId, text) {
    pendingSpeech = { sessionId, text, at: Date.now() }
    if (pendingHoldTimer) clearTimeout(pendingHoldTimer)
    pendingHoldTimer = setTimeout(() => {
      pendingHoldTimer = null
      void flushPendingSpeech('timeout')
    }, Math.max(1000, Number(config.incompleteHoldMs) || 20000))
  }

  async function flushPendingSpeech(reason) {
    if (!pendingSpeech) return
    const { sessionId, text } = pendingSpeech
    pendingSpeech = null
    if (pendingHoldTimer) { clearTimeout(pendingHoldTimer); pendingHoldTimer = null }
    log(`pending utterance delivered on ${reason}: ${text.slice(0, 120)}`)
    const st = await sessionState(sessionId)
    const mode = deliveryMode(st)
    const body = `【语音】${text}\n（用户停在这里没有继续；请按已有内容回应。）`
    await promptSession(sessionId, body, mode)
  }

  const overlayState = {
    /** null = unknown, true/false = last probe answer */
    minimized: null,
    probe: null,
    child: null,
    lastErrLogAt: 0,
  }

  function persistUiState() {
    try {
      writeFileSync(
        UI_STATE_FILE,
        JSON.stringify({ paused, targetSessionId, bargeIn, at: Date.now() }, null, 2),
      )
    } catch {
      /* ignore */
    }
  }

  /** Sticky user pause. Activity never flips it; only explicit resume/select/new does. */
  function setPaused(value, reason) {
    const next = !!value
    const changed = next !== paused
    paused = next
    if (changed) {
      log(next ? `收音已暂停 (${reason})` : `收音已恢复 (${reason})`)
      persistUiState()
    }
    if (next && pendingSpeech) clearPendingSpeech('paused')
  }

  const extraPromptByAgent = new WeakMap()
  const VOICE_EXTRA_PROMPT = [
    '## 语音模式 · 即时操作补充',
    '',
    '- 速度优先：这是语音对话，用户说完一句就要马上看到动作。收到【语音】后先用最少的思考直接执行：该调用工具就立刻调用工具，不要先长篇复述或写计划；做完再用一句短话汇报。能合并成一个工具调用就合并。',
    '- **回复要短、像聊天**：默认 1–2 句话（≤50 字）就够，口语化，别复述用户的话，别展开长计划/清单。确实要长内容时，拆成多条短消息（每条 1–3 句，空行分段），不要一次甩一大篇——用户是在最小化的悬浮窗里读你的字。',
    '- 点击要准：坐标必须来自最新一次截图自身的像素（看它返回的 W×H）。不要用旧截图或被缩放的截图坐标。用 mcp__miniskydive__computer_action 时保持默认 max_edge=1470（不要传 1100 之类会缩小的值），用它返回的截图坐标；cua_run_code 优先用 getAccessibilityTree() 返回的 element id 调 invoke(id)/click(id)，没有元素才用坐标点击。窗口/内容变了要重新截图再点。**两套坐标不要混用**：mcp__miniskydive__computer_action 用全屏绝对坐标（取自它自己的 screenshot）；cua_run_code 的 window.click 用该窗口截图里的局部坐标。',
    '- 操控要快：一次 computer action 里能连续做的动作就合并（click + wait 300 + type / hotkey 之类一起给）；每次操作后的 wait 用 200–400 ms，不要 wait 1500/2500 死等；拿到返回的 screenshot 看结果就马上做下一步，不要重复截图、不要来回确认。',
    '- **别踩 30 秒的 cua 审批等待**：cua.getApp 对尚未授权的 App 会弹审批并等 30 秒后才返回 APP_ACCESS_TIMED_OUT。语音模式的 GUI 操作优先用 mcp__miniskydive__computer_action（open_app / click / type / hotkey / screenshot，这台机器已授权、无需逐 App 审批）；cua 只用于它没有的能力。遇到 APP_ACCESS_TIMED_OUT 立刻改用 miniskydive，不要重试同一 App。不必先 cua.getCapabilities()、也不必重复加载 computer-use skill。',
    '- 用户会在你打字/操作的过程中补充语音（steer 消息）：立即把新语音当作对刚才那句的修改/指令（例如「删」「不对」「换一行」），马上改，不要等。',
  ].join('\n')

  /** The preset plugin is loaded per preset; prompt text edits may need a
   * restart. Append the live-updated speed/accuracy guidance to this agent's
   * own systemPrompt scope directly (nearest scope wins, per-agent only). */
  function ensureVoiceExtraPrompt(agent) {
    try {
      if (!agent || extraPromptByAgent.has(agent)) return
      const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : null
      let sp = presets && typeof presets.serviceFor === 'function' ? presets.serviceFor(agent, 'systemPrompt') : null
      if (!sp || typeof sp.section !== 'function') sp = agent.ctx && agent.ctx.systemPrompt
      if (!sp || typeof sp.section !== 'function') {
        log('extra prompt: no systemPrompt service on agent scope')
        return
      }
      const dispose = sp.section({ name: 'skydive-voice-speed', order: 51, text: VOICE_EXTRA_PROMPT })
      extraPromptByAgent.set(agent, dispose)
      log('voice extra prompt attached')
    } catch (error) {
      log('ensureVoiceExtraPrompt failed:', String(error && error.message ? error.message : error))
    }
  }

  /** Voice sessions are about 秒级反应: default the session's effort to low. */
  function maybeTuneVoiceEffort(sessionId) {
    const want = String(config.voiceReasoningEffort || '')
    if (!want || !sessionId) return
    try {
      const agents = (typeof ctx.get === 'function' && ctx.get('agents')) || ctx.agents
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
      const model = agent && agent.model
      if (!model || typeof model.current !== 'function' || typeof model.select !== 'function') return
      const cur = model.current()
      if (!cur) return
      ensureVoiceExtraPrompt(agent)
      if (cur.reasoningEffort === want) return
      model.select({ provider: cur.provider, model: cur.model, reasoningEffort: want })
      log(
        `voice effort → ${want} (was ${cur.reasoningEffort || 'default'}) on ${sessionId.slice(0, 24)}…`,
      )
    } catch (error) {
      log('maybeTuneVoiceEffort failed:', String(error && error.message ? error.message : error))
    }
  }

  function computePhase(running) {
    if (paused) return 'paused'
    if (!targetSessionId) return 'idle'
    if (running) return activity.toolDepth > 0 ? 'working' : 'thinking'
    return 'listening'
  }

  function setTarget(id, reason) {
    if (id === targetSessionId) {
      if (id && reason) targetReason = reason
      return
    }
    const previous = targetSessionId
    targetSessionId = id || null
    targetReason = reason || ''
    activity.toolDepth = 0
    log(
      `target → ${targetSessionId || '(none)'} (${targetReason})` +
        (previous ? ` from ${previous.slice(0, 24)}…` : ''),
    )
    persistUiState()
    maybeTuneVoiceEffort(targetSessionId)
    dialogSeedFor = null
    dialog.length = 0
    clearPendingSpeech('target-changed')
    ensureDialogSeed(targetSessionId)
  }

  function presetOfSummary(summary) {
    const p = summary?.projections?.values
    return p && typeof p === 'object' ? p.agentPreset : undefined
  }

  // ── session discovery ───────────────────────────────────────────────────
  async function refreshFromList() {
    try {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 8000)
      try {
        const result = await ctx.sessionController.list({}, ac.signal)
        if (disposed) return
        const list = Array.isArray(result) ? result : result && Array.isArray(result.items) ? result.items : []
        for (const it of list) {
          if (presetOfSummary(it) === VOICE) {
            voiceSessions.set(it.sessionId, { updatedAt: it.updatedAt || 0, running: !!it.running })
          }
        }
        if (!targetSessionId || !voiceSessions.has(targetSessionId)) {
          const candidate = list.find((it) => presetOfSummary(it) === VOICE)
          setTarget(candidate ? candidate.sessionId : null, candidate ? 'startup-list' : 'no-voice-session')
        }
        log(
          `list refresh: ${list.length} sessions, ${voiceSessions.size} voice, target=${
            targetSessionId || '(none)'
          }`,
        )
        maybeTuneVoiceEffort(targetSessionId)
        ensureDialogSeed(targetSessionId)
      } finally {
        clearTimeout(timer)
      }
    } catch (error) {
      log('list refresh failed:', String(error && error.message ? error.message : error))
    }
  }

  // ── voice prompt delivery ───────────────────────────────────────────────
  function execFileAsync(command, args, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      execFile(command, args, { timeout: timeoutMs }, (error, stdout) =>
        error ? reject(error) : resolve(String(stdout || '')),
      )
    })
  }

  let screenShotSeq = 0
  /**
   * Grab one fresh full-screen screenshot and admit it into the attachment
   * store. It is attached to the 【语音】 prompt itself, so the model already
   * sees the screen on its first step (no extra screenshot tool round-trip).
   */
  async function captureScreenAttachment() {
    const attachments = typeof ctx.get === 'function' ? ctx.get('attachments') : null
    if (!attachments || typeof attachments.saveImage !== 'function') return null
    const file = join(STATE_DIR, `screen-${process.pid}-${Date.now()}-${++screenShotSeq}.jpg`)
    try {
      const t0 = Date.now()
      await execFileAsync('/usr/sbin/screencapture', ['-x', '-t', 'jpg', file], 5000)
      // Retina 2940×1912 is ~700 KB and many visual tokens; the 1470-wide
      // logical-point image (same size MiniSkydive gives the model) is ~120 KB.
      await execFileAsync('/usr/bin/sips', ['-Z', '1024', file], 5000)
      const data = readFileSync(file)
      const ref = await attachments.saveImage({
        data: new Uint8Array(data),
        mediaType: 'image/jpeg',
        name: 'screen.jpg',
      })
      log(`screen captured: ${data.length} bytes, ${Date.now() - t0}ms → ${String(ref.attachmentId).slice(0, 20)}…`)
      return ref
    } catch (error) {
      log('captureScreenAttachment failed:', String(error && error.message ? error.message : error))
      return null
    } finally {
      try {
        unlinkSync(file)
      } catch {
        /* ignore */
      }
    }
  }

  async function promptSession(sessionId, text, mode, extra = {}) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 30000)
    const requestId = `voice-${Date.now()}-${randomUUID().slice(0, 8)}`
    try {
      const content = [{ type: 'text', text }]
      if (extra.screen) content.push({ type: 'image', attachment: extra.screen })
      await ctx.sessionController.prompt(
        {
          requestId,
          sessionId,
          mode,
          content,
          clientTimeZone: 'Asia/Shanghai',
        },
        ac.signal,
      )
      log(
        `prompt delivered (${mode}${extra.screen ? '+screen' : ''}) → ${sessionId.slice(0, 24)}…: ${text
          .slice(0, 120)
          .replace(/\n/g, ' ')}`,
      )
      return { ok: true }
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      log('prompt failed:', message)
      return { ok: false, reason: message }
    } finally {
      clearTimeout(timer)
    }
  }

  async function sessionState(sessionId) {
    if (!sessionId) return null
    try {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 5000)
      try {
        const st = await ctx.sessionController.state({ sessionId }, ac.signal)
        return st || null
      } finally {
        clearTimeout(timer)
      }
    } catch (error) {
      log('state failed:', String(error && error.message ? error.message : error).slice(0, 200))
      return null
    }
  }

  /** Prompt delivery mode for the current bargeIn policy. */
  function deliveryMode(st) {
    if (bargeIn === 'queue') return 'queue'
    return st && st.running ? 'steer' : 'queue'
  }

  // ── event handler (from Python daemon) ─────────────────────────────────
  async function handleVoiceEvent(ev) {
    const type = ev && ev.type
    const utteranceId = String(ev?.utteranceId || '')
    daemonState.lastSeenAt = Date.now()
    // Paused = the user stopped the mic. Do not accept any transcript while
    // paused (the daemon should not be sending them anyway).
    if (paused && type !== 'heartbeat') return { ok: true, ignored: 'paused' }

    if (type === 'speech_start') {
      if (!targetSessionId) return { ok: true, ignored: 'no-target' }
      const entry = {
        sessionId: targetSessionId,
        startedAt: Date.now(),
        earlyFired: false,
        earlyText: '',
      }
      utterances.set(utteranceId, entry)
      // prune stale utterances (e.g. a dropped speech_end)
      if (utterances.size > 20) {
        const cutoff = Date.now() - 5 * 60 * 1000
        for (const [id, u] of utterances) if (u.startedAt < cutoff) utterances.delete(id)
      }
      // DEFAULT: do not cancel. The final transcript steers into the next step
      // boundary (tool calls keep running). Only the legacy 'cancel' bargeIn
      // mode cancels here.
      let cancelled = false
      if (bargeIn === 'cancel') {
        const st = await sessionState(entry.sessionId)
        if (st && st.running) {
          try {
            ctx.sessionController.cancel({ sessionId: entry.sessionId })
            cancelled = true
            entry.cancelled = true
            log(`speech_start: cancelled running turn on ${entry.sessionId.slice(0, 24)}… (bargeIn=cancel)`)
          } catch (error) {
            log('cancel failed:', String(error && error.message ? error.message : error))
          }
        }
      }
      return { ok: true, sessionId: entry.sessionId, cancelled }
    }

    if (type === 'partial') {
      const entry = utterances.get(utteranceId)
      if (!entry) return { ok: true, ignored: 'unknown-utterance' }
      if (!config.earlyAction || entry.earlyFired) return { ok: true }
      const text = String(ev.text || '').trim()
      if (!text || text.length > config.earlyMaxChars) return { ok: true }
      if (!isEarlySafeCommand(text)) return { ok: true }
      entry.earlyFired = true
      entry.earlyText = normalizeCommand(text)
      const st = await sessionState(entry.sessionId)
      const r = await promptSession(entry.sessionId, `【语音·抢先】${text}`, deliveryMode(st))
      log(`early action fired: ${text}`)
      return { ok: true, early: true, delivered: r.ok }
    }

    if (type === 'speech_end') {
      const entry = utterances.get(utteranceId)
      utterances.delete(utteranceId)
      const sessionId = entry?.sessionId || targetSessionId
      if (!sessionId) return { ok: true, ignored: 'no-target' }
      const finalText = String(ev.text || '').trim()
      if (finalText.length < 2 && !pendingSpeech) return { ok: true, ignored: 'too-short' }

      if (entry && entry.earlyFired) {
        if (normalizeCommand(finalText) === entry.earlyText) {
          log(`speech_end: duplicate of early action, skipped: ${finalText}`)
          return { ok: true, skipped: 'duplicate-of-early' }
        }
        const wrapped =
          `【语音·后续】${finalText}\n` +
          `（前文已作为提前指令送出：「${entry.earlyText}」。如果该动作已经执行，不要重复执行；只处理上面这条完整语音里的新增内容。）`
        const st = await sessionState(sessionId)
        const mode = deliveryMode(st)
        const screen = config.promptScreenshot ? await captureScreenAttachment() : null
        const r = await promptSession(sessionId, wrapped, mode, { screen })
        return { ok: r.ok, mode, afterEarly: true }
      }

      // Merge with a held incomplete fragment, then gate on completeness.
      let text = finalText
      if (pendingSpeech) {
        if (pendingSpeech.sessionId === sessionId && Date.now() - pendingSpeech.at < 120000) {
          text = mergeSpeech(pendingSpeech.text, finalText)
        } else {
          clearPendingSpeech('stale')
        }
      }

      const verdict = await classifyUtterance(sessionId, text)
      if (verdict === 'incomplete') {
        setPendingSpeech(sessionId, text)
        log(`speech_end held (incomplete): ${text.slice(0, 120)}`)
        return { ok: true, held: true }
      }
      clearPendingSpeech('complete')

      const st = await sessionState(sessionId)
      const mode = deliveryMode(st)
      const body =
        entry && entry.cancelled
          ? `【语音·打断】${text}\n（上一回合已被你的新语音打断；它可能停在工具调用中途，最后一步可能未完成。必要时先检查状态再继续。）`
          : `【语音】${text}`
      const screen = config.promptScreenshot ? await captureScreenAttachment() : null
      const r = await promptSession(sessionId, body, mode, { screen })
      return { ok: r.ok, mode, merged: text !== finalText }
    }

    if (type === 'heartbeat') {
      return { ok: true }
    }

    return { ok: false, reason: 'unknown-event-type' }
  }

  // ── daemon management ───────────────────────────────────────────────────
  function daemonSnapshot() {
    const d = readJson(DAEMON_FILE, null)
    if (!d || typeof d !== 'object') return null
    return d
  }

  function daemonLooksAlive() {
    const d = daemonSnapshot()
    if (!d || typeof d.lastPollAt !== 'number') return false
    return Date.now() - d.lastPollAt < 15000
  }

  function spawnDaemon() {
    if (disposed || !config.autoStart) return
    daemonState.lastSpawnAt = Date.now()
    let origin = ''
    try {
      origin = ctx.webServer.getOrigin()
    } catch {
      /* ignore */
    }
    if (!origin) {
      log('spawnDaemon: no webServer origin yet')
      return
    }
    const args = [
      PY_DAEMON,
      '--origin',
      origin,
      '--token',
      token,
      '--state-dir',
      STATE_DIR,
      '--silero',
      String(config.sileroModel),
      '--asr',
      String(config.asrModel),
      '--speech-dbfs',
      String(config.speechDbfs),
      '--pid',
      String(process.pid),
    ]
    try {
      const child = spawn(String(config.python), args, {
        env: { ...process.env, DSH_VOICE_STATE_DIR: STATE_DIR },
        stdio: 'ignore',
      })
      daemonState.child = child
      daemonState.lastError = null
      child.on('error', (error) => {
        daemonState.lastError = String(error && error.message ? error.message : error)
        log('daemon spawn error:', daemonState.lastError)
      })
      child.on('exit', (code, signal) => {
        if (daemonState.child === child) daemonState.child = null
        if (!disposed) log(`daemon exited code=${code} signal=${signal}`)
      })
      log(`daemon spawned pid=${child.pid} origin=${origin}`)
    } catch (error) {
      daemonState.lastError = String(error && error.message ? error.message : error)
      log('spawnDaemon failed:', daemonState.lastError)
    }
  }

  function ensureDaemon() {
    if (disposed || !config.autoStart) return
    if (daemonLooksAlive()) return
    if (Date.now() - daemonState.lastSpawnAt < 5000) return
    spawnDaemon()
  }

  // ── desktop overlay (shown only while the DSH main window is minimized) ─
  function minimizedProbeScript() {
    const pn = String(config.desktopProcessName || 'DeepSeek Harness').replace(/["\\]/g, '')
    return [
      'repeat',
      '  try',
      `    tell application "System Events" to tell process "${pn}" to set m to value of attribute "AXMinimized" of window 1`,
      '    log "SKYDIVEMIN=" & (m as text)',
      '  on error',
      '    log "SKYDIVEMIN=ERR"',
      '  end try',
      '  delay 1',
      'end repeat',
    ].join('\n')
  }

  function onMinimizedSignal(value) {
    if (value === 'ERR') {
      if (Date.now() - overlayState.lastErrLogAt > 60000) {
        overlayState.lastErrLogAt = Date.now()
        log('minimize probe: System Events unavailable (accessibility/automation?)')
      }
      return
    }
    const minimized = value === 'true'
    if (overlayState.minimized === minimized) return
    overlayState.minimized = minimized
    log(`main window minimized → ${minimized}`)
    if (minimized) showOverlay()
    else hideOverlay()
  }

  function startMinimizeProbe() {
    if (!config.overlay || disposed) return
    try {
      writeFileSync(MIN_PROBE_FILE, minimizedProbeScript(), 'utf8')
      const child = spawn('/usr/bin/osascript', [MIN_PROBE_FILE], { stdio: ['ignore', 'ignore', 'pipe'] })
      overlayState.probe = child
      let buf = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        buf += chunk
        let idx
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx)
          buf = buf.slice(idx + 1)
          const m = /SKYDIVEMIN=(true|false|ERR)/.exec(line)
          if (m) onMinimizedSignal(m[1])
        }
      })
      child.on('error', (error) => log('minimize probe spawn error:', String(error)))
      child.on('exit', (code) => {
        if (overlayState.probe === child) overlayState.probe = null
        if (!disposed) {
          const t = setTimeout(() => {
            if (!disposed) startMinimizeProbe()
          }, 3000)
          t.unref?.()
        }
      })
      log('minimize probe started')
    } catch (error) {
      log('startMinimizeProbe failed:', String(error))
    }
  }

  function showOverlay() {
    if (!config.overlay || overlayState.child) return
    if (!existsSync(OVERLAY_BIN)) {
      log('overlay binary missing:', OVERLAY_BIN)
      return
    }
    let origin = ''
    try {
      origin = ctx.webServer.getOrigin()
    } catch {
      /* ignore */
    }
    if (!origin) return
    try {
      const child = spawn(OVERLAY_BIN, ['--origin', origin, '--token', token], { stdio: 'ignore' })
      overlayState.child = child
      child.on('error', (error) => log('overlay spawn error:', String(error)))
      child.on('exit', (code, signal) => {
        if (overlayState.child === child) overlayState.child = null
        log(`overlay exited code=${code} signal=${signal}`)
      })
      log(`overlay shown pid=${child.pid}`)
    } catch (error) {
      log('showOverlay failed:', String(error))
    }
  }

  function hideOverlay() {
    const c = overlayState.child
    if (!c) return
    overlayState.child = null
    try {
      c.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }

  async function restoreMainWindow() {
    const pn = String(config.desktopProcessName || 'DeepSeek Harness').replace(/["\\]/g, '')
    const script = [
      'tell application "System Events"',
      `  tell process "${pn}"`,
      '    try',
      '      set value of attribute "AXMinimized" of window 1 to false',
      '    end try',
      '    set frontmost to true',
      '  end tell',
      'end tell',
    ].join('\n')
    const out = await osaOnce(script, 5000)
    log(`restoreMainWindow → ${out === null ? 'failed' : 'ok'}`)
    return out !== null
  }

  // ── HTTP routes ─────────────────────────────────────────────────────────
  function json(res, code, body) {
    try {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(JSON.stringify(body, null, 2))
    } catch {
      /* ignore */
    }
  }

  function authorized(req, url) {
    const header = req.headers['x-voice-token']
    const supplied = (Array.isArray(header) ? header[0] : header) || url.searchParams.get('token') || ''
    return supplied === token
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
        if (body.length > 200_000) {
          reject(new Error('body too large'))
          req.destroy()
        }
      })
      req.on('end', () => resolve(body))
      req.on('error', reject)
    })
  }

  async function buildTargetPayload() {
    let st = null
    if (targetSessionId) st = await sessionState(targetSessionId)
    return {
      ok: true,
      enabled: !paused && !!targetSessionId,
      paused,
      sessionId: targetSessionId || null,
      running: !!(st && st.running),
      pendingInput: (st && st.pendingInput) || [],
      active: !!(st && st.active),
      voicePresetId: VOICE,
      reason: targetReason,
      ts: Date.now(),
    }
  }

  /** Light payload for the in-page button and the desktop overlay (1 s polling). */
  async function buildUiPayload() {
    const t = await buildTargetPayload()
    return {
      ok: true,
      ts: Date.now(),
      paused,
      enabled: t.enabled,
      targetSessionId: targetSessionId || null,
      running: !!t.running,
      phase: computePhase(!!t.running),
      toolDepth: activity.toolDepth,
      dialog: dialog.slice(-30),
      pendingText: pendingSpeech ? pendingSpeech.text : '',
      voiceSessions: [...voiceSessions.keys()],
      bargeIn,
      minimized: overlayState.minimized,
    }
  }

  async function buildStatePayload() {
    const target = await buildTargetPayload()
    let presets = []
    try {
      const ap = ctx.get('agentPresets')
      if (ap && typeof ap.list === 'function') {
        const list = await ap.list()
        presets = (list || []).map((p) => ({
          id: p.id ?? p.record?.id,
          name: p.name ?? null,
          description: p.description ?? null,
        }))
      }
    } catch (error) {
      log('presets list failed:', String(error))
    }
    const d = daemonSnapshot()
    return {
      ok: true,
      ts: Date.now(),
      voicePresetId: VOICE,
      targetSessionId,
      targetReason,
      target,
      voiceSessions: [...voiceSessions.keys()],
      daemon: d,
      daemonAlive: daemonLooksAlive(),
      daemonChildPid: daemonState.child?.pid ?? null,
      daemonLastError: daemonState.lastError,
      earlyAction: config.earlyAction,
      paused,
      bargeIn,
      phase: computePhase(!!target.running),
      toolDepth: activity.toolDepth,
      minimized: overlayState.minimized,
      overlayAlive: !!overlayState.child,
      presets,
      uiStateRequests,
      clientModule: (() => {
        try {
          const cm = ctx.get('clientModules')
          if (!cm || typeof cm.graph !== 'function') return 'no-clientModules-service'
          const g = cm.graph()
          const s = JSON.stringify(g || null)
          return { hasSkydive: s.includes('skydive-voice'), bytes: s.length }
        } catch (error) {
          return String(error)
        }
      })(),
      logFile: LOG_FILE,
    }
  }

  const routes = [
    {
      path: '/api/voice-mode/target',
      handler: async (req, res) => {
        json(res, 200, await buildTargetPayload())
      },
    },
    {
      path: '/api/voice-mode/state',
      handler: async (req, res) => {
        json(res, 200, await buildStatePayload())
      },
    },
    {
      path: '/api/voice-mode/event',
      handler: async (req, res) => {
        let ev
        try {
          ev = JSON.parse((await readBody(req)) || '{}')
        } catch {
          json(res, 400, { ok: false, reason: 'bad-json' })
          return
        }
        const out = await handleVoiceEvent(ev)
        json(res, 200, out)
      },
    },
    {
      path: '/api/voice-mode/select',
      handler: async (req, res) => {
        try {
          const b = JSON.parse((await readBody(req)) || '{}')
          const sid = b.sessionId ? String(b.sessionId) : null
          if (!sid) {
            // Legacy "select null" is now a sticky pause: previously it only
            // cleared target and the next user activity silently re-armed the mic.
            setPaused(true, 'select-null')
            json(res, 200, { ok: true, paused, targetSessionId })
            return
          }
          if (!voiceSessions.has(sid)) await refreshFromList()
          if (!voiceSessions.has(sid)) {
            json(res, 409, { ok: false, reason: 'session-not-voice-preset', sessionId: sid })
            return
          }
          setPaused(false, 'manual-select')
          setTarget(sid, 'manual-select')
          json(res, 200, { ok: true, paused, targetSessionId: sid })
        } catch (error) {
          json(res, 400, { ok: false, reason: String(error && error.message ? error.message : error) })
        }
      },
    },
    {
      path: '/api/voice-mode/new',
      handler: async (req, res) => {
        try {
          const b = JSON.parse((await readBody(req)) || '{}')
          const cwd = String(b.cwd || config.defaultCwd || process.cwd())
          const created = await ctx.sessionController.create({ cwd, agentPreset: VOICE })
          if (created && created.sessionId) {
            voiceSessions.set(created.sessionId, { updatedAt: Date.now(), running: false })
            setPaused(false, 'new-session')
            setTarget(created.sessionId, 'new-session')
          }
          json(res, 200, { ok: true, ...created, paused })
        } catch (error) {
          json(res, 500, { ok: false, reason: String(error && error.message ? error.message : error) })
        }
      },
    },
    {
      // Sticky pause/resume (token API; CLI + overlay use it).
      path: '/api/voice-mode/pause',
      handler: async (req, res) => {
        try {
          const b = JSON.parse((await readBody(req)) || '{}')
          if (b.paused === false) {
            if (b.sessionId) {
              const sid = String(b.sessionId)
              if (!voiceSessions.has(sid)) await refreshFromList()
              if (voiceSessions.has(sid)) setTarget(sid, 'explicit-resume')
            }
            setPaused(false, 'explicit-resume')
          } else {
            setPaused(true, 'explicit-pause')
          }
          json(res, 200, { ok: true, paused, targetSessionId })
        } catch (error) {
          json(res, 400, { ok: false, reason: String(error && error.message ? error.message : error) })
        }
      },
    },
    {
      // Used by the in-page 「语音收音」 button; auth comes from the live browser Peer.
      path: '/api/voice-mode/ui-state',
      ui: true,
      handler: async (req, res) => {
        uiStateRequests += 1
        json(res, 200, await buildUiPayload())
      },
    },
    {
      path: '/api/voice-mode/ui-action',
      ui: true,
      handler: async (req, res) => {
        try {
          const b = JSON.parse((await readBody(req)) || '{}')
          const action = String(b.action || '')
          const sid = b.sessionId ? String(b.sessionId) : null
          if (action === 'pause') {
            setPaused(true, 'ui-pause')
          } else if (action === 'resume') {
            if (sid) {
              if (!voiceSessions.has(sid)) await refreshFromList()
              if (voiceSessions.has(sid)) setTarget(sid, 'ui-resume')
            }
            setPaused(false, 'ui-resume')
          } else if (action === 'select') {
            if (sid) {
              if (!voiceSessions.has(sid)) await refreshFromList()
              if (!voiceSessions.has(sid)) {
                json(res, 409, { ok: false, reason: 'session-not-voice-preset', sessionId: sid })
                return
              }
              setTarget(sid, 'ui-select')
              setPaused(false, 'ui-select')
            }
          } else if (action === 'restore-window') {
            await restoreMainWindow()
          } else {
            json(res, 400, { ok: false, reason: 'unknown-action' })
            return
          }
          json(res, 200, await buildUiPayload())
        } catch (error) {
          json(res, 400, { ok: false, reason: String(error && error.message ? error.message : error) })
        }
      },
    },
    {
      // Same light payload, token-authenticated: used by the AppKit overlay.
      path: '/api/voice-mode/overlay-state',
      handler: async (req, res) => {
        json(res, 200, await buildUiPayload())
      },
    },
    {
      path: '/api/voice-mode/restore-window',
      handler: async (req, res) => {
        const ok = await restoreMainWindow()
        json(res, 200, { ok })
      },
    },
  ]

  for (const r of routes) {
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'exact',
        path: r.path,
        // UI routes are for the authenticated browser Peer (same-origin fetch).
        // Everything else is the local token-authenticated IPC used by the
        // Python daemon, the overlay, the CLI and tests.
        auth: r.ui ? 'required' : 'anonymous',
        handler: async (req, res) => {
          try {
            if (!r.ui) {
              const url = new URL(req.url || '/', 'http://127.0.0.1')
              if (!authorized(req, url)) {
                json(res, 403, { ok: false, reason: 'token-required' })
                return
              }
            }
            if (req.method === 'OPTIONS') {
              res.writeHead(204, { 'Cache-Control': 'no-store' })
              res.end()
              return
            }
            await r.handler(req, res)
          } catch (error) {
            log('route error:', String(error && error.stack ? error.stack : error))
            json(res, 500, { ok: false, reason: String(error && error.message ? error.message : error) })
          }
        },
      }),
    )
  }

  // ── event subscriptions ────────────────────────────────────────────────
  ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
    if (agentPreset === VOICE) maybeTuneVoiceEffort(sessionId)
    if (disposed) return
    if (agentPreset === VOICE) {
      voiceSessions.set(sessionId, {
        updatedAt: voiceSessions.get(sessionId)?.updatedAt || Date.now(),
        running: voiceSessions.get(sessionId)?.running || false,
      })
      setTarget(sessionId, 'preset-selected')
    } else if (targetSessionId === sessionId) {
      setTarget(null, 'switched-to-non-voice-preset')
    }
  })

  ctx.on('api-session/activity', (sessionId) => {
    if (disposed) return
    // Only sessions running the voice preset may receive voice input. Activity
    // in another (non-voice) session never moves the mic to that session; the
    // last voice session keeps owning the microphone until another voice
    // session takes over (or the target is cleared through /select).
    if (voiceSessions.has(sessionId)) setTarget(sessionId, 'user-activity')
  })

  ctx.on('api-session/added', (summary) => {
    if (presetOfSummary(summary) === VOICE) maybeTuneVoiceEffort(summary.sessionId)
    if (disposed || !summary) return
    const preset = presetOfSummary(summary)
    if (preset === VOICE) {
      voiceSessions.set(summary.sessionId, {
        updatedAt: summary.updatedAt || 0,
        running: !!summary.running,
      })
      // A newly created/resumed voice session becomes the active one.
      setTarget(summary.sessionId, 'voice-session-added')
    } else if (preset !== undefined && targetSessionId === summary.sessionId) {
      voiceSessions.delete(summary.sessionId)
      setTarget(null, 'active-session-left-voice-preset')
    }
  })

  ctx.on('api-session/removed', (sessionId) => {
    voiceSessions.delete(sessionId)
    if (targetSessionId === sessionId) setTarget(null, 'target-removed')
  })

  ctx.on('api-session/status', (sessionId, running) => {
    const v = voiceSessions.get(sessionId)
    if (v) v.running = !!running
    if (!running && sessionId === targetSessionId) activity.toolDepth = 0
  })

  // thinking vs working: a running turn is 'working' while at least one tool
  // call is in flight, otherwise the model is still generating ('thinking').
  ctx.on('session/event', (session, event) => {
    const sid = session && session.id
    if (!sid || sid !== targetSessionId) return
    const type = event && event.type
    if (type === 'tool/call') activity.toolDepth += 1
    else if (type === 'tool/result') activity.toolDepth = Math.max(0, activity.toolDepth - 1)
    else if (type === 'turn/end') activity.toolDepth = 0
    if (type === 'user/message') {
      const src = event.data && event.data.source
      if (src && src.kind === 'user') {
        const tx = extractTextBlocks(event.data.content).replace(/^【语音[^】]*】\s*/, '')
        pushDialog('user', tx)
      }
    } else if (type === 'assistant/message') {
      pushDialog('assistant', extractTextBlocks(event.data && event.data.message && event.data.message.content))
    }
  })

  // ── boot ───────────────────────────────────────────────────────────────
  ctx.effect(() => {
    void refreshFromList()
    const t = setInterval(ensureDaemon, Math.max(500, Number(config.daemonEnsureMs) || 2000))
    ensureDaemon()
    startMinimizeProbe()
    return () => {
      disposed = true
      clearInterval(t)
      hideOverlay()
      try {
        overlayState.probe?.kill('SIGTERM')
      } catch {
        /* ignore */
      }
      // Leave the daemon alone across HMR: it polls the same routes and exits
      // by itself (~10 s) when the host stops answering. On a real host quit
      // the same watchdog ends it.
      log('plugin disposed')
    }
  })

  log(
    `dsh-skydive-voice activated (voice preset = ${VOICE}, autoStart=${config.autoStart}, bargeIn=${bargeIn}, paused=${paused}, overlay=${config.overlay})`,
  )
}
