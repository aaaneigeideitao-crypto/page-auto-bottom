#!/usr/bin/env node
import { AsyncLocalStorage } from 'node:async_hooks'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { SessionState, createSessionActor, summarizeSessionActors } from './session-fsm.mjs'

const host = process.env.BRIDGE_HOST || '127.0.0.1'
const port = Number(process.env.BRIDGE_PORT || 18775)
const cfgPath = process.env.PAB_CONFIG_PATH
const chatgptOrigin = ['https', '://', 'chatgpt', '.com'].join('')
const geminiOrigin = ['https', '://', 'gemini.google', '.com'].join('')
const defaultUrl = process.env.PAB_DEFAULT_URL || chatgptOrigin + '/'
const requireAuth = process.env.BRIDGE_REQUIRE_AUTH === '1' || host !== '127.0.0.1'
const originBase = ['http', '://', '127.0.0.1'].join('')
const minGapMs = Math.max(0, Number(process.env.BRIDGE_ACTION_MIN_MS ?? 3000))
const maxGapMs = Math.max(minGapMs, Number(process.env.BRIDGE_ACTION_MAX_MS ?? 5000))
const runtimeConfigFile = path.join(path.dirname(new URL(import.meta.url).pathname), `bridge-runtime-config-${port}.json`)
const savedRuntimeCfg = (() => {
  try { return JSON.parse(fs.readFileSync(runtimeConfigFile, 'utf8')) } catch { return {} }
})()
let maxTabs = Math.max(0, Number(savedRuntimeCfg.maxTabs ?? process.env.BRIDGE_MAX_TABS ?? 0))
let idleTtlMin = Math.max(0, Number(savedRuntimeCfg.idleTtlMin ?? process.env.BRIDGE_IDLE_TTL_MIN ?? 30))
function persistRuntimeConfig() {
  try {
    fs.writeFileSync(runtimeConfigFile, JSON.stringify({ maxTabs, idleTtlMin, updatedAt: new Date().toISOString() }, null, 2))
  } catch {}
}
const bridgeVersion = '2.0.72'
// Leave room for the Runner's 180s HTTP limit to receive a bounded result.
const requestTimeoutMs = 170_000
const scriptHash = crypto.createHash('sha256').update(fs.readFileSync(new URL(import.meta.url))).digest('hex')
const extensionManifest = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(path.dirname(cfgPath), 'manifest.json'), 'utf8')) }
  catch { return null }
})()

if (!cfgPath || !fs.existsSync(cfgPath)) {
  console.error('Missing PAB_CONFIG_PATH:', cfgPath)
  process.exit(1)
}

function loadCfg() { return JSON.parse(fs.readFileSync(cfgPath, 'utf8')) }
function isAuthorized(req) {
  if (!requireAuth) return true
  const cfg = loadCfg()
  const expected = process.env.BRIDGE_TOKEN || cfg.token
  if (!expected) return true
  const auth = String(req.headers.authorization || '')
  const headerTok = String(req.headers['x-bridge-token'] || '')
  return auth === 'Bearer ' + expected || headerTok === expected
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }
function codedError(code, message, statusCode) {
  const error = new Error(message || code)
  error.code = code
  if (statusCode) error.statusCode = statusCode
  return error
}
function requestDeadlineError() {
  return codedError('REQUEST_DEADLINE_EXCEEDED', 'Browser request deadline expired', 504)
}
function checkRequest(request) {
  if (!request) return
  if (request.signal?.aborted) throw request.signal.reason || codedError('CLIENT_ABORTED', 'Browser request was cancelled')
  if (Date.now() >= request.deadline) throw requestDeadlineError()
}
function requestRemainingMs(request) {
  checkRequest(request)
  return request ? Math.max(0, request.deadline - Date.now()) : Infinity
}
function randomGapMs() {
  if (maxGapMs <= 0) return 0
  return minGapMs + Math.floor(Math.random() * (maxGapMs - minGapMs + 1))
}

const actionChains = new Map()
const actionFinishedAt = new Map()
const uiMutexStorage = new AsyncLocalStorage()
let pendingActions = 0
let totalThrottledActions = 0

function runThrottledAction(label, fn, request, _queueKey = 'browser-global') {
  checkRequest(request)
  // Re-entrant nested interactive call inside an already-acquired global Chrome UI lock
  if (uiMutexStorage.getStore() === true) {
    return Promise.resolve().then(() => fn())
  }
  // Serialize ALL interactive browser UI operations (open/init/mention/send) on this host
  // through a single mutex with 3-5s gap so controller & worker windows never steal focus mid-typing.
  const queueKey = 'browser-global'
  pendingActions += 1
  let started = false
  const run = async () => {
    checkRequest(request)
    let waited = 0
    let gap = 0
    const lastFinishedAt = actionFinishedAt.get(queueKey) || 0
    if (lastFinishedAt > 0 && maxGapMs > 0) {
      gap = randomGapMs()
      const elapsed = Date.now() - lastFinishedAt
      waited = Math.max(0, gap - elapsed)
      if (waited > 0) await sleep(Math.min(waited, requestRemainingMs(request)))
    }
    checkRequest(request)
    started = true
    totalThrottledActions += 1
    console.log(`[throttle] #${totalThrottledActions} queue=${queueKey} action=${label} origin=${_queueKey} waited=${waited}ms gap=${gap}ms pending=${Math.max(0, pendingActions - 1)}`)
    try {
      return await uiMutexStorage.run(true, () => fn())
    } finally {
      actionFinishedAt.set(queueKey, Date.now())
    }
  }
  const p = (actionChains.get(queueKey) || Promise.resolve()).then(run, run)
  const tail = p.catch(() => {})
  actionChains.set(queueKey, tail)
  const completion = p.finally(() => {
    pendingActions = Math.max(0, pendingActions - 1)
    if (actionChains.get(queueKey) === tail) actionChains.delete(queueKey)
  })
  if (!request?.signal) return completion
  return new Promise((resolve, reject) => {
    const cancelled = () => {
      // A command already dispatched still needs its bounded receipt/ownership result.
      if (!started) reject(request.signal.reason || requestDeadlineError())
    }
    request.signal.addEventListener('abort', cancelled, { once: true })
    if (request.signal.aborted) cancelled()
    completion.then(
      value => { request.signal.removeEventListener('abort', cancelled); resolve(value) },
      error => { request.signal.removeEventListener('abort', cancelled); reject(error) },
    )
  })
}
async function pabReq(method, pathname, body, reqTimeoutMs = 65_000, request) {
  const networkTimeoutMs = Math.max(1, Math.min(reqTimeoutMs, requestRemainingMs(request)))
  const cfg = loadCfg()
  const base = ['http', '://', cfg.host, ':', String(cfg.port)].join('')
  let res
  let data
  try {
    res = await fetch(base + pathname, {
      method,
      headers: { 'X-Bridge-Token': cfg.token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(networkTimeoutMs),
    })
    const text = await res.text()
    data = text.trim() ? JSON.parse(text) : {}
  } catch (error) {
    const failure = request && Date.now() >= request.deadline ? requestDeadlineError() : error
    // Losing a command response does not establish whether the page submitted it.
    failure.transportUncertain = method === 'POST' && pathname === '/cmd'
    throw failure
  }
  if (!res.ok || data.ok === false) {
    const errMsg = String(data.error || `PAB HTTP ${res.status}`)
    if (res.status >= 500) {
      console.warn(`[pab-http-bridge] ${method} ${pathname} action=${body?.action || '-'} -> HTTP ${res.status}: ${errMsg.slice(0, 220)}`)
    }
    const error = codedError(data.code || `PAB_HTTP_${res.status}`, errMsg, res.status)
    const isUncertain5xx =
      res.status === 504 ||
      (res.status >= 500 &&
        /timed?\s*out|deadline|timeout|Extension command failed|message port closed|Receiving end does not exist|No tab/i.test(errMsg))
    error.transportUncertain = method === 'POST' && pathname === '/cmd' && isUncertain5xx
    throw error
  }
  return data
}
const IDEMPOTENT_PAB_ACTIONS = new Set([
  'read_messages', 'dot_poll', 'list_tabs', 'get_sessions',
  'set_model', 'set_mode', 'set_reasoning_effort', 'ensure_work_mode',
])

async function pabCmdOnce(action, params = {}, timeoutMs = 45_000, request) {
  const remainingMs = requestRemainingMs(request)
  const commandTimeoutMs = Math.min(timeoutMs, remainingMs - 1000)
  // The inner HTTP bridge clamps command timeouts to at least 2s.
  if (commandTimeoutMs <= 2000) throw requestDeadlineError()
  const now = Date.now()
  const operationTimeoutMs = Math.min(
    Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : commandTimeoutMs - 1000,
    commandTimeoutMs - 1000,
    Number.isFinite(params.deadline) ? params.deadline - now : Infinity,
  )
  if (operationTimeoutMs <= 0) throw requestDeadlineError()
  const commandParams = { ...params, timeoutMs: operationTimeoutMs, deadline: now + operationTimeoutMs }
  const r = await pabReq('POST', '/cmd', { action, params: commandParams, timeoutMs: commandTimeoutMs }, Math.max(65_000, commandTimeoutMs + 10_000), request)
  const result = r.data ?? r
  const failure = result?.ok === false
    ? result
    : ['open_tab', 'dot_ensure'].includes(action) && result?.state?.ok === false
      ? result.state
      : null
  if (failure) {
    const error = codedError(failure.code || 'PAB_ACTION_FAILED', failure.error || `Bridge action ${action} failed`, failure.statusCode)
    error.result = result
    throw error
  }
  return result
}

async function pabCmd(action, params = {}, timeoutMs = 45_000, request) {
  try {
    return await pabCmdOnce(action, params, timeoutMs, request)
  } catch (error) {
    if (IDEMPOTENT_PAB_ACTIONS.has(action) && isTransientTabChannelError(error) && requestRemainingMs(request) > 6000) {
      console.warn(`[pab-http-bridge] pabCmd(${action}) transient channel error, retrying in 1200ms: ${error?.message || error}`)
      await sleep(1200)
      checkRequest(request)
      return await pabCmdOnce(action, params, timeoutMs, request)
    }
    throw error
  }
}

function pabThrottledCmd(action, params = {}, timeoutMs = 45_000, request) {
  const queueKey = Number.isInteger(params.tabId) ? `tab:${params.tabId}` : 'browser-global'
  return runThrottledAction(action, () => pabCmd(action, params, timeoutMs, request), request, queueKey)
}
function extractDotUrl(mode) {
  if (typeof mode !== 'string') return null
  const s = mode.trim()
  if (s.startsWith('dot:http')) return s.slice(4)
  if (s.startsWith('dot:') && s.length > 4) return chatgptOrigin + '/dots/' + s.slice(4)
  if (s === 'dot' && process.env.PAB_DOT_KEY) return chatgptOrigin + '/dots/' + process.env.PAB_DOT_KEY
  return null
}


const DOT_IDLE_RELOAD_MS = Number(process.env.DOT_IDLE_RELOAD_MS || 6 * 60 * 60 * 1000)
const DOT_RENDERER_RSS_MB_LIMIT = Number(process.env.DOT_RENDERER_RSS_MB_LIMIT || 2560)
const dotLastHealAt = new Map()

function healMacHungChromeDot(dotUrl) {
  if (process.platform !== 'darwin') return { healed: false, reason: 'non-darwin' }
  const killedPids = []
  try {
    const psOut = execFileSync('ps', ['-axo', 'pid=,rss=,pcpu=,command='], { encoding: 'utf8', timeout: 5000 })
    for (const line of psOut.split('\n')) {
      if (!line.includes('--type=renderer') || !line.includes('Google Chrome') || line.includes('--extension-process')) continue
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)/)
      if (!m) continue
      const pid = Number(m[1]), rssMb = Number(m[2]) / 1024, cpu = Number(m[3])
      if (rssMb >= 3500 || (rssMb >= DOT_RENDERER_RSS_MB_LIMIT && cpu >= 65)) {
        try { process.kill(pid, 'SIGKILL'); killedPids.push({ pid, rssMb: Math.round(rssMb), cpu }) } catch {}
      }
    }
  } catch {}
  let reloaded = false
  if (dotUrl) {
    const keyPart = String(dotUrl).split('/dots/')[1]?.split('~')[0] || '/dots/'
    try {
      const script = `tell application "Google Chrome"
        repeat with w in windows
          repeat with t in tabs of w
            if URL of t contains "${keyPart.replace(/"/g, '')}" then
              reload t
              return "OK"
            end if
          end repeat
        end repeat
      end tell`
      const r = execFileSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 8000 }).trim()
      reloaded = r === 'OK'
    } catch {}
  }
  console.log(`[dot-heal] macOS hung renderer guard: killed=${JSON.stringify(killedPids)} reloaded=${reloaded}`)
  return { healed: killedPids.length > 0 || reloaded, killedPids, reloaded }
}

