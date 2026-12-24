import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ALLOWED_TRANSITIONS,
  ConversationSession,
  SessionState,
  createSessionActor,
  summarizeSessionActors,
} from './session-fsm.mjs'

test('legal lifecycle transitions advance state, bump epoch on demand, and record ring-buffer history', () => {
  const actor = createSessionActor({ windowId: 'tab:101', tabId: 101, provider: 'gemini', now: 1000 })
  assert.equal(actor.state, SessionState.BOOTING)
  assert.equal(actor.epoch, 1)

  actor.transition(SessionState.READY, 'tab_loaded', { now: 1100 })
  actor.transition(SessionState.CONFIGURING, 'init_mode', { now: 1200 })
  actor.transition(SessionState.READY, 'init_done', { now: 1300 })
  actor.transition(SessionState.SENDING, 'dispatch_send', { bumpEpoch: true, now: 1400 })
  actor.transition(SessionState.GENERATING, 'send_confirmed', { now: 1500 })
  actor.transition(SessionState.SETTLING, 'stop_button_gone', { now: 1600 })
  actor.transition(SessionState.COMPLETED, 'reply_done', { now: 1700 })

  assert.equal(actor.state, SessionState.COMPLETED)
  assert.equal(actor.epoch, 2)
  assert.equal(actor.history.length, 8)
  assert.equal(actor.history.at(-1).to, SessionState.COMPLETED)

  // Verify 12-item ring buffer cap
  for (let i = 0; i < 10; i++) {
    actor.transition(SessionState.READY, `reset_${i}`, { now: 2000 + i * 2 })
    actor.transition(SessionState.COMPLETED, `done_${i}`, { now: 2001 + i * 2 })
  }
  assert.equal(actor.history.length, 12)
})

test('illegal transitions are rejected with INVALID_SESSION_TRANSITION (409)', () => {
  const actor = createSessionActor({ windowId: 'tab:102', initialState: SessionState.BOOTING })
  assert.throws(
    () => actor.transition(SessionState.GENERATING, 'skip_ready'),
    (err) => err.code === 'INVALID_SESSION_TRANSITION' && err.statusCode === 409,
  )

  actor.transition(SessionState.CLOSED, 'closed')
  assert.deepEqual(ALLOWED_TRANSITIONS[SessionState.CLOSED], [])
  assert.throws(
    () => actor.transition(SessionState.READY, 'reopen_closed'),
    (err) => err.code === 'INVALID_SESSION_TRANSITION' && err.statusCode === 409,
  )
})

test('serial command mailbox executes concurrent commands strictly FIFO without overlap', async () => {
  const actor = createSessionActor({ windowId: 'tab:201', initialState: SessionState.READY })
  const log = []
  let active = 0
  let maxConcurrent = 0

  const p1 = actor.enqueue('cmd1', async () => {
    active += 1
    maxConcurrent = Math.max(maxConcurrent, active)
    log.push('start:1')
    await new Promise((r) => setTimeout(r, 25))
    log.push('end:1')
    active -= 1
    return 'r1'
  })
  const p2 = actor.enqueue('cmd2', async () => {
    active += 1
    maxConcurrent = Math.max(maxConcurrent, active)
    log.push('start:2')
    await new Promise((r) => setTimeout(r, 10))
    log.push('end:2')
    active -= 1
    return 'r2'
  })
  const p3 = actor.enqueue('cmd3', async () => {
    active += 1
    maxConcurrent = Math.max(maxConcurrent, active)
    log.push('start:3')
    log.push('end:3')
    active -= 1
    return 'r3'
  })

  const results = await Promise.all([p1, p2, p3])
  assert.deepEqual(results, ['r1', 'r2', 'r3'])
  assert.equal(maxConcurrent, 1)
  assert.deepEqual(log, ['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3'])
  assert.equal(actor.queueDepth, 0)
  assert.equal(actor.activeCommand, null)
})

test('epoch fencing cancels queued stale commands when epoch bumps before execution', async () => {
  const actor = createSessionActor({ windowId: 'tab:301', initialState: SessionState.READY })
  const epochAtEnqueue = actor.epoch
  let releaseFirst
  const firstGate = new Promise((r) => { releaseFirst = r })
  const p1 = actor.enqueue('slow_init', () => firstGate)
  const p2 = actor.enqueue('queued_send', async () => 'should_not_run', {
    checkEpoch: true,
    expectedEpoch: epochAtEnqueue,
  })

  // Simulate stop/new-chat bumping epoch while cmd1 is in flight
  actor.bumpEpoch('stop_preempt')
  releaseFirst('done_1')

  assert.equal(await p1, 'done_1')
  await assert.rejects(
    () => p2,
    (err) => err.code === 'STALE_COMMAND_EPOCH' && err.statusCode === 409,
  )
})

test('CLOSED and BROKEN guards reject queued and new mutations unless explicitly allowed', async () => {
  const actor = createSessionActor({ windowId: 'tab:401', initialState: SessionState.READY })
  actor.transition(SessionState.BROKEN, 'tab_crashed')

  await assert.rejects(
    () => actor.enqueue('send', async () => 'nope'),
    (err) => err.code === 'SESSION_BROKEN' && err.statusCode === 409,
  )

  // Recovery / close allowed with explicit flag
  const recovered = await actor.enqueue('new-chat', async () => {
    actor.transition(SessionState.RECOVERING, 'recover')
    actor.transition(SessionState.READY, 'ready')
    return 'ok'
  }, { allowBroken: true })
  assert.equal(recovered, 'ok')

  actor.transition(SessionState.CLOSED, 'closed')
  await assert.rejects(
    () => actor.enqueue('send', async () => 'nope'),
    (err) => err.code === 'SESSION_CLOSED' && err.statusCode === 409,
  )
})

test('reconcileSnapshot handles generating, falseGeneratingNoStop settling, done, recovery, and broken', () => {
  const actor = createSessionActor({ windowId: 'tab:501', initialState: SessionState.SENDING })

  // Normal generating
  let snap = actor.reconcileSnapshot({ alive: true, generating: true, done: false, pending: true }, { generating: true, stopControlVisible: true }, 100)
  assert.equal(snap.fsmState, SessionState.GENERATING)

  // False generating without stop control -> SETTLING
  snap = actor.reconcileSnapshot({ alive: true, generating: true, done: false, pending: true }, { generating: true, stopControlVisible: false }, 200)
  assert.equal(snap.fsmState, SessionState.SETTLING)

  // Completed
  snap = actor.reconcileSnapshot({ alive: true, generating: false, done: true, pending: false }, { generating: false }, 300)
  assert.equal(snap.fsmState, SessionState.COMPLETED)

  // Rate limited / needs attention -> RECOVERING
  snap = actor.reconcileSnapshot({ alive: true, generating: false, done: false, rateLimited: true, code: 'RATE_LIMITED' }, {}, 400)
  assert.equal(snap.fsmState, SessionState.RECOVERING)

  // Window closed -> BROKEN
  snap = actor.reconcileSnapshot({ alive: false, code: 'BROWSER_WINDOW_CLOSED', error: 'No tab with id' }, {}, 500)
  assert.equal(snap.fsmState, SessionState.BROKEN)

  // Summary helper
  const summary = summarizeSessionActors([{ fsm: actor }, new ConversationSession({ windowId: 'tab:502', initialState: SessionState.READY })])
  assert.equal(summary.total, 2)
  assert.equal(summary.byState.BROKEN, 1)
  assert.equal(summary.byState.READY, 1)
})
