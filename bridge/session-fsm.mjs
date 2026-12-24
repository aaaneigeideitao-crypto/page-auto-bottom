// Session Actor + Explicit Finite State Machine (FSM) + Serial Command Mailbox + Epoch Fencing
// Zero-dependency ESM module for pab-http-bridge.mjs

export const SessionState = Object.freeze({
  BOOTING: 'BOOTING',
  READY: 'READY',
  CONFIGURING: 'CONFIGURING',
  SENDING: 'SENDING',
  GENERATING: 'GENERATING',
  SETTLING: 'SETTLING',
  COMPLETED: 'COMPLETED',
  RECOVERING: 'RECOVERING',
  BROKEN: 'BROKEN',
  CLOSED: 'CLOSED',
})

export const ALLOWED_TRANSITIONS = Object.freeze({
  [SessionState.BOOTING]: Object.freeze([
    SessionState.READY,
    SessionState.RECOVERING,
    SessionState.BROKEN,
    SessionState.CLOSED,
  ]),
  [SessionState.READY]: Object.freeze([
    SessionState.CONFIGURING,
    SessionState.SENDING,
    SessionState.GENERATING,
    SessionState.SETTLING,
    SessionState.COMPLETED,
    SessionState.RECOVERING,
    SessionState.BROKEN,
    SessionState.CLOSED,
  ]),
  [SessionState.CONFIGURING]: Object.freeze([
    SessionState.READY,
    SessionState.RECOVERING,
    SessionState.BROKEN,
    SessionState.CLOSED,
  ]),
  [SessionState.SENDING]: Object.freeze([
    SessionState.GENERATING,
    SessionState.SETTLING,
    SessionState.COMPLETED,
    SessionState.READY,
    SessionState.RECOVERING,
    SessionState.BROKEN,
    SessionState.CLOSED,
  ]),
  [SessionState.GENERATING]: Object.freeze([
    SessionState.SETTLING,
    SessionState.COMPLETED,
    SessionState.READY,
    SessionState.RECOVERING,
    SessionState.BROKEN,
    SessionState.CLOSED,
  ]),
  [SessionState.SETTLING]: Object.freeze([
    SessionState.GENERATING,
    SessionState.COMPLETED,
    SessionState.READY,
    SessionState.RECOVERING,
    SessionState.BROKEN,
    SessionState.CLOSED,
  ]),
  [SessionState.COMPLETED]: Object.freeze([
    SessionState.READY,
    SessionState.CONFIGURING,
    SessionState.SENDING,
    SessionState.RECOVERING,
    SessionState.BROKEN,
    SessionState.CLOSED,
  ]),
  [SessionState.RECOVERING]: Object.freeze([
    SessionState.READY,
    SessionState.CONFIGURING,
    SessionState.BROKEN,
    SessionState.CLOSED,
  ]),
  [SessionState.BROKEN]: Object.freeze([
    SessionState.RECOVERING,
    SessionState.CLOSED,
  ]),
  [SessionState.CLOSED]: Object.freeze([]),
})

const MAX_HISTORY = 12

function fsmError(code, message, statusCode = 409, extra = {}) {
  const err = new Error(message)
  err.code = code
  err.statusCode = statusCode
  Object.assign(err, extra)
  return err
}

export class ConversationSession {
  constructor({
    windowId,
    tabId = null,
    provider = 'unknown',
    initialState = SessionState.BOOTING,
    now = Date.now(),
  } = {}) {
    if (!Object.values(SessionState).includes(initialState)) {
      throw fsmError('INVALID_SESSION_STATE', `Unknown initial session state: ${initialState}`, 400)
    }
    this.windowId = String(windowId || '')
    this.tabId = tabId
    this.provider = provider
    this.state = initialState
    this.epoch = 1
    this.createdAt = now
    this.updatedAt = now
    this.lastReason = 'created'
    this.lastError = null
    this.settlingSince = null
    this.queueDepth = 0
    this.activeCommand = null
    this.history = [
      { from: null, to: initialState, reason: 'created', epoch: 1, at: now },
    ]
    this._tail = Promise.resolve()
  }