async function tryDotSelfHeal(dotUrl, tabId, request) {
  const key = dotUrl || String(tabId || 'dot')
  const now = Date.now()
  if (now - (dotLastHealAt.get(key) || 0) < 60_000) return false
  dotLastHealAt.set(key, now)
  try {
    if (Number.isInteger(tabId)) {
      await pabCmd('dot_reload', { tabId, timeoutMs: 18_000 }, 22_000, request)
      return true
    }
  } catch {}
  const osRes = healMacHungChromeDot(dotUrl)
  if (osRes.healed) {
    await new Promise(r => setTimeout(r, 6000))
    return true
  }
  return false
}

function isDotUrl(url) { return /\/dots\//i.test(String(url || '')) }
function isGeminiAgentUrl(url) {
  try {
    const parsed = new URL(url)
    return parsed.origin === geminiOrigin && /^\/agent\/?$/.test(parsed.pathname)
  } catch { return false }
}

function parseBrowserModelSpec(rawModel, requestedMode) {
  const m = String(rawModel || '').trim().toLowerCase()
  if (requestedMode === 'gemini-agent') {
    return { isAgent: true, isChatgpt: false, sessionUrl: geminiOrigin + '/agent', pageMode: 'agent' }
  }
  const defaultHost = new URL(defaultUrl).hostname
  const explicitGemini = ['gemini', 'neon', 'carbon', 'hydrogen', 'palm'].some((name) => m.includes(name))
  const explicitChatgpt = ['chatgpt', 'gpt', 'openai', 'codex'].some((name) => m.includes(name)) || /(?:^|[-_])o[134](?:$|[-_])/.test(m)
  const isChatgpt = explicitGemini ? false : explicitChatgpt ? true : defaultHost !== 'gemini.google.com'
  const targetHost = isChatgpt ? 'chatgpt.com' : 'gemini.google.com'
  const sessionUrl = defaultHost === targetHost && !isGeminiAgentUrl(defaultUrl) ? defaultUrl : isChatgpt ? chatgptOrigin + '/' : geminiOrigin + '/app'
  let pageMode = requestedMode === 'work' ? 'work' : requestedMode === 'chat' ? 'chat' : undefined
  let effort
  let model
  if (isChatgpt) {
    if (!pageMode) pageMode = m.includes('work') ? 'work' : 'chat'
    if (/(?:^|[-_\s])(xhigh|extra[-_\s]?high|max)(?:$|[-_\s])|极高/.test(m)) effort = 'xhigh'
    else if (/(?:^|[-_\s])pro(?:$|[-_\s])/.test(m)) effort = 'pro'
    else if (/(?:^|[-_\s])high(?:$|[-_\s])|(?<![极])高/.test(m)) effort = 'high'
    else if (/(?:^|[-_\s])medium(?:$|[-_\s])|中/.test(m)) effort = 'medium'
    else if (/(?:^|[-_\s])(instant|none|low)(?:$|[-_\s])|即时/.test(m)) effort = 'instant'
    const ver = m.match(/(?:chatgpt|gpt)[-_\s]*(\d+(?:\.\d+)?)/)
    if (ver) model = ver[1]
  } else {
    if (requestedMode && ['chat', 'work'].includes(requestedMode)) pageMode = requestedMode
    else if (m.includes('work') || m.includes('task')) pageMode = 'work'
    if (/(?:^|[-_\s])high(?:$|[-_\s])|高/.test(m)) effort = 'high'
    else if (/(?:^|[-_\s])medium(?:$|[-_\s])|中/.test(m)) effort = 'medium'
    else if (/(?:^|[-_\s])low(?:$|[-_\s])|低/.test(m)) effort = 'low'
    if (m.includes('neon')) model = 'Neon'
    else if (m.includes('carbon')) model = 'Carbon'
    else if (m.includes('hydrogen')) model = 'Hydrogen'
    else if (m.includes('pro')) model = 'Pro'
    else if (m.includes('thinking')) model = 'Thinking'
    else if (rawModel && m !== 'gemini-web') model = String(rawModel)
  }
  return { isAgent: false, isChatgpt, sessionUrl, pageMode, effort, model }
}

function getLastAssistant(snap) {
  const msgs = Array.isArray(snap?.messages) ? snap.messages : []
  const lastAssist = [...msgs].reverse().find((x) => x.role === 'assistant' || x.author === 'assistant')
  return { msgs, lastAssist, text: lastAssist?.text ?? snap?.lastAssistantText ?? '' }
}

async function waitForTabSnapshot(tabId, request, attempts = 20) {
  let last = null
  let lastError = null
  for (let i = 0; i < attempts; i++) {
    checkRequest(request)
    try {
      last = await pabCmd('read_messages', { tabId, last: 0 }, 10_000, request)
      if (last?.url && (last.composerReady || last.authRequired || last.challengeDetected || last.uiBlocked)) return last
    } catch (error) {
      lastError = error
    }
    checkRequest(request)
    await sleep(Math.min(250, requestRemainingMs(request)))
  }
  checkRequest(request)
  if (last) return last
  throw lastError || codedError('BROWSER_TAB_NOT_READY', 'Browser tab did not expose a readable snapshot')
}

const sessionsStateFile = path.join(path.dirname(new URL(import.meta.url).pathname), `bridge-sessions-${port}.json`)
const sessions = new Map()
const createdTabIds = new Set()

function persistSessionsState() {
  try {
    const entries = []
    for (const [wid, rec] of sessions.entries()) {
      entries.push([wid, {
        isDot: Boolean(rec.isDot),
        isAgent: Boolean(rec.isAgent),
        isChatgpt: Boolean(rec.isChatgpt),
        dotUrl: rec.dotUrl || null,
        dotKey: rec.dotKey || null,
        sessionUrl: rec.sessionUrl || null,
        tabId: rec.tabId,
        windowId: rec.windowId || wid,
        conversationId: rec.conversationId || null,
        modelSelectorAvailable: Boolean(rec.modelSelectorAvailable),
        pageMode: rec.pageMode || null,
        effort: rec.effort || null,
        model: rec.model || null,
        appliedSpec: rec.appliedSpec || null,
        beforeUserMsgId: rec.beforeUserMsgId || null,
        beforeAssistantMsgId: rec.beforeAssistantMsgId || null,
        sentMessageId: rec.sentMessageId || null,
        sentUrl: rec.sentUrl || null,
        sentAt: rec.sentAt || null,
        expectedUserHash: rec.expectedUserHash || null,
        lastAssistantMsgId: rec.lastAssistantMsgId || null,
        lastAssistantHash: rec.lastAssistantHash || null,
        lastAssistantText: rec.lastAssistantText || null,
      }])
    }
    const tmp = sessionsStateFile + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ sessions: entries, createdTabIds: [...createdTabIds], updatedAt: new Date().toISOString() }))
    fs.renameSync(tmp, sessionsStateFile)
  } catch {}
}

;(() => {
  try {
    if (!fs.existsSync(sessionsStateFile)) return
    const saved = JSON.parse(fs.readFileSync(sessionsStateFile, 'utf8'))
    for (const tid of (saved.createdTabIds || [])) {
      if (Number.isInteger(tid)) createdTabIds.add(tid)
    }
    for (const [wid, rec] of (saved.sessions || [])) {
      if (wid && rec && Number.isInteger(rec.tabId)) sessions.set(wid, rec)
    }
    if (sessions.size > 0) console.log(`[bridge] Restored ${sessions.size} persisted session(s) from ${path.basename(sessionsStateFile)}`)
  } catch {}
})()

const _origSessionsSet = sessions.set.bind(sessions)
const _origSessionsDelete = sessions.delete.bind(sessions)
sessions.set = (k, v) => { const r = _origSessionsSet(k, v); persistSessionsState(); return r }
sessions.delete = (k) => { const r = _origSessionsDelete(k); if (r) persistSessionsState(); return r }

async function rehydrateSessionFromChrome(winId, request) {
  let tabId = null, isDot = false, isAgent = false
  let m = /^tab:(\d+)$/.exec(winId)
  if (m) { tabId = Number(m[1]) }
  else if ((m = /^dot:(\d+)$/.exec(winId))) { tabId = Number(m[1]); isDot = true }
  else if ((m = /^gemini-agent:(\d+):/.exec(winId))) { tabId = Number(m[1]); isAgent = true }
  if (!Number.isInteger(tabId)) return null
  try {
    const listed = await pabCmd('list_tabs', { fast: true }, 10_000, request)
    const tab = (listed?.tabs || []).find(t => (t.tabId ?? t.id) === tabId)
    if (!tab) return null
    const url = tab.url || tab.pendingUrl || ''
    if (!isDot && tab.isDot) isDot = true
    if (!isAgent && isGeminiAgentUrl(url)) isAgent = true
    const isChatgpt = !isDot && !isAgent && !isGeminiUrl(url)
    const rec = {
      isDot, isAgent, isChatgpt,
      dotUrl: isDot ? url : undefined,
      dotKey: isDot ? (tab.dot?.dotKey || url) : undefined,
      sessionUrl: url || defaultUrl,
      tabId,
      windowId: winId,
      conversationId: tab.conversationId || tab.dot?.dotKey || (isAgent ? 'gemini-agent' : String(tabId)),
      modelSelectorAvailable: !isDot && !isAgent,
      pageMode: isAgent ? 'agent' : undefined,
    }
    resetReplyState(rec)
    if (!isDot && !isAgent) createdTabIds.add(tabId)
    sessions.set(winId, rec)
    console.log(`[bridge] Rehydrated live Chrome tab into session=${winId} (tabId=${tabId}, url=${url})`)
    return rec
  } catch (err) {
    console.log(`[bridge] Rehydrate probe failed for ${winId}: ${err?.message || err}`)
    return null
  }
}

