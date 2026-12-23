// Unit / contract tests for dsh-skydive-voice host logic — no DSH needed.
// Run: node test/unit.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolate state (token/log) from the real ~/.dsh/skydive-voice logs.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'dsh-skydive-voice-unit-'))
process.env.DSH_HOME = TEST_HOME
const { apply, isEarlySafeCommand } = await import('../index.js')

let token = ''

function makeHarness(extra = {}) {
  try {
    const f = join(TEST_HOME, 'skydive-voice', 'ui-state.json')
    if (existsSync(f)) unlinkSync(f)
  } catch {}
  const listeners = new Map()
  const routes = new Map()
  const calls = { prompt: [], cancel: [], state: [] }
  const states = new Map()
  let sessions = []
  const ctx = {
    logger: { info() {} },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, [])
      listeners.get(ev).push(fn)
      return () => {}
    },
    effect(fn) {
      const d = fn()
      return d
    },
    webServer: {
      getOrigin: () => 'http://127.0.0.1:9',
      register(route) {
        routes.set(route.path, route)
        return () => {}
      },
    },
    sessionController: {
      async list() {
        return sessions
      },
      async state(req) {
        calls.state.push(req.sessionId)
        return states.get(req.sessionId) || { running: false, pendingInput: [], active: true }
      },
      async prompt(req) {
        calls.prompt.push(req)
        return { accepted: true }
      },
      cancel(req) {
        calls.cancel.push(req)
        return { accepted: true }
      },
      async create(req) {
        return { sessionId: 'session-created-test', agentPreset: req.agentPreset }
      },
    },
    get() {
      return undefined
    },
  }
  apply(ctx, { autoStart: false, overlay: false, ...extra })
  return {
    ctx,
    listeners,
    routes,
    calls,
    states,
    setSessions(s) {
      sessions = s
    },
    async emit(ev, ...args) {
      for (const f of listeners.get(ev) || []) await f(...args)
    },
    async post(path, body) {
      const route = routes.get(path)
      assert.ok(route, `route ${path} registered`)
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: path,
        headers: { 'x-voice-token': token },
      })
      const res = {
        code: 0,
        chunks: [],
        writeHead(c) {
          this.code = c
        },
        end(s) {
          this.chunks.push(s)
          this.done?.(JSON.parse(s))
        },
      }
      const p = new Promise((resolve) => (res.done = resolve))
      route.handler(req, res)
      req.emit('data', JSON.stringify(body))
      req.emit('end')
      return p
    },
    async get(path) {
      const route = routes.get(path)
      const req = Object.assign(new EventEmitter(), {
        method: 'GET',
        url: path,
        headers: { 'x-voice-token': token },
      })
      const res = {
        code: 0,
        chunks: [],
        writeHead(c) {
          this.code = c
        },
        end(s) {
          this.chunks.push(s)
          this.done?.(JSON.parse(s))
        },
      }
      const p = new Promise((resolve) => (res.done = resolve))
      route.handler(req, res)
      return p
    },
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 1. early-command whitelist is conservative
assert.equal(isEarlySafeCommand('暂停音乐'), true)
assert.equal(isEarlySafeCommand('暂停音乐。'), true)
assert.equal(isEarlySafeCommand('打开备忘录'), true)
assert.equal(isEarlySafeCommand('关电视'), true)
assert.equal(isEarlySafeCommand('暂停'), false, 'a bare verb must not trigger')
assert.equal(isEarlySafeCommand('帮我写一个脚本'), false)
assert.equal(isEarlySafeCommand('打开微信发一条消息给老王说我晚点回来'), false)

const h = makeHarness()
token = readFileSync(join(TEST_HOME, 'skydive-voice', 'token'), 'utf8').trim()
await sleep(30)

// 2. no voice session → target endpoint disabled
let t = await h.get('/api/voice-mode/target')
assert.equal(t.enabled, false)

// 3. a voice session appears (list refresh / startup) → it becomes the target
h.setSessions([
  { sessionId: 's-voice', updatedAt: 100, running: false, projections: { values: { agentPreset: 'voice' } } },
  { sessionId: 's-std', updatedAt: 200, running: false, projections: { values: { agentPreset: 'standard' } } },
])
await h.emit('api-session/added', {
  sessionId: 's-voice',
  updatedAt: 100,
  running: false,
  projections: { values: { agentPreset: 'voice' } },
})
t = await h.get('/api/voice-mode/target')
assert.equal(t.enabled, true)
assert.equal(t.sessionId, 's-voice')