  canTransition(nextState) {
    if (nextState === this.state) return true
    const allowed = ALLOWED_TRANSITIONS[this.state]
    return Array.isArray(allowed) && allowed.includes(nextState)
  }

  bumpEpoch(reason = 'epoch_bump', now = Date.now()) {
    this.epoch += 1
    this.updatedAt = now
    if (reason) this.lastReason = reason
    return this.epoch
  }

  transition(nextState, reason = '', opts = {}) {
    const now = opts.now ?? Date.now()
    if (!Object.values(SessionState).includes(nextState)) {
      throw fsmError('INVALID_SESSION_STATE', `Unknown session state: ${nextState}`, 400)
    }
    if (nextState === this.state && !opts.forceSelf) {
      if (opts.bumpEpoch) this.epoch += 1
      this.updatedAt = now
      if (reason) this.lastReason = reason
      if (opts.error !== undefined) this.lastError = opts.error ? String(opts.error) : null
      return { changed: false, state: this.state, epoch: this.epoch }
    }
    if (!opts.allowForce && !this.canTransition(nextState)) {
      throw fsmError(
        'INVALID_SESSION_TRANSITION',
        `Illegal session state transition for ${this.windowId || 'session'}: ${this.state} -> ${nextState}${reason ? ` (${reason})` : ''}`,
        409,
        { from: this.state, to: nextState, windowId: this.windowId },
      )
    }
    const prev = this.state
    if (opts.bumpEpoch) this.epoch += 1
    this.state = nextState
    this.updatedAt = now
    this.lastReason = reason || `${prev}->${nextState}`
    if (nextState === SessionState.SETTLING) {
      this.settlingSince = now
    } else {
      this.settlingSince = null
    }
    if (opts.error !== undefined) {
      this.lastError = opts.error ? String(opts.error) : null
    } else if (nextState === SessionState.READY || nextState === SessionState.COMPLETED) {
      this.lastError = null
    }
    const entry = {
      from: prev,
      to: nextState,
      reason: this.lastReason,
      epoch: this.epoch,
      at: now,
    }
    if (opts.meta && typeof opts.meta === 'object') entry.meta = opts.meta
    this.history.push(entry)
    if (this.history.length > MAX_HISTORY) {
      this.history.splice(0, this.history.length - MAX_HISTORY)
    }
    return { changed: true, from: prev, state: this.state, epoch: this.epoch }
  }

  enqueue(label, fn, opts = {}) {
    const allowClosed = Boolean(opts.allowClosed)
    const allowBroken = Boolean(opts.allowBroken)
    const checkEpoch = Boolean(opts.checkEpoch)
    const expectedEpoch = opts.expectedEpoch ?? this.epoch

    if (this.state === SessionState.CLOSED && !allowClosed) {
      return Promise.reject(fsmError('SESSION_CLOSED', `Session ${this.windowId} is closed (rejected ${label})`, 409))
    }
    if (this.state === SessionState.BROKEN && !allowBroken) {
      return Promise.reject(fsmError('SESSION_BROKEN', `Session ${this.windowId} is broken (rejected ${label})`, 409))
    }
    if (checkEpoch && expectedEpoch !== this.epoch) {
      return Promise.reject(fsmError('STALE_COMMAND_EPOCH', `Command ${label} rejected: expected epoch ${expectedEpoch}, current epoch ${this.epoch}`, 409))
    }

    this.queueDepth += 1
    const run = async () => {
      if (this.state === SessionState.CLOSED && !allowClosed) {
        throw fsmError('SESSION_CLOSED', `Session ${this.windowId} closed before ${label} started`, 409)
      }
      if (this.state === SessionState.BROKEN && !allowBroken) {
        throw fsmError('SESSION_BROKEN', `Session ${this.windowId} broke before ${label} started`, 409)
      }
      if (checkEpoch && expectedEpoch !== this.epoch) {
        throw fsmError('STALE_COMMAND_EPOCH', `Command ${label} cancelled before start: expected epoch ${expectedEpoch}, current epoch ${this.epoch}`, 409)
      }
      this.activeCommand = label
      try {
        return await fn({ epoch: this.epoch, state: this.state, session: this })
      } finally {
        this.activeCommand = null
      }
    }

    const resultPromise = this._tail.then(run, run)
    this._tail = resultPromise.then(
      () => { this.queueDepth = Math.max(0, this.queueDepth - 1) },
      () => { this.queueDepth = Math.max(0, this.queueDepth - 1) },
    )
    return resultPromise
  }