async function closeCreatedTab(tabId, request) {
  if (!createdTabIds.has(tabId)) throw codedError('BROWSER_TAB_NOT_OWNED', 'Refusing to close a tab not created by this bridge', 409)
  try {
    await pabCmd('close_target', { tabId, forceDot: true }, 10_000, request)
  } catch (error) {
    if (!/No tab with id|tab.*not found/i.test(String(error?.message || error))) throw error
  }
  createdTabIds.delete(tabId)
  actionFinishedAt.delete('tab:' + tabId)
}

async function cleanupCreatedFailure(tabId, error, request) {
  if (!createdTabIds.has(tabId)) return
  try {
    // Cleanup may outlive the client connection, but not this request's deadline.
    await closeCreatedTab(tabId, request ? { deadline: request.deadline } : undefined)
  } catch (cleanupError) {
    error.cleanupError = cleanupError.message || String(cleanupError)
    error.tabId = tabId
  }
}

function requireReadySnapshot(snapshot) {
  if (snapshot?.authRequired) throw codedError('AUTH_REQUIRED', 'Browser session requires sign-in', 409)
  if (snapshot?.challengeDetected) throw codedError('CHALLENGE_DETECTED', 'Browser session requires user verification', 409)
  if (snapshot?.uiBlocked) throw codedError(snapshot.code || 'UI_BLOCKED', snapshot.error || snapshot.uiBlockText || 'A dialog is blocking the browser page', 409)
  if (snapshot?.ok === false) throw codedError(snapshot.code || 'BROWSER_TAB_NOT_READY', snapshot.error || 'Browser tab is not ready')
  if (!snapshot?.url || snapshot.composerReady !== true) throw codedError('BROWSER_TAB_NOT_READY', 'Browser tab has no ready composer')
}

// Only explicit session preparation may dismiss a known reminder. State reads stay read-only.
async function prepareSnapshotForAction(params, request, initialSnapshot) {
  let snapshot = initialSnapshot || await pabCmd('read_messages', params, 45_000, request)
  if (snapshot.uiBlocked && snapshot.uiBlockReason === 'wellbeing-nudge' && !snapshot.authRequired && !snapshot.challengeDetected) {
    await pabCmd('dismiss_wellbeing', { tabId: params.tabId, expectedUrl: snapshot.url }, 20_000, request)
    snapshot = await pabCmd('read_messages', params, 45_000, request)
  }
  return snapshot
}

const STALE_AWAITING_MS = 3 * 60_000
const STALE_STALLED_MS = 10 * 60_000
const NEWBORN_TAB_GRACE_MS = 3 * 60_000
const tabBirthAt = new Map()
const openingTabIds = new Set()

function touchTabBirth(tabId, ts = Date.now()) {
  if (Number.isInteger(tabId) && !tabBirthAt.has(tabId)) {
    tabBirthAt.set(tabId, ts)
  }
}

function getSessionRecordByTabId(tabId) {
  for (const rec of sessions.values()) {
    if (rec.tabId === tabId && !rec.released) return rec
  }
  return null
}

function getManagedTabLastActivity(tabId, sess, rec) {
  const sAct = Number(sess?.lastActivityAt || 0)
  const rAct = Number(rec?.lastActivityAt || rec?.sentAt || rec?.createdAt || 0)
  const bAct = Number(tabBirthAt.get(tabId) || 0)
  return Math.max(sAct, rAct, bAct)
}

function isManagedTabProtected(tabId, sess, rec, now) {
  if (openingTabIds.has(tabId)) return true
  const st = sess?.state
  if (st === 'generating' || st === 'sending') return true
  const lastAct = getManagedTabLastActivity(tabId, sess, rec)
  if (lastAct > 0 && now - lastAct < NEWBORN_TAB_GRACE_MS) return true
  if (st === 'stalled' && (lastAct <= 0 || now - lastAct < STALE_STALLED_MS)) return true
  if (rec && rec.awaitingReply && !rec.released && !rec.replyDone) {
    // Only protect awaitingReply when it is recent; abandoned/failed sends with idle browser state are reclaimable.
    const refTs = Number(rec.lastActivityAt || rec.sentAt || rec.createdAt || 0)
    if (refTs > 0 && now - refTs < STALE_AWAITING_MS) return true
  }
  return false
}

function adoptOrphanAiTabs(tabs) {
  const now = Date.now()
  for (const t of tabs) {
    const u = t.url || t.pendingUrl || ''
    if (!u.includes('aih-anchor') && !isDotUrl(u) && !isGeminiAgentUrl(u) && Number.isInteger(t.tabId)) {
      if (!createdTabIds.has(t.tabId)) createdTabIds.add(t.tabId)
      touchTabBirth(t.tabId, now)
    }
  }
}

async function enforceTabCapBeforeOpen(spec, request, opts = {}) {
  if (spec.isAgent || maxTabs <= 0) return
  const replacingTabId = Number.isInteger(opts.replacingTabId) ? opts.replacingTabId : null
  const [tabState, sessState] = await Promise.all([
    pabCmd('list_tabs', { fast: true }, 10_000, request).catch(() => null),
    pabCmd('get_sessions', {}, 10_000, request).catch(() => null),
  ])
  const tabs = Array.isArray(tabState?.tabs) ? tabState.tabs : []
  const sessByTab = new Map((Array.isArray(sessState?.sessions) ? sessState.sessions : []).map((x) => [x.tabId, x]))
  adoptOrphanAiTabs(tabs)
  const managed = tabs.filter((t) => {
    const u = t.url || t.pendingUrl || ''
    return !isDotUrl(u) && !isGeminiAgentUrl(u) && !u.includes('aih-anchor') && createdTabIds.has(t.tabId)
  })
  const replacingManaged = replacingTabId !== null && managed.some((t) => t.tabId === replacingTabId)
  const targetBeforeOpen = replacingManaged ? maxTabs : maxTabs - 1
  if (managed.length <= targetBeforeOpen) return
  const now = Date.now()
  let currentCount = managed.length
  // Sort oldest-activity first so we evict the stalest idle tabs first
  const candidates = managed
    .filter((t) => t.tabId !== replacingTabId)
    .map((t) => {
      const sess = sessByTab.get(t.tabId)
      const rec = getSessionRecordByTabId(t.tabId)
      return { t, sess, rec, lastAct: getManagedTabLastActivity(t.tabId, sess, rec) }
    })
    .sort((a, b) => a.lastAct - b.lastAct)
  // Reclaim idle/completed created tabs not currently generating or actively awaiting reply
  for (const { t, sess, rec } of candidates) {
    if (currentCount <= targetBeforeOpen) break
    if (isManagedTabProtected(t.tabId, sess, rec, now)) continue
    await closeCreatedTab(t.tabId, request).catch(() => {})
    for (const [wid, r] of sessions.entries()) {
      if (r.tabId === t.tabId) sessions.delete(wid)
    }
    currentCount--
  }
  if (currentCount > targetBeforeOpen) {
    throw codedError('BROWSER_CAPACITY_FULL', `Browser tab cap reached (${currentCount}/${maxTabs})`, 429)
  }
}

async function pruneIdleTabs(opts = {}, request = null) {
  const forceAllIdle = Boolean(opts.forceAllIdle)
  const [tabState, sessState] = await Promise.all([
    pabCmd('list_tabs', { fast: true }, 10_000, request).catch(() => null),
    pabCmd('get_sessions', {}, 10_000, request).catch(() => null),
  ])
  const tabs = Array.isArray(tabState?.tabs) ? tabState.tabs : []
  const sessByTab = new Map((Array.isArray(sessState?.sessions) ? sessState.sessions : []).map((x) => [x.tabId, x]))
  adoptOrphanAiTabs(tabs)
  const managed = tabs.filter((t) => {
    const u = t.url || t.pendingUrl || ''
    return !isDotUrl(u) && !isGeminiAgentUrl(u) && !u.includes('aih-anchor') && createdTabIds.has(t.tabId)
  })
  const now = Date.now()
  const ttlMs = idleTtlMin > 0 ? idleTtlMin * 60_000 : 0
  let closedCount = 0
  let remaining = managed.length
  const ordered = managed
    .map((t) => {
      const sess = sessByTab.get(t.tabId)
      const rec = getSessionRecordByTabId(t.tabId)
      return { t, sess, rec, lastAct: getManagedTabLastActivity(t.tabId, sess, rec) }
    })
    .sort((a, b) => a.lastAct - b.lastAct)
  for (const { t, sess, rec, lastAct } of ordered) {
    if (isManagedTabProtected(t.tabId, sess, rec, now)) continue
    const expired = ttlMs > 0 && (lastAct <= 0 || now - lastAct >= ttlMs)
    const overCap = maxTabs > 0 && remaining > maxTabs
    if (!forceAllIdle && !expired && !overCap) continue
    await closeCreatedTab(t.tabId, request).catch(() => {})
    for (const [wid, r] of sessions.entries()) {
      if (r.tabId === t.tabId) sessions.delete(wid)
    }
    closedCount++
    remaining--
  }
  return { ok: true, closedCount, remainingManagedTabs: remaining, maxTabs: maxTabs || null, idleTtlMin }
}

setInterval(() => {
  if (idleTtlMin > 0 || maxTabs > 0) {
    pruneIdleTabs({ forceAllIdle: false }, null).catch(() => {})
  }
}, 60_000).unref()

function isTransientTabChannelError(error) {
  const msg = String(error?.message || error || '')
  return /message channel closed|Receiving end does not exist|Could not establish connection|Extension context invalidated|back\/forward cache/i.test(msg)
}

function isRetryableOpenTabError(error) {
  if (isTransientTabChannelError(error)) return true
  const msg = String(error?.message || error || '')
  const code = String(error?.code || '')
  return /Tab composer did not become ready|Tab \d+ was closed|No tab with id|CONVERSATION_LOAD_FAILED|TAB_NOT_READY|BROWSER_TAB_NOT_READY/i.test(`${code} ${msg}`)
}

async function openSessionTab(spec, request, opts = {}) {
  let lastErr = null
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await openSessionTabOnce(spec, request, opts)
    } catch (error) {
      lastErr = error
      if (attempt < 2 && isRetryableOpenTabError(error) && requestRemainingMs(request) > 15_000) {
        console.warn(`[pab-http-bridge] openSessionTab retryable error on attempt ${attempt}, retrying in 2000ms: ${error?.message || error}`)
        await sleep(2000)
        checkRequest(request)
        continue
      }
      throw error
    }
  }
  throw lastErr
}