// 4. DEFAULT bargeIn=steer: speech_start while the target is running must NOT cancel
//    (ISSUE-001: cancelling killed in-flight tool calls); the final transcript is delivered
//    as steer while the turn is still running, and consumed at the next step boundary.
h.states.set('s-voice', { running: true, pendingInput: [], active: true })
let r = await h.post('/api/voice-mode/event', { type: 'speech_start', utteranceId: 'u1' })
assert.equal(r.cancelled, false)
assert.equal(h.calls.cancel.length, 0, 'default steer never calls sessionController.cancel')
assert.equal(h.calls.prompt.length, 0)
r = await h.post('/api/voice-mode/event', { type: 'speech_end', utteranceId: 'u1', text: '今天天气怎么样' })
assert.equal(r.ok, true)
assert.equal(r.mode, 'steer')
assert.equal(h.calls.prompt.length, 1)
assert.equal(h.calls.prompt[0].mode, 'steer')
assert.equal(h.calls.prompt[0].content[0].text, '【语音】今天天气怎么样')
assert.equal(h.calls.prompt[0].sessionId, 's-voice')
assert.equal(h.calls.cancel.length, 0)
h.states.set('s-voice', { running: false, pendingInput: [], active: true })

// 5. partial early action: safe short command fires once; identical final is deduped
await h.post('/api/voice-mode/event', { type: 'speech_start', utteranceId: 'u2' })
await h.post('/api/voice-mode/event', { type: 'partial', utteranceId: 'u2', text: '暂停' })
assert.equal(h.calls.prompt.length, 1, 'ambiguous partial does nothing')
r = await h.post('/api/voice-mode/event', { type: 'partial', utteranceId: 'u2', text: '暂停音乐' })
assert.equal(r.early, true)
assert.equal(h.calls.prompt.length, 2)
assert.equal(h.calls.prompt[1].content[0].text, '【语音·抢先】暂停音乐')
await h.post('/api/voice-mode/event', { type: 'partial', utteranceId: 'u2', text: '暂停音乐' })
assert.equal(h.calls.prompt.length, 2, 'early fires only once')
r = await h.post('/api/voice-mode/event', { type: 'speech_end', utteranceId: 'u2', text: '暂停音乐。' })
assert.equal(r.skipped, 'duplicate-of-early')
assert.equal(h.calls.prompt.length, 2)

// 6. final after an early action with extra content → 后续 wrapper
await h.post('/api/voice-mode/event', { type: 'speech_start', utteranceId: 'u3' })
await h.post('/api/voice-mode/event', { type: 'partial', utteranceId: 'u3', text: '打开备忘录' })
r = await h.post('/api/voice-mode/event', { type: 'speech_end', utteranceId: 'u3', text: '打开备忘录然后告诉我今天有什么安排' })
assert.equal(r.afterEarly, true)
assert.ok(h.calls.prompt.at(-1).content[0].text.startsWith('【语音·后续】'))
assert.ok(h.calls.prompt.at(-1).content[0].text.includes('不要重复执行'))

// 7. activity in a standard session must never move the target to it;
//    activity in a voice session activates that voice session.
await h.emit('api-session/activity', 's-std', Date.now())
t = await h.get('/api/voice-mode/target')
assert.equal(t.sessionId, 's-voice', 'a standard session must not receive voice')
await h.emit('api-session/activity', 's-voice', Date.now())
t = await h.get('/api/voice-mode/target')
assert.equal(t.enabled, true)
assert.equal(t.sessionId, 's-voice')

// 8. switching preset away removes the target
await h.emit('agent-preset/selected', 's-voice', 'standard')
t = await h.get('/api/voice-mode/target')
assert.equal(t.enabled, false)
await h.emit('agent-preset/selected', 's-voice', 'voice')
t = await h.get('/api/voice-mode/target')
assert.equal(t.enabled, true)

// 9. unknown utterance / too short finals are ignored
const before = h.calls.prompt.length
await h.post('/api/voice-mode/event', { type: 'partial', utteranceId: 'nope', text: '暂停音乐' })
await h.post('/api/voice-mode/event', { type: 'speech_end', utteranceId: 'nope', text: '嗯' })
assert.equal(h.calls.prompt.length, before)

// 10. speech_start while idle does not cancel; if the session becomes busy before the
//     sentence ends, the final prompt is delivered with mode 'steer' instead of 'queue'.
h.states.set('s-voice', { running: false, pendingInput: [], active: true })
r = await h.post('/api/voice-mode/event', { type: 'speech_start', utteranceId: 'u4' })
assert.equal(r.cancelled, false)
h.states.set('s-voice', { running: true, pendingInput: [], active: true })
r = await h.post('/api/voice-mode/event', { type: 'speech_end', utteranceId: 'u4', text: '顺便看一下日志' })
assert.equal(r.mode, 'steer')
assert.equal(h.calls.prompt.at(-1).mode, 'steer')