  reconcileSnapshot(replyOut, snapshot = {}, now = Date.now()) {
    if (this.state === SessionState.CLOSED) return this.getSnapshot()
    if (!replyOut || typeof replyOut !== 'object') return this.getSnapshot()

    if (replyOut.alive === false || replyOut.code === 'BROWSER_WINDOW_CLOSED') {
      if (this.state !== SessionState.BROKEN && this.canTransition(SessionState.BROKEN)) {
        this.transition(SessionState.BROKEN, replyOut.code || 'window_closed', {
          now,
          error: replyOut.error || replyOut.code || 'window_closed',
        })
      }
      return this.getSnapshot()
    }

    const needsRecovery = Boolean(
      replyOut.needsAttention ||
      replyOut.rateLimited ||
      replyOut.faultKind === 'env' ||
      replyOut.faultKind === 'dialog_anomaly',
    )
    if (needsRecovery) {
      if (this.state !== SessionState.RECOVERING && this.canTransition(SessionState.RECOVERING)) {
        this.transition(
          SessionState.RECOVERING,
          replyOut.code || (replyOut.rateLimited ? 'rate_limited' : 'needs_attention'),
          { now, error: replyOut.error || replyOut.code || 'needs_attention' },
        )
      }
      return this.getSnapshot()
    }

    if (replyOut.done === true) {
      if (this.state === SessionState.RECOVERING) {
        this.transition(SessionState.READY, 'recovered_from_snapshot', { now })
      }
      if (this.state !== SessionState.COMPLETED && this.canTransition(SessionState.COMPLETED)) {
        this.transition(SessionState.COMPLETED, 'reply_done', { now })
      }
      return this.getSnapshot()
    }

    if (replyOut.generating === true) {
      const falseGeneratingNoStop = Boolean(
        snapshot && snapshot.generating === true && snapshot.stopControlVisible === false,
      )
      const target = falseGeneratingNoStop ? SessionState.SETTLING : SessionState.GENERATING
      if (this.state === SessionState.RECOVERING || this.state === SessionState.COMPLETED) {
        this.transition(SessionState.READY, 'reconcile_active_turn', { now })
      }
      if (this.state !== target && this.canTransition(target)) {
        this.transition(target, falseGeneratingNoStop ? 'generating_without_stop_control' : 'snapshot_generating', { now })
      }
      return this.getSnapshot()
    }

    if (replyOut.pending === true) {
      if (this.state === SessionState.GENERATING && this.canTransition(SessionState.SETTLING)) {
        this.transition(SessionState.SETTLING, 'generation_paused_pending_settle', { now })
      }
      return this.getSnapshot()
    }

    if (this.state === SessionState.BOOTING || this.state === SessionState.RECOVERING) {
      if (this.canTransition(SessionState.READY)) {
        this.transition(SessionState.READY, 'snapshot_ready', { now })
      }
    }
    return this.getSnapshot()
  }

  getSnapshot() {
    return {
      fsmState: this.state,
      fsmEpoch: this.epoch,
      fsmQueueDepth: this.queueDepth,
      fsmActiveCommand: this.activeCommand,
      fsmUpdatedAt: this.updatedAt,
      fsmLastReason: this.lastReason,
      fsmLastError: this.lastError,
      fsmTransitions: this.history.slice(),
    }
  }
}

export function createSessionActor(opts = {}) {
  return new ConversationSession(opts)
}

export function summarizeSessionActors(sessionsIterable) {
  const byState = {}
  let total = 0
  let queuedCommands = 0
  let activeCommands = 0
  for (const item of sessionsIterable || []) {
    const actor = item instanceof ConversationSession ? item : item?.fsm
    if (!actor) continue
    total += 1
    byState[actor.state] = (byState[actor.state] || 0) + 1
    queuedCommands += actor.queueDepth || 0
    if (actor.activeCommand) activeCommands += 1
  }
  return { total, byState, queuedCommands, activeCommands }
}