async function openSessionTabOnce(spec, request, opts = {}) {
  await enforceTabCapBeforeOpen(spec, request, opts)
  let opened
  try {
    opened = await pabThrottledCmd('open_tab', {
      url: spec.sessionUrl, provider: spec.isChatgpt ? 'chatgpt' : 'gemini', window: 'new', focused: false, wait: true,
      ...(!spec.isAgent && spec.pageMode ? { pageMode: spec.pageMode } : {}),
      ensureChatMode: spec.isChatgpt,
      recoverDot: true,
      timeoutMs: 45_000,
    }, 55_000, request)
  } catch (error) {
    const result = error.result
    const tabId = result?.tabId ?? result?.id
    if (Number.isInteger(tabId) && result?.closedTabId !== tabId) {
      createdTabIds.add(tabId)
      await cleanupCreatedFailure(tabId, error, request)
    }
    throw error
  }
  const tabId = opened?.tabId ?? opened?.id
  if (!Number.isInteger(tabId)) throw codedError('BROWSER_TAB_INIT_FAILED', 'Browser did not return a created tab ID')
  createdTabIds.add(tabId)
  touchTabBirth(tabId)
  openingTabIds.add(tabId)
  try {
    checkRequest(request)
    const initialSnapshot = opened.state?.composerReady ? opened.state : await waitForTabSnapshot(tabId, request)
    const snapshot = await prepareSnapshotForAction({ tabId, last: 0 }, request, initialSnapshot)
    requireReadySnapshot(snapshot)
    if (spec.isChatgpt && isDotUrl(snapshot.url)) throw codedError('CROSS_TALK_DOT_URL', 'Normal ChatGPT session remained on a Dot URL', 409)
    return { tabId, snapshot, modeApplied: opened.modeResult?.ok === true }
  } catch (error) {
    await cleanupCreatedFailure(tabId, error, request)
    tabBirthAt.delete(tabId)
    throw error
  } finally {
    openingTabIds.delete(tabId)
  }
}

async function ensureSpecApplied(rec, spec, request) {
  checkRequest(request)
  if (spec.isChatgpt !== rec.isChatgpt || Boolean(spec.isAgent) !== Boolean(rec.isAgent)) throw codedError('PROVIDER_MISMATCH', 'Requested model provider does not match this browser session', 409)
  if (!rec.isChatgpt) requireReadySnapshot(await prepareSnapshotForAction({ tabId: rec.tabId, last: 0 }, request))
  // Agent is its own persistent surface; it has no mode, model or effort selector.
  if (rec.isAgent) return
  if (!rec.appliedSpec) rec.appliedSpec = { pageMode: undefined, model: undefined, effort: undefined }
  if (spec.pageMode && rec.appliedSpec.pageMode !== spec.pageMode) {
    let result
    try {
      result = await pabCmd('set_mode', { tabId: rec.tabId, mode: spec.pageMode, recoverDot: spec.isChatgpt && spec.pageMode === 'chat' }, 45_000, request)
    } catch (modeErr) {
      const recoverable = ['MODE_CONTROL_UNAVAILABLE', 'DOT_RECOVERY_CONTROL_UNAVAILABLE', 'DOT_RECOVERY_NOT_READY'].includes(modeErr?.code)
      const resetUrl = rec.sessionUrl || (rec.isChatgpt ? 'https://chatgpt.com/' : 'https://gemini.google.com/app')
      if (!recoverable || !resetUrl) throw modeErr
      console.log(`[bridge] ${modeErr.code} on tab=${rec.tabId}; navigating back to clean URL ${resetUrl} and retrying set_mode`)
      await pabCmd('navigate_tab', { tabId: rec.tabId, url: resetUrl, timeoutMs: 30_000 }, 38_000, request)
      result = await pabCmd('set_mode', { tabId: rec.tabId, mode: spec.pageMode, recoverDot: spec.isChatgpt && spec.pageMode === 'chat' }, 45_000, request)
    }
    if (result?.ok !== true) throw codedError(result?.code || 'MODE_APPLY_FAILED', result?.error || 'Mode selection was not confirmed')
    if (spec.isChatgpt && spec.pageMode === 'chat') {
      const snapshot = await waitForTabSnapshot(rec.tabId, request, 40)
      requireReadySnapshot(snapshot)
      if (isDotUrl(snapshot.url)) throw codedError('CROSS_TALK_DOT_URL', 'Normal ChatGPT session is still on a Dot URL', 409)
    }
    rec.appliedSpec.pageMode = spec.pageMode
  }
  if (spec.model && rec.appliedSpec.model !== spec.model) {
    const result = await pabCmd('set_model', { tabId: rec.tabId, model: spec.model }, 45_000, request)
    if (result?.ok !== true || result.matched === false) throw codedError(result?.code || 'MODEL_APPLY_FAILED', result?.error || 'Requested model was not confirmed')
    rec.appliedSpec.model = spec.model
  }
  if (spec.effort && rec.appliedSpec.effort !== spec.effort) {
    const result = await pabCmd('set_effort', { tabId: rec.tabId, effort: spec.effort }, 45_000, request)
    if (result?.ok !== true || result.matched === false) {
      if (!rec.isChatgpt && result?.code === 'EFFORT_CONTROL_UNAVAILABLE') {
        console.log(`[bridge] Gemini tab=${rec.tabId} has no thinking-level submenu; continuing with selected model=${rec.appliedSpec.model || spec.model || "default"}`)
        rec.appliedSpec.effort = spec.effort
      } else {
        throw codedError(result?.code || 'EFFORT_APPLY_FAILED', result?.error || 'Requested reasoning effort was not confirmed')
      }
    } else {
      rec.appliedSpec.effort = spec.effort
    }
  }
  rec.pageMode = spec.pageMode; rec.effort = spec.effort; rec.model = spec.model
}

function messageId(message) { return message?.messageId || message?.id || null }
function promptHash(text) { return crypto.createHash('sha256').update(String(text || '').replace(/\s+/g, ' ').trim()).digest('hex') }

function surfaceState(rec, snapshot = {}) {
  return {
    url: snapshot.url || rec.sessionUrl || rec.dotUrl,
    provider: rec.isChatgpt || rec.isDot ? 'chatgpt' : 'gemini',
    isAgent: rec.isAgent === true,
    pageMode: rec.isAgent ? 'agent' : snapshot.pageMode || rec.pageMode,
    modelSelectorAvailable: rec.isAgent || rec.isDot ? false : snapshot.modelSelectorAvailable ?? rec.modelSelectorAvailable,
  }
}

function snapshotStateSignals(snapshot) {
  const booleans = ['composerReady', 'authRequired', 'challengeDetected', 'needsAttention', 'alertError', 'uiBlocked',
    'rateLimited', 'loadError', 'interrupted', 'stoppedWithoutReply', 'hasRetryButton', 'lengthLimit', 'stalled']
  const texts = ['alertText', 'rateLimitText', 'rateLimitResetTime', 'rateLimitResetAt', 'timeoutNotice', 'retryLabel', 'sessionState', 'helperStatus', 'uiBlockReason', 'uiBlockText']
  const result = {
    ...Object.fromEntries(booleans.map(key => [key, snapshot[key] === true])),
    ...Object.fromEntries(texts.map(key => [key, typeof snapshot[key] === 'string' ? snapshot[key] : null])),
    stallDurationMs: Number.isFinite(snapshot.stallDurationMs) ? snapshot.stallDurationMs : 0,
    cooldownUntil: snapshot.cooldownUntil ?? null,
    stopControlAvailable: typeof snapshot.stopControlAvailable === 'boolean' ? snapshot.stopControlAvailable : null,
  }
  // Consume only the content script's UI evidence, never scan conversation text.
  const explicitFault = result.authRequired || result.challengeDetected || result.rateLimited || result.loadError ||
    result.lengthLimit || result.timeoutNotice || result.stoppedWithoutReply || result.interrupted || result.hasRetryButton || result.alertError
  if (result.uiBlocked) result.needsAttention = true
  if (snapshot.generating === true && !explicitFault) return result
  const fault = result.authRequired ? ['AUTH_REQUIRED', 'Browser session requires sign-in']
    : result.challengeDetected ? ['CHALLENGE_DETECTED', 'Browser session requires user verification']
    : result.rateLimited ? ['RATE_LIMITED', result.rateLimitText || 'Browser session is rate limited']
    : result.loadError ? ['CONVERSATION_LOAD_FAILED', 'Browser conversation failed to load']
    : result.lengthLimit ? ['CONVERSATION_LENGTH_LIMIT', 'Browser conversation reached its length limit']
    : result.timeoutNotice ? ['GENERATION_TIMED_OUT', result.timeoutNotice]
    : result.stoppedWithoutReply ? ['STOPPED_WITHOUT_REPLY', 'Browser generation stopped without a reply']
    : result.interrupted ? ['GENERATION_INTERRUPTED', 'Browser generation was interrupted']
    : result.hasRetryButton ? ['RETRY_REQUIRED', result.retryLabel || 'Browser requires a retry']
    : result.alertError ? ['BROWSER_ERROR_ALERT', result.alertText || 'Browser displays an error alert']
    : snapshot.ok === false || snapshot.error ? [snapshot.code || 'BROWSER_STATE_FAILED', snapshot.error || 'Browser state could not be read']
    : null
  return fault ? { ...result, needsAttention: true, code: fault[0], error: String(fault[1]), faultKind: 'env', done: false } : result
}

function sessionReadParams(rec, last = 4) {
  return { tabId: rec.tabId, last: rec.isAgent && rec.awaitingReply ? 100 : last,
    ...(rec.isAgent && rec.awaitingReply && rec.beforeUserMsgId ? { sinceMessageId: rec.beforeUserMsgId } : {}) }
}

function ensureSessionFsm(rec) {
  if (!rec.fsm) {
    const provider = rec.isDot || rec.isChatgpt ? 'chatgpt' : 'gemini'
    rec.fsm = createSessionActor({
      windowId: rec.windowId || String(rec.tabId || 'unknown'),
      tabId: rec.tabId ?? null,
      provider,
      initialState: SessionState.READY,
    })
  } else if (rec.tabId !== undefined && rec.fsm.tabId !== rec.tabId) {
    rec.fsm.tabId = rec.tabId
  }
  return rec.fsm
}

async function stopSession(rec, request) {
  const fsm = ensureSessionFsm(rec)
  rec.commandEpoch = (rec.commandEpoch || 0) + 1
  fsm.bumpEpoch('stop_session')
  const replyEpoch = rec.replyEpoch
  let result
  try {
    result = await pabCmd('stop_generation', { tabId: rec.tabId, provider: rec.isDot || rec.isChatgpt ? 'chatgpt' : 'gemini' }, 20_000, request)
  } catch (error) {
    if (error.result && typeof error.result === 'object') result = error.result
    else throw error
  }
  if (result.ok === true && result.stopped === true && result.generating === false && rec.replyEpoch === replyEpoch) {
    rec.stopConfirmed = true
    if (fsm.state !== SessionState.CLOSED && fsm.state !== SessionState.BROKEN && fsm.canTransition(SessionState.READY)) {
      fsm.transition(SessionState.READY, 'stop_confirmed')
    }
  }
  return result
}

function resetReplyState(rec) {
  ensureSessionFsm(rec)
  rec.replyEpoch = (rec.replyEpoch || 0) + 1
  rec.stopConfirmed = false
  rec.awaitingReply = false
  rec.replyDone = false
  rec.lastActivityAt = Date.now()
  rec.sentMessageId = null
  rec.sentUrl = null
  rec.sentAt = null
  rec.receiptViewMissingSince = null
  rec.receiptViewMissingDigest = null
  rec.expectedUserHash = null
  rec.beforeAssistantMsgId = null
  rec.beforeAssistantTurns = null
  rec.beforeUserMsgId = null
  rec.beforeUserTurns = null
}