// 11. sticky pause: while paused, enabled is false and user activity cannot re-arm the mic.
//     resume/select are the only ways out.
let ui = await h.get('/api/voice-mode/ui-state')
assert.equal(ui.paused, false)
assert.ok(ui.voiceSessions.includes('s-voice'))
let p = await h.post('/api/voice-mode/pause', { paused: true })
assert.equal(p.paused, true)
t = await h.get('/api/voice-mode/target')
assert.equal(t.enabled, false)
assert.equal(t.paused, true)
await h.emit('api-session/activity', 's-voice', Date.now())
t = await h.get('/api/voice-mode/target')
assert.equal(t.enabled, false, 'user activity must not resume after an explicit pause')
assert.equal(t.paused, true)
p = await h.post('/api/voice-mode/pause', { paused: false, sessionId: 's-voice' })
assert.equal(p.paused, false)
t = await h.get('/api/voice-mode/target')
assert.equal(t.enabled, true)
// legacy select null behaves as pause now
await h.post('/api/voice-mode/select', { sessionId: null })
t = await h.get('/api/voice-mode/target')
assert.equal(t.paused, true)
assert.equal(t.enabled, false)
await h.post('/api/voice-mode/select', { sessionId: 's-voice' })
t = await h.get('/api/voice-mode/target')
assert.equal(t.paused, false)
assert.equal(t.enabled, true)

// 12. legacy bargeIn=cancel still works (opt-in), and its prompt is tagged 语音·打断
const hc = makeHarness({ bargeIn: 'cancel' })
await hc.emit('api-session/added', {
  sessionId: 's-voice',
  updatedAt: 100,
  running: false,
  projections: { values: { agentPreset: 'voice' } },
})
hc.states.set('s-voice', { running: true, pendingInput: [], active: true })
r = await hc.post('/api/voice-mode/event', { type: 'speech_start', utteranceId: 'c1' })
assert.equal(r.cancelled, true)
assert.equal(hc.calls.cancel.length, 1)
hc.states.set('s-voice', { running: false, pendingInput: [], active: true })
r = await hc.post('/api/voice-mode/event', { type: 'speech_end', utteranceId: 'c1', text: '停下来' })
assert.equal(r.mode, 'queue')
assert.ok(hc.calls.prompt.at(-1).content[0].text.startsWith('【语音·打断】'))

// 13. bargeIn=queue never cancels and always queues
const hq = makeHarness({ bargeIn: 'queue' })
await hq.emit('api-session/added', {
  sessionId: 's-voice',
  updatedAt: 100,
  running: false,
  projections: { values: { agentPreset: 'voice' } },
})
hq.states.set('s-voice', { running: true, pendingInput: [], active: true })
await hq.post('/api/voice-mode/event', { type: 'speech_start', utteranceId: 'q1' })
r = await hq.post('/api/voice-mode/event', { type: 'speech_end', utteranceId: 'q1', text: '排队看看' })
assert.equal(r.mode, 'queue')
assert.equal(hq.calls.cancel.length, 0)

// 14. phase for the animated overlay: listening → thinking → working → thinking → listening → paused
const hp = makeHarness()
await hp.emit('api-session/added', {
  sessionId: 's-voice',
  updatedAt: 100,
  running: false,
  projections: { values: { agentPreset: 'voice' } },
})
let up = await hp.get('/api/voice-mode/ui-state')
assert.equal(up.phase, 'listening')
hp.states.set('s-voice', { running: true, pendingInput: [], active: true })
up = await hp.get('/api/voice-mode/ui-state')
assert.equal(up.phase, 'thinking')
await hp.emit('session/event', { id: 's-voice' }, { type: 'tool/call', data: { callId: 'c1' } })
up = await hp.get('/api/voice-mode/ui-state')
assert.equal(up.phase, 'working')
assert.equal(up.toolDepth, 1)
await hp.emit('session/event', { id: 's-voice' }, { type: 'tool/result', data: { message: { toolCallId: 'c1' } } })
up = await hp.get('/api/voice-mode/ui-state')
assert.equal(up.phase, 'thinking')
assert.equal(up.toolDepth, 0)
hp.states.set('s-voice', { running: false, pendingInput: [], active: true })
await hp.emit('api-session/status', 's-voice', false)
up = await hp.get('/api/voice-mode/ui-state')
assert.equal(up.phase, 'listening')
await hp.post('/api/voice-mode/pause', { paused: true })
up = await hp.get('/api/voice-mode/ui-state')
assert.equal(up.phase, 'paused')

console.log('unit.mjs: all assertions passed')
process.exit(0)