function captureReplyBaseline(rec, snapshot) {
  rec.replyEpoch = (rec.replyEpoch || 0) + 1
  rec.stopConfirmed = false
  rec.replyDone = false
  rec.lastActivityAt = Date.now()
  rec.sentMessageId = null
  rec.sentUrl = null
  rec.sentAt = null
  rec.receiptViewMissingSince = null
  rec.receiptViewMissingDigest = null
  rec.expectedUserHash = null
  const { lastAssist } = getLastAssistant(snapshot)
  rec.beforeAssistantMsgId = snapshot.latestAssistantMessageId || messageId(lastAssist)
  rec.beforeAssistantTurns = typeof snapshot.assistantTurns === 'number' ? snapshot.assistantTurns : null
  const lastUser = (snapshot.messages || []).findLast((message) => message.role === 'user' || message.author === 'user')
  rec.beforeUserMsgId = snapshot.latestUserMessageId || messageId(lastUser)
  rec.beforeUserTurns = typeof snapshot.userTurns === 'number' ? snapshot.userTurns : null
  rec.awaitingReply = true
}

function submittedTurnVisibility(rec, snapshot) {
  const messages = Array.isArray(snapshot.messages) ? snapshot.messages : []
  const lastUserId = snapshot.latestUserMessageId || messageId(messages.findLast(message => message.role === 'user' || message.author === 'user'))
  const lastAssistantId = snapshot.latestAssistantMessageId || messageId(messages.findLast(message => message.role === 'assistant' || message.author === 'assistant'))
  const now = Date.now()
  const returnedToBaseline = !rec.isDot && !rec.isAgent && rec.awaitingReply && rec.stopConfirmed !== true &&
    typeof rec.sentMessageId === 'string' && Boolean(rec.sentMessageId) && typeof rec.sentUrl === 'string' && Boolean(rec.sentUrl) &&
    Number.isFinite(rec.sentAt) && now >= rec.sentAt && snapshot.url === rec.sentUrl &&
    snapshot.composerReady === true && snapshot.generating === false &&
    !snapshotStateSignals(snapshot).error &&
    typeof rec.beforeUserMsgId === 'string' && Boolean(rec.beforeUserMsgId) &&
    lastUserId === rec.beforeUserMsgId && lastAssistantId === rec.beforeAssistantMsgId &&
    Number.isFinite(rec.beforeUserTurns) && snapshot.userTurns === rec.beforeUserTurns &&
    Number.isFinite(rec.beforeAssistantTurns) && snapshot.assistantTurns === rec.beforeAssistantTurns &&
    messages.some(message => (message.role === 'user' || message.author === 'user') && messageId(message) === rec.beforeUserMsgId) &&
    !messages.some(message => messageId(message) === rec.sentMessageId)
  if (!returnedToBaseline) {
    rec.receiptViewMissingSince = null
    rec.receiptViewMissingDigest = null
    return null
  }
  const digest = typeof snapshot.contentDigest === 'string' ? snapshot.contentDigest : null
  if (!Number.isFinite(rec.receiptViewMissingSince) || rec.receiptViewMissingDigest !== digest) {
    rec.receiptViewMissingSince = now
    rec.receiptViewMissingDigest = digest
  }
  return now - rec.receiptViewMissingSince >= 10_000 ? 'unconfirmed' : 'pending'
}

function replyState(rec, snapshot, winId) {
  const { msgs, lastAssist, text } = getLastAssistant(snapshot)
  const assistantId = snapshot.latestAssistantMessageId || messageId(lastAssist)
  const idAdvanced = Boolean(assistantId) && assistantId !== rec.beforeAssistantMsgId
  const assistantTurnsAdvanced = typeof snapshot.assistantTurns === 'number' &&
    typeof rec.beforeAssistantTurns === 'number' && snapshot.assistantTurns > rec.beforeAssistantTurns
  const assistantIndex = msgs.lastIndexOf(lastAssist)
  const lastUserIndex = msgs.findLastIndex((message) => message.role === 'user' || message.author === 'user')
  const userId = snapshot.latestUserMessageId || messageId(msgs[lastUserIndex])
  const userAdvanced = (Boolean(userId) && userId !== rec.beforeUserMsgId) ||
    (typeof snapshot.userTurns === 'number' && typeof rec.beforeUserTurns === 'number' && snapshot.userTurns > rec.beforeUserTurns)
  const followsUser = lastUserIndex < 0 || assistantIndex > lastUserIndex
  const hasNewReply = rec.awaitingReply && Boolean(text) && userAdvanced && followsUser && (idAdvanced || assistantTurnsAdvanced)
  const generating = Boolean(snapshot.generating)
  const dotReplyReady = rec.isDot && snapshot.dotActivity === false && snapshot.replyReady === true
  let done = !generating && hasNewReply && (!rec.isDot || dotReplyReady)
  let output = rec.awaitingReply ? (hasNewReply ? text : '') : text
  let scoped = {}
  if (rec.isAgent && rec.awaitingReply) {
    const baselineIndex = msgs.findIndex(message => messageId(message) === rec.beforeUserMsgId)
    const requestUser = msgs.find((message, index) => (message.role === 'user' || message.author === 'user') &&
      (rec.sentMessageId ? messageId(message) === rec.sentMessageId : index > baselineIndex &&
        messageId(message) !== rec.beforeUserMsgId && /^gemini:user:r_/.test(messageId(message) || '') &&
        promptHash(message.text) === rec.expectedUserHash))
    const requestUserId = messageId(requestUser)
    const responseId = requestUserId?.replace(':user:', ':assistant:')
    const response = responseId ? msgs.find(message => messageId(message) === responseId) : null
    const settled = response?.settled === true || (response?.settled == null &&
      responseId === assistantId && requestUserId === userId && snapshot.generating === false)
    done = Boolean(response?.text) && settled
    output = response?.text || ''
    scoped = { messageId: rec.sentMessageId || requestUserId, responseMessageId: responseId || null }
    if (rec.sentMessageId && !requestUser) scoped = { ...scoped, code: 'REPLY_OUT_OF_RANGE',
      error: 'The submitted Agent turn is outside the readable history window; its result cannot be confirmed', faultKind: 'env' }
    else if (response && response.settled == null && responseId !== assistantId) scoped = { ...scoped,
      code: 'REPLY_STATE_UNKNOWN', error: 'The submitted Agent reply has no explicit settled state', faultKind: 'env' }
  }
  const stoppedWithoutReply = rec.awaitingReply && rec.stopConfirmed === true && snapshot.generating === false && !String(output).trim()
  const submissionVisibility = submittedTurnVisibility(rec, snapshot)
  if (generating) {
    rec.lastActivityAt = Date.now()
  }
  if ((done && submissionVisibility !== 'unconfirmed') || stoppedWithoutReply) {
    rec.replyDone = true
    rec.lastActivityAt = Date.now()
  }
  const out = {
    alive: true, windowId: winId, conversationId: rec.conversationId,
    ...surfaceState(rec, snapshot),
    ...(rec.isAgent ? { mode: 'gemini-agent', persistent: true, pending: snapshot.generating !== false ||
      (rec.awaitingReply && !done) || (!done && /^(gemini-waiting-confirmation|gemini-agent-timer-unconfirmed):/.test(snapshot.helperStatus || '')) } : {}),
    generating, done, ...(!rec.isAgent && !rec.isDot ? { pending: rec.awaitingReply && !done } : {}),
    ...(rec.isDot ? {
      dotActivity: typeof snapshot.dotActivity === 'boolean' ? snapshot.dotActivity : null,
      replyReady: dotReplyReady,
      pending: !done && (rec.awaitingReply || snapshot.dotActivity !== false),
    } : {}),
    draftLen: typeof snapshot.draftLength === 'number' ? snapshot.draftLength : snapshot.draftLen ?? 0,
    turnCount: typeof snapshot.totalMessages === 'number' ? snapshot.totalMessages : snapshot.turnCount ?? msgs.length,
    assistantTurns: snapshot.assistantTurns, latestAssistantMessageId: assistantId,
    userTurns: snapshot.userTurns, latestUserMessageId: userId,
    rateLimited: Boolean(snapshot.rateLimited), output,
    ...scoped, ...snapshotStateSignals(stoppedWithoutReply ? { ...snapshot, stoppedWithoutReply: true } : snapshot),
    ...(stoppedWithoutReply ? { stoppedWithoutReply: true, pending: false } : {}),
    ...(scoped.error ? { needsAttention: true } : {}),
    ...(submissionVisibility === 'unconfirmed' ? { done: false, pending: true, output: '', needsAttention: true,
      code: 'SUBMISSION_UNCONFIRMED', faultKind: 'env',
      error: 'The browser still shows the pre-send conversation despite a submission receipt; keep the receipt and read state before retrying' } : {}),
  }
  return { ...out, ...ensureSessionFsm(rec).reconcileSnapshot(out, snapshot) }
}

function requireAgentIdle(rec, snapshot) {
  requireReadySnapshot(snapshot)
  if (!isGeminiAgentUrl(snapshot.url)) throw codedError('AGENT_SESSION_MISMATCH', 'Gemini Agent session left its persistent Agent page', 409)
  if (rec.released) throw codedError('BROWSER_WINDOW_CLOSED', 'Gemini Agent session was already released', 409)
  if (rec.closing) throw codedError('AGENT_SESSION_CLOSING', 'Gemini Agent session is being released', 409)
  const state = replyState(rec, snapshot, rec.windowId)
  if (state.error) throw codedError(state.code, state.error, 409)
  if (state.pending) {
    throw codedError('AGENT_SESSION_BUSY', 'Gemini Agent is still running or its previous submission is not yet confirmed; read the existing session before dispatching again', 409)
  }
}

async function ensureAgentSession(spec, request) {
  // Every /agent tab displays the same cloud feed. Never allocate another lane
  // by opening a second tab, including concurrent /sessions/ensure requests.
  const forceReset = Boolean(spec.forceReset)
  const existing = [...sessions.values()].find(rec => rec.isAgent)
  if (existing) {
    if (forceReset) {
      await pabCmd('stop_generation', { tabId: existing.tabId }, 8_000, request).catch(() => {})
      await pabCmd('close_tab', { tabId: existing.tabId }, 8_000, request).catch(() => {})
      sessions.delete(existing.windowId)
    } else {
      const snapshot = await prepareSnapshotForAction(sessionReadParams(existing), request)
      requireAgentIdle(existing, snapshot)
      return { windowId: existing.windowId, conversationId: existing.conversationId, alive: true, grouped: false,
        ...surfaceState(existing, snapshot), mode: 'gemini-agent', persistent: true }
    }
  }
  const listed = await pabCmd('list_tabs', { fast: true }, 10_000, request)
  const agentTabs = (listed.tabs || []).filter(tab => isGeminiAgentUrl(tab.url || tab.pendingUrl))
  if (forceReset && agentTabs.length) {
    for (const t of agentTabs) {
      const tid = t.tabId ?? t.id
      await pabCmd('stop_generation', { tabId: tid }, 8_000, request).catch(() => {})
      await pabCmd('close_tab', { tabId: tid }, 8_000, request).catch(() => {})
    }
  }
  const tab = forceReset ? null : agentTabs[0]
  const opened = tab
    ? { tabId: tab.tabId ?? tab.id, snapshot: await waitForTabSnapshot(tab.tabId ?? tab.id, request) }
    : await openSessionTab(spec, request)
  if (tab) opened.snapshot = await prepareSnapshotForAction({ tabId: opened.tabId, last: 0 }, request, opened.snapshot)
  const winId = 'gemini-agent:' + opened.tabId + ':' + crypto.randomUUID()
  const rec = {
    isDot: false, isAgent: true, isChatgpt: false, sessionUrl: spec.sessionUrl, pageMode: 'agent',
    tabId: opened.tabId, windowId: winId, conversationId: 'gemini-agent', modelSelectorAvailable: false,
  }
  resetReplyState(rec)
  requireAgentIdle(rec, opened.snapshot)
  sessions.set(winId, rec)
  return { windowId: winId, conversationId: rec.conversationId, alive: true, grouped: false,
    ...surfaceState(rec, opened.snapshot), mode: 'gemini-agent', persistent: true }
}

const MAX_BRIDGE_BODY_BYTES = 16 * 1024 * 1024
const ALLOWED_ATTACHMENT_MIME = new Set(['image/png', 'image/jpeg', 'image/webp'])
function normalizeBridgeAttachments(raw) {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw codedError('ATTACHMENT_INVALID', 'attachments must be an array', 400)
  if (raw.length > 4) throw codedError('ATTACHMENT_INVALID', 'At most 4 image attachments are allowed per send', 400)
  let totalB64 = 0
  const out = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!item || typeof item !== 'object') throw codedError('ATTACHMENT_INVALID', `Attachment #${i + 1} must be an object`, 400)
    const mimeType = String(item.mimeType || '').trim().toLowerCase()
    if (!ALLOWED_ATTACHMENT_MIME.has(mimeType)) {
      throw codedError('ATTACHMENT_INVALID', `Unsupported attachment mimeType: ${mimeType || 'empty'}`, 400)
    }
    const base64 = String(item.base64 || '').replace(/\s+/g, '')
    if (base64.length < 16 || base64.length > 4_500_000 || !/^[A-Za-z0-9+/=]+$/.test(base64)) {
      throw codedError('ATTACHMENT_INVALID', `Attachment #${i + 1} base64 is invalid or exceeds 3.3MB limit`, 400)
    }
    totalB64 += base64.length
    if (totalB64 > 12_000_000) {
      throw codedError('ATTACHMENT_INVALID', 'Total attachments base64 size exceeds 12MB limit', 400)
    }
    const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png'
    const filename = String(item.filename || `evidence-${i + 1}.${ext}`).trim().slice(0, 160) || `evidence-${i + 1}.${ext}`
    out.push({ filename, mimeType, base64 })
  }
  return out
}

function readBody(req, request) {
  checkRequest(request)
  return new Promise((resolve, reject) => {
    let totalBytes = 0
    const chunks = []
    const onData = chunk => {
      totalBytes += chunk.length
      if (totalBytes > MAX_BRIDGE_BODY_BYTES) {
        onError(codedError('PAYLOAD_TOO_LARGE', `Request body exceeds ${MAX_BRIDGE_BODY_BYTES} bytes`, 413))
        try { req.destroy() } catch {}
        return
      }
      chunks.push(chunk)
    }
    const cleanup = () => {
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      request?.signal?.removeEventListener('abort', onAbort)
    }
    const onError = error => { cleanup(); reject(error) }
    const onAbort = () => onError(request.signal.reason || requestDeadlineError())
    const onEnd = () => {
      cleanup()
      const raw = Buffer.concat(chunks).toString('utf8')
      try { resolve(raw.trim() ? JSON.parse(raw) : {}) } catch (error) { reject(error) }
    }
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onError)
    request?.signal?.addEventListener('abort', onAbort, { once: true })
    if (request?.signal?.aborted) onAbort()
  })
}
function sendJson(res, status, obj) {
  if (res.writableEnded || res.destroyed) return
  const buf = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length })
  res.end(buf)
}

const HEALTH_CACHE_TTL_MS = 4000
const HEALTH_STALE_MAX_MS = 15000
let healthCache = { payload: null, at: 0 }
let healthRefreshPromise = null
let lastTabState = null
let lastSessState = null

async function refreshHealthSnapshot() {
  if (healthRefreshPromise) return healthRefreshPromise
  healthRefreshPromise = (async () => {
    const h = await pabReq('GET', '/health', undefined, 3000).catch((e) => ({ ok: false, error: e.message }))
    const [tabState, sessState] = await Promise.all([
      pabCmd('list_tabs', { fast: true }, 3000).catch(() => lastTabState),
      pabCmd('get_sessions', {}, 3000).catch(() => lastSessState),
    ])
    if (tabState) lastTabState = tabState
    if (sessState) lastSessState = sessState
    const tabs = Array.isArray(tabState?.tabs) ? tabState.tabs : null
    const dotTabCount = tabs ? tabs.filter((t) => isDotUrl(t.url || t.pendingUrl || '')).length : null
    const sessList = Array.isArray(sessState?.sessions) ? sessState.sessions : []
    const activeStates = new Set(['generating', 'sending', 'stalled'])
    const generatingTabs = sessList.filter((x) => activeStates.has(x.state)).length
    const managedGeneratingTabs = sessList.filter((x) => activeStates.has(x.state) && !x.isDot && !isGeminiAgentUrl(x.url || '')).length
    const managedTabs = tabs ? tabs.filter((t) => { const u = t.url || t.pendingUrl || ''; return !isDotUrl(u) && !isGeminiAgentUrl(u) && createdTabIds.has(t.tabId) }).length : null
    const payload = {
      ok: h.ok !== false && h.extensionConnected !== false,
      bridgeVersion,
      scriptHash,
      extensionVersion: h.extensionVersion || h.version || extensionManifest?.version || null,
      extensionConnected: Boolean(h.extensionConnected),
      tabCount: tabs ? tabs.length : null,
      dotTabCount,
      managedTabs,
      maxTabs: maxTabs || null,
      idleTtlMin,
      generatingTabs,
      managedGeneratingTabs,
      upstream: h,
    }
    healthCache = { payload, at: Date.now() }
    return payload
  })().finally(() => {
    healthRefreshPromise = null
  })
  return healthRefreshPromise
}

const server = http.createServer(async (req, res) => {
  const controller = new AbortController()
  const request = { deadline: Date.now() + requestTimeoutMs, signal: controller.signal }
  const onClose = () => {
    if (!res.writableEnded) controller.abort(codedError('CLIENT_ABORTED', 'Browser request client disconnected'))
  }
  res.on('close', onClose)
  const deadlineTimer = setTimeout(() => controller.abort(requestDeadlineError()), requestTimeoutMs)
  deadlineTimer.unref?.()
  try {
    const u = new URL(req.url || '/', originBase)
    const p = u.pathname
    if (!isAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' })

    if (req.method === 'GET' && p === '/health') {
      const age = Date.now() - healthCache.at
      let base = healthCache.payload
      if (!base || age > HEALTH_STALE_MAX_MS) {
        base = await refreshHealthSnapshot()
      } else if (age > HEALTH_CACHE_TTL_MS) {
        void refreshHealthSnapshot()
      }
      return sendJson(res, 200, {
        ...base,
        maxTabs: maxTabs || null,
        idleTtlMin,
        fsmSummary: summarizeSessionActors(sessions.values()),
        throttle: { minGapMs, maxGapMs, pendingActions, totalThrottledActions, activeQueues: actionChains.size },
      })
    }

    if (req.method === 'GET' && p === '/sessions') {
      const list = [...sessions.values()].map((rec) => ({
        windowId: rec.windowId,
        tabId: rec.tabId,
        conversationId: rec.conversationId,
        provider: rec.isDot || rec.isChatgpt ? 'chatgpt' : 'gemini',
        isAgent: Boolean(rec.isAgent),
        isDot: Boolean(rec.isDot),
        pageMode: rec.pageMode || null,
        model: rec.model || null,
        effort: rec.effort || null,
        lastActivityAt: rec.lastActivityAt || null,
        ...ensureSessionFsm(rec).getSnapshot(),
      }))
      return sendJson(res, 200, {
        ok: true,
        count: list.length,
        fsmSummary: summarizeSessionActors(sessions.values()),
        sessions: list,
      })
    }

    if (req.method === 'PATCH' && p === '/config') {
      const body = await readBody(req, request)
      if (body.maxTabs !== undefined) {
        const n = Number(body.maxTabs)
        if (!Number.isFinite(n) || n < 0 || n > 100) return sendJson(res, 400, { ok: false, error: 'maxTabs must be 0..100' })
        maxTabs = Math.floor(n)
      }
      if (body.idleTtlMin !== undefined) {
        const n = Number(body.idleTtlMin)
        if (!Number.isFinite(n) || n < 0 || n > 1440) return sendJson(res, 400, { ok: false, error: 'idleTtlMin must be 0..1440' })
        idleTtlMin = Math.floor(n)
      }
      persistRuntimeConfig()
      return sendJson(res, 200, { ok: true, maxTabs: maxTabs || null, idleTtlMin })
    }

    if (req.method === 'POST' && p === '/tabs/prune') {
      const body = await readBody(req, request).catch(() => ({}))
      const out = await pruneIdleTabs({ forceAllIdle: Boolean(body?.forceAllIdle) }, request)
      return sendJson(res, 200, out)
    }

    if (req.method === 'POST' && p === '/sessions/ensure') {
      const body = await readBody(req, request)
      const dotUrl = extractDotUrl(body.mode)
      if (dotUrl) {
        const forceReload = Boolean(body.forceReset)
        let ensured
        try {
          try {
            ensured = await pabThrottledCmd('dot_ensure', { url: dotUrl, window: 'new', focused: false, forceReload, timeoutMs: 30_000 }, 38_000, request)
          } catch (firstErr) {
            const msg = String(firstErr?.message || firstErr?.code || '')
            if (/DEADLINE|TIMEOUT|No receiving end|CHANNEL/i.test(msg) && await tryDotSelfHeal(dotUrl, firstErr?.result?.tabId, request)) {
              ensured = await pabThrottledCmd('dot_ensure', { url: dotUrl, window: 'new', focused: false, forceReload, timeoutMs: 30_000 }, 38_000, request)
            } else {
              throw firstErr
            }
          }
        } catch (error) {
          const result = error.result
          const tabId = result?.tabId ?? result?.id
          if (result?.reused === false && Number.isInteger(tabId) && result.closedTabId !== tabId) {
            createdTabIds.add(tabId)
            await cleanupCreatedFailure(tabId, error, request)
          }
          throw error
        }
        const tabId = ensured?.tabId ?? ensured?.id
        if (!Number.isInteger(tabId)) throw codedError('BROWSER_TAB_INIT_FAILED', 'Dot did not return a valid tab ID')
        if (ensured.reused === false) createdTabIds.add(tabId)
        try {
          requireReadySnapshot(ensured.state)
          if (!isDotUrl(ensured.state.url)) throw codedError('DOT_SESSION_MISMATCH', 'Dot tab did not reach the requested page', 409)
          checkRequest(request)
        } catch (error) {
          if (ensured.reused === false) await cleanupCreatedFailure(tabId, error, request)
          throw error
        }
        const dotKey = ensured.dot?.dotKey || dotUrl
        const winId = 'dot:' + String(tabId)
        let rec = sessions.get(winId)
        if (!rec) {
          rec = { isDot: true, dotUrl, dotKey, tabId, windowId: winId, conversationId: dotKey, modelSelectorAvailable: false }
          resetReplyState(rec)
          sessions.set(winId, rec)
        } else if (forceReload) {
          resetReplyState(rec)
          const fsm = getSessionFsm(winId)
          if (fsm.state !== SessionState.READY && fsm.canTransition(SessionState.READY)) {
            fsm.transition(SessionState.READY, 'force_reset_dot')
          }
        }
        return sendJson(res, 200, { windowId: winId, conversationId: rec.conversationId, alive: true, grouped: false, modelSelectorAvailable: false, provider: 'chatgpt', url: ensured.state.url })
      }
      const spec = parseBrowserModelSpec(body.model, body.mode)
      if (spec.isAgent) {
        const result = await runThrottledAction('agent_ensure', () => ensureAgentSession(spec, request), request, 'gemini-agent')
        return sendJson(res, 200, result)
      }
      const opened = await openSessionTab(spec, request)
      const winId = 'tab:' + String(opened.tabId)
      const nowTs = Date.now()
      const rec = {
        isDot: false, isChatgpt: spec.isChatgpt, sessionUrl: spec.sessionUrl, tabId: opened.tabId, windowId: winId, conversationId: String(opened.tabId),
        createdAt: nowTs, lastActivityAt: nowTs,
        modelSelectorAvailable: true, pageMode: spec.pageMode, effort: spec.effort, model: spec.model,
        appliedSpec: { pageMode: opened.modeApplied ? spec.pageMode : undefined, model: undefined, effort: undefined },
      }
      resetReplyState(rec)
      sessions.set(winId, rec)
      return sendJson(res, 200, { windowId: winId, conversationId: rec.conversationId, alive: true, grouped: false, modelSelectorAvailable: true, pageMode: rec.pageMode, url: opened.snapshot.url })
    }

    const m = /^\/sessions\/([^/]+)\/(new-chat|init|send|state|stop|close)$/.exec(p)
    if (!m) return sendJson(res, 404, { error: 'Not found' })
    const winId = decodeURIComponent(m[1])
    const action = m[2]
    let rec = sessions.get(winId)
    if (!rec) rec = await rehydrateSessionFromChrome(winId, request)
    if (!rec) return sendJson(res, 404, { ...snapshotStateSignals({}), alive: false, generating: false,
      done: false, needsAttention: true, faultKind: 'env', code: 'BROWSER_WINDOW_CLOSED', error: 'Unknown or expired browser session' })
    const fsm = ensureSessionFsm(rec)

    if (action === 'stop' && req.method === 'POST') {
      const result = await stopSession(rec, request)
      return sendJson(res, 200, { ...surfaceState(rec), windowId: winId, conversationId: rec.conversationId, ...result, ...fsm.getSnapshot() })
    }

    if (action === 'close' && (req.method === 'POST' || req.method === 'DELETE')) {
      const closeOut = await fsm.enqueue('close', async () => {
        if (rec.isAgent) {
          rec.closing = true
          try {
            // This cancels preparation and automatic continuation. Closing a tab
            // cannot stop an Agent request already running in Google's cloud.
            const before = await pabCmd('read_messages', sessionReadParams(rec), 45_000, request)
            if (replyState(rec, before, winId).pending) {
              await stopSession(rec, request)
            }
            await runThrottledAction('agent_release', async () => {
              const snapshot = await pabCmd('read_messages', sessionReadParams(rec), 45_000, request)
              rec.closing = false
              requireAgentIdle(rec, snapshot)
              rec.closing = true
              rec.released = true
              sessions.delete(winId)
            }, request, 'gemini-agent')
          } finally { rec.closing = false }
        } else if (!rec.isDot) await closeCreatedTab(rec.tabId, request)
        rec.released = true
        if (fsm.state !== SessionState.CLOSED) {
          fsm.transition(SessionState.CLOSED, 'session_closed', { bumpEpoch: true })
        }
        sessions.delete(winId)
        return { ok: true, closed: !rec.isDot && !rec.isAgent, ...(rec.isAgent ? { released: true, persistent: true } : {}), ...fsm.getSnapshot() }
      }, { allowBroken: true, allowClosed: true })
      return sendJson(res, 200, closeOut)
    }

    if (action === 'new-chat' && req.method === 'POST') {
      const newChatOut = await fsm.enqueue('new-chat', async () => {
        if (fsm.state === SessionState.BROKEN) {
          fsm.transition(SessionState.RECOVERING, 'new_chat_recovery', { bumpEpoch: true })
        }
        if (fsm.state === SessionState.GENERATING || fsm.state === SessionState.SETTLING || fsm.state === SessionState.SENDING) {
          fsm.transition(SessionState.READY, 'new_chat_reset', { bumpEpoch: true })
        }
        if (fsm.state !== SessionState.CONFIGURING && fsm.canTransition(SessionState.CONFIGURING)) {
          fsm.transition(SessionState.CONFIGURING, 'new_chat_start', { bumpEpoch: true })
        }
        try {
          if (rec.isAgent) {
            const result = await runThrottledAction('agent_prepare', async () => {
              const snapshot = await prepareSnapshotForAction(sessionReadParams(rec), request)
              requireAgentIdle(rec, snapshot)
              resetReplyState(rec)
              return { windowId: winId, conversationId: rec.conversationId,
                ...surfaceState(rec, snapshot), mode: 'gemini-agent', persistent: true }
            }, request, 'gemini-agent')
            fsm.transition(SessionState.READY, 'new_chat_ready')
            return { ...result, ...fsm.getSnapshot() }
          }
          if (rec.isDot) {
            rec.conversationId = rec.dotKey + '#' + Date.now()
            resetReplyState(rec)
            fsm.transition(SessionState.READY, 'new_chat_ready')
            return { windowId: winId, conversationId: rec.conversationId, modelSelectorAvailable: false, ...fsm.getSnapshot() }
          }
          const opened = await openSessionTab(rec, request, { replacingTabId: rec.tabId })
          try {
            await closeCreatedTab(rec.tabId, request)
          } catch (error) {
            const msg = String(error?.message || error || '')
            if (!/No tab with id|Tab .* was closed/i.test(msg)) {
              console.warn(`[pab-http-bridge] new-chat close old tab ${rec.tabId} non-fatal error: ${msg}`)
            }
          }
          rec.tabId = opened.tabId
          fsm.tabId = opened.tabId
          rec.conversationId = opened.tabId + '-' + Date.now()
          resetReplyState(rec)
          rec.appliedSpec = { pageMode: opened.modeApplied ? rec.pageMode : undefined, model: undefined, effort: undefined }
          fsm.transition(SessionState.READY, 'new_chat_ready')
          return { windowId: winId, conversationId: rec.conversationId, modelSelectorAvailable: rec.modelSelectorAvailable, ...fsm.getSnapshot() }
        } catch (error) {
          if (fsm.state !== SessionState.CLOSED && fsm.state !== SessionState.BROKEN && fsm.canTransition(SessionState.RECOVERING)) {
            fsm.transition(SessionState.RECOVERING, error?.code || 'new_chat_failed', { error: error?.message || error })
          }
          throw error
        }
      }, { allowBroken: true })
      return sendJson(res, 200, newChatOut)
    }

    if (action === 'init' && req.method === 'POST') {
      const body = await readBody(req, request)
      const result = await fsm.enqueue('init', async () => {
        if (fsm.state !== SessionState.CONFIGURING && fsm.canTransition(SessionState.CONFIGURING)) {
          fsm.transition(SessionState.CONFIGURING, 'session_init')
        }
        try {
          const out = await runThrottledAction('session_init', async () => {
            if (rec.isDot) {
              const snapshot = await pabCmd('dot_poll', { tabId: rec.tabId, last: 2 }, 45_000, request)
              requireReadySnapshot(snapshot)
              return { ok: true, mountedChips: [], missingChips: [], modelSelectorAvailable: false }
            }
            const spec = body.model || rec.isAgent
              ? parseBrowserModelSpec(body.model, body.mode || (rec.isAgent ? 'gemini-agent' : rec.pageMode))
              : { isChatgpt: rec.isChatgpt, pageMode: body.mode || rec.pageMode, model: rec.model, effort: rec.effort }
            await ensureSpecApplied(rec, spec, request)
            if (rec.isAgent) {
              const snapshot = await prepareSnapshotForAction(sessionReadParams(rec), request)
              requireAgentIdle(rec, snapshot)
              return { ok: true, mountedChips: [], missingChips: [],
                ...surfaceState(rec, snapshot), mode: 'gemini-agent', persistent: true }
            }
            const snapshot = await pabCmd('inspect_tab', { tabId: rec.tabId }, 45_000, request)
            const mounted = Array.isArray(snapshot.mountedChips) ? snapshot.mountedChips : []
            const required = Array.isArray(body.requiredChips) ? body.requiredChips : []
            const missing = required.filter((chip) => !mounted.includes(chip))
            return {
              ok: missing.length === 0, mountedChips: mounted, missingChips: missing, modelSelectorAvailable: rec.modelSelectorAvailable,
              ...(missing.length ? { code: 'REQUIRED_CHIPS_UNMOUNTED', error: 'Required application chips are not mounted' } : {}),
            }
          }, request, rec.isAgent ? 'gemini-agent' : 'tab:' + rec.tabId)
          if (fsm.canTransition(SessionState.READY)) {
            fsm.transition(SessionState.READY, out.ok ? 'init_ready' : (out.code || 'init_incomplete'))
          }
          return { ...out, ...fsm.getSnapshot() }
        } catch (error) {
          if (fsm.state !== SessionState.CLOSED && fsm.state !== SessionState.BROKEN && fsm.canTransition(SessionState.RECOVERING)) {
            fsm.transition(SessionState.RECOVERING, error?.code || 'init_failed', { error: error?.message || error })
          }
          throw error
        }
      })
      return sendJson(res, 200, result)
    }

    if (action === 'send' && req.method === 'POST') {
      const body = await readBody(req, request)
      const attachments = normalizeBridgeAttachments(body.attachments)
      if (rec.isDot && attachments.length > 0) {
        throw codedError('ATTACHMENT_UNSUPPORTED', 'Dot surface does not accept image attachments', 400)
      }
      const sendEpoch = rec.commandEpoch || 0
      const fsmEpoch = fsm.epoch
      const out = await fsm.enqueue('send', async () => {
        return await runThrottledAction('session_send', async () => {
          if (sendEpoch !== (rec.commandEpoch || 0)) throw codedError('COMMAND_CANCELLED', 'The queued send was cancelled before dispatch', 409)
          if (!rec.isDot) {
            const spec = body.model || rec.isAgent
              ? parseBrowserModelSpec(body.model, body.mode || (rec.isAgent ? 'gemini-agent' : rec.pageMode))
              : { isChatgpt: rec.isChatgpt, pageMode: body.mode || rec.pageMode, model: rec.model, effort: rec.effort }
            await ensureSpecApplied(rec, spec, request)
          }
          const before = rec.isDot
            ? await pabCmd('dot_poll', sessionReadParams(rec, 2), 45_000, request)
            : await prepareSnapshotForAction(sessionReadParams(rec, 2), request)
          requireReadySnapshot(before)
          if (rec.isAgent) requireAgentIdle(rec, before)
          if (!rec.isDot && rec.isChatgpt && isDotUrl(before.url)) throw codedError('CROSS_TALK_DOT_URL', 'Normal ChatGPT session is on a Dot URL; send aborted', 409)
          if (before.generating) throw codedError('BROWSER_BUSY', 'Browser is still generating a response', 409)
          checkRequest(request)
          if (sendEpoch !== (rec.commandEpoch || 0)) throw codedError('COMMAND_CANCELLED', 'The send was cancelled before submission', 409)
          const submissionVisibility = submittedTurnVisibility(rec, before)
          if (submissionVisibility === 'unconfirmed') {
            console.log(`[bridge] Auto-reconciling stale SUBMISSION_UNCONFIRMED on idle session=${rec.windowId}`)
            resetReplyState(rec)
          } else if (submissionVisibility) {
            throw codedError('BROWSER_BUSY',
              'The previous submitted turn is not visible yet; the original receipt is preserved and no new message was sent', 409)
          }
          if (fsm.state === SessionState.RECOVERING && fsm.canTransition(SessionState.READY)) {
            fsm.transition(SessionState.READY, 'recovered_before_send')
          }
          if (fsm.canTransition(SessionState.SENDING)) {
            fsm.transition(SessionState.SENDING, 'dispatch_send', { bumpEpoch: true })
          }
          captureReplyBaseline(rec, before)
          rec.expectedUserHash = rec.isAgent ? promptHash(body.prompt) : null
          // Keep this baseline on an uncertain receipt so /state can reconcile without another send.
          try {
            const specAlreadyApplied = !rec.isDot && !rec.isAgent && Boolean(rec.appliedSpec) &&
              (!rec.pageMode || rec.appliedSpec.pageMode === rec.pageMode) &&
              (!rec.model || rec.appliedSpec.model === rec.model) &&
              (!rec.effort || rec.appliedSpec.effort === rec.effort)
            const clearDraft = body.clearDraft !== false
            const receipt = await pabCmd(rec.isDot ? 'dot_send' : 'send_message', {
              tabId: rec.tabId, text: body.prompt, clearDraft,
              ...(attachments.length ? { attachments } : {}),
              ...(rec.isAgent ? { provider: 'gemini' } : !rec.isDot ? {
                provider: rec.isChatgpt ? 'chatgpt' : 'gemini',
                ...(specAlreadyApplied
                  ? (rec.isChatgpt ? { ensureChatMode: false } : {})
                  : { pageMode: rec.pageMode, model: rec.model, effort: rec.effort }),
              } : {}),
            }, attachments.length ? 90_000 : 60_000, request)
            const messageId = receipt?.sentMessageId || receipt?.messageId || receipt?.latestUserMessageId
            if (receipt?.ok !== true || receipt.submitted !== true ||
                typeof messageId !== 'string' || !messageId.trim() || messageId === rec.beforeUserMsgId) {
              throw codedError('SUBMISSION_UNCONFIRMED', 'Browser did not confirm a new submitted user message ID; read the current conversation before retrying')
            }
            rec.sentMessageId = messageId
            if (!rec.isDot && !rec.isAgent) {
              rec.sentUrl = typeof receipt.url === 'string' ? receipt.url : null
              rec.sentAt = Date.now()
            }
            persistSessionsState()
            const nextState = receipt.generating ? SessionState.GENERATING : SessionState.SETTLING
            if (fsm.canTransition(nextState)) {
              fsm.transition(nextState, 'send_confirmed')
            }
            return { ...receipt, messageId }
          } catch (error) {
            if (rec.isAgent) {
              // These Gemini guards all run before button.click(). Cancellation,
              // deadlines and generic channel errors do not prove non-submission.
              const rejectedBeforeClick = ['AUTH_REQUIRED', 'CHALLENGE_DETECTED', 'BUSY_GENERATING', 'BRIDGE_BUSY',
                'NO_COMPOSER', 'EMPTY_TEXT', 'DRAFT_NOT_EMPTY', 'DRAFT_CHANGED', 'DRAFT_WRITE_FAILED', 'NO_SEND_BUTTON',
                'SEND_BUTTON_TIMEOUT_BEFORE_CLICK', 'UI_BLOCKED', 'WELLBEING_DISMISS_UNAVAILABLE', 'WELLBEING_DISMISS_UNCONFIRMED',
                'ATTACHMENT_INVALID', 'ATTACHMENT_UNSUPPORTED', 'ATTACHMENT_INPUT_NOT_FOUND', 'ATTACHMENT_UPLOAD_TIMEOUT', 'ATTACHMENT_CLEANUP_FAILED'].includes(error.code)
              if (!error.transportUncertain && rejectedBeforeClick) {
                resetReplyState(rec)
                if (fsm.state === SessionState.SENDING && fsm.canTransition(SessionState.READY)) {
                  fsm.transition(SessionState.READY, error.code || 'send_rejected_before_click')
                }
                throw error
              }
              if (error.code === 'SUBMISSION_UNCONFIRMED') {
                if (fsm.canTransition(SessionState.RECOVERING)) {
                  fsm.transition(SessionState.RECOVERING, 'SUBMISSION_UNCONFIRMED', { error: error.message })
                }
                throw error
              }
            } else if (!error.transportUncertain) {
              if (fsm.state === SessionState.SENDING && fsm.canTransition(SessionState.READY)) {
                fsm.transition(SessionState.READY, error?.code || 'send_failed_pre_dispatch')
              }
              throw error
            }
            if (fsm.canTransition(SessionState.RECOVERING)) {
              fsm.transition(SessionState.RECOVERING, 'SUBMISSION_UNCONFIRMED', { error: error?.message || error })
            }
            throw codedError('SUBMISSION_UNCONFIRMED', `SUBMISSION_UNCONFIRMED: ${error.code || error.name || 'TRANSPORT_ERROR'}: ${error.message || error}`)
          }
        }, request, rec.isAgent ? 'gemini-agent' : 'tab:' + rec.tabId)
      }, { checkEpoch: true, expectedEpoch: fsmEpoch })
      return sendJson(res, 200, {
        ok: true, submitted: true, conversationId: rec.conversationId,
        ...surfaceState(rec, out),
        generating: Boolean(out.generating), rateLimited: Boolean(out.rateLimited),
        modelSelectorAvailable: rec.modelSelectorAvailable,
        messageId: out.messageId,
        ...fsm.getSnapshot(),
      })
    }

    if (action === 'state' && req.method === 'GET') {
      let snapshot
      try {
        snapshot = await pabCmd(rec.isDot ? 'dot_poll' : 'read_messages', sessionReadParams(rec), 45_000, request)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/No tab with id|tab.*not found/i.test(message)) {
          if (fsm.state !== SessionState.CLOSED && fsm.canTransition(SessionState.BROKEN)) {
            fsm.transition(SessionState.BROKEN, 'BROWSER_WINDOW_CLOSED', { error: message })
          }
          sessions.delete(winId)
          createdTabIds.delete(rec.tabId)
          return sendJson(res, 200, { ...surfaceState(rec), ...snapshotStateSignals({}), alive: false, generating: false,
            done: false, needsAttention: true, faultKind: 'env', code: 'BROWSER_WINDOW_CLOSED', error: message, ...fsm.getSnapshot() })
        }
        if (error.result && typeof error.result === 'object') snapshot = error.result
        else return sendJson(res, 502, { ...surfaceState(rec), ...snapshotStateSignals({ ok: false,
          code: error.code || 'BROWSER_STATE_UNAVAILABLE', error: message }), alive: true, generating: false,
          done: false, pending: true, stateUnknown: true, ...fsm.getSnapshot() })
      }
      if (!rec.isDot && isDotUrl(snapshot.url)) {
        const error = codedError('CROSS_TALK_DOT_URL', 'Normal ChatGPT session redirected to a Dot URL', 409)
        if (fsm.state !== SessionState.CLOSED && fsm.canTransition(SessionState.BROKEN)) {
          fsm.transition(SessionState.BROKEN, error.code, { error: error.message })
        }
        await cleanupCreatedFailure(rec.tabId, error, request)
        if (!error.cleanupError) sessions.delete(winId)
        return sendJson(res, 200, {
          ...surfaceState(rec, snapshot), ...snapshotStateSignals(snapshot), alive: false, generating: false,
          done: false, needsAttention: true, faultKind: 'env', code: error.code, error: error.message,
          ...(error.cleanupError ? { cleanupError: error.cleanupError, tabId: rec.tabId } : {}),
          ...fsm.getSnapshot(),
        })
      }
      if (rec.isAgent && snapshot.url && !isGeminiAgentUrl(snapshot.url)) {
        if (fsm.state !== SessionState.CLOSED && fsm.canTransition(SessionState.RECOVERING)) {
          fsm.transition(SessionState.RECOVERING, 'AGENT_SESSION_MISMATCH', { error: 'Gemini Agent session left its persistent Agent page' })
        }
        return sendJson(res, 200, {
          ...surfaceState(rec, snapshot), ...snapshotStateSignals(snapshot), alive: true, generating: false, done: false,
          pending: true, needsAttention: true, faultKind: 'env',
          code: 'AGENT_SESSION_MISMATCH', error: 'Gemini Agent session left its persistent Agent page',
          ...fsm.getSnapshot(),
        })
      }
      return sendJson(res, 200, replyState(rec, snapshot, winId))
    }
    return sendJson(res, 405, { error: 'Method not allowed' })
  } catch (e) {
    const code = String(e?.code || 'PAB_INTERNAL_ERROR')
    const status = Number(e?.statusCode) || (code === 'CROSS_TALK_DOT_URL' ? 409 : 502)
    return sendJson(res, status, { ok: false, code, error: e instanceof Error ? e.message : String(e), ...(e.cleanupError ? { cleanupError: e.cleanupError, tabId: e.tabId } : {}) })
  } finally {
    clearTimeout(deadlineTimer)
    res.removeListener('close', onClose)
  }
})


setInterval(async () => {
  const now = Date.now()
  for (const rec of sessions.values()) {
    if (!rec.isDot || !Number.isInteger(rec.tabId) || rec.awaitingReply) continue
    const lastRefresh = rec.lastDotRefreshAt || rec.createdAt || now
    if (!rec.createdAt) rec.createdAt = now
    if (now - lastRefresh >= DOT_IDLE_RELOAD_MS) {
      try {
        const snap = await pabCmd('dot_poll', { tabId: rec.tabId, last: 2 }, 15_000)
        if (snap && snap.generating === false && snap.dotActivity === false) {
          console.log(`[dot-heal] periodic idle reload for tab=${rec.tabId}`)
          await pabCmd('dot_reload', { tabId: rec.tabId, timeoutMs: 25_000 }, 30_000)
          rec.lastDotRefreshAt = Date.now()
        }
      } catch (e) {
        console.log(`[dot-heal] periodic check failed tab=${rec.tabId}: ${e?.message || e}`)
        await tryDotSelfHeal(rec.dotUrl, rec.tabId).catch(() => {})
        rec.lastDotRefreshAt = Date.now()
      }
    }
  }
}, 30 * 60 * 1000).unref()

server.listen(port, host, () => {
  console.log(`pab-http-bridge listening on ${host}:${port} -> ${cfgPath} (auth=${requireAuth}, throttle=${minGapMs}-${maxGapMs}ms, tabOwnership=created-only)`)
})
