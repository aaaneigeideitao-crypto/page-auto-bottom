(function (root) {
  'use strict';

  const C = root.AIHelperCore;
  const ALARM_NAME = 'ai-helper-bridge-watchdog';
  let bridgeConfig = null;
  let polling = false;
  let pollController = null;
  let retryTimer = null;
  const tabSendQueues = new Map();

  function withTabSendLock(tabId, fn) {
    const key = String(tabId);
    const prev = tabSendQueues.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {}).finally(() => {
      if (tabSendQueues.get(key) === tail) tabSendQueues.delete(key);
    });
    tabSendQueues.set(key, tail);
    return run;
  }

  async function resolveDotTab(params = {}) {
    if (Number.isInteger(params.tabId)) {
      const tab = await chrome.tabs.get(params.tabId);
      if (!C.isDotUrl(tab.url || tab.pendingUrl || '')) {
        throw new Error(`NOT_DOT_TAB: tab ${params.tabId} is not a Dot URL (${tab.url || tab.pendingUrl || ''})`);
      }
      return tab;
    }
    if (typeof params.url === 'string' && params.url.trim()) {
      const key = C.dotKey(params.url.trim());
      if (!key) throw new Error(`INVALID_DOT_URL: ${params.url}`);
      const all = await chrome.tabs.query({});
      const hit = all.find(t => C.dotKey(t.url || t.pendingUrl || '') === key);
      if (!hit) throw new Error(`DOT_TAB_NOT_FOUND: no open tab for ${key}`);
      return hit;
    }
    throw new Error('Either tabId or url is required for Dot action');
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function commandDeadline(params = {}, defaultTimeoutMs = 45_000, startedAt = Date.now()) {
    if (params.deadline != null && (!Number.isFinite(params.deadline) || params.deadline <= 0)) {
      throw Object.assign(new Error('INVALID_DEADLINE: deadline must be an absolute timestamp'), { code: 'INVALID_DEADLINE' });
    }
    const timeoutMs = Number(params.timeoutMs);
    const localDeadline = startedAt + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultTimeoutMs);
    return Math.min(params.deadline ?? Infinity, localDeadline);
  }
  function commandTimeoutError() {
    return Object.assign(new Error('COMMAND_DEADLINE_EXCEEDED: Browser command deadline expired'), { code: 'COMMAND_DEADLINE_EXCEEDED' });
  }
  function checkCommandDeadline(deadline) {
    if (Date.now() >= deadline) throw commandTimeoutError();
  }
  function isCommandDeadlineError(error) {
    return ['COMMAND_DEADLINE_EXCEEDED', 'TAB_INIT_TIMEOUT'].includes(error?.code);
  }
  function beforeTabDeadline(deadline, action) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(commandTimeoutError());
    let timer;
    return Promise.race([
      Promise.resolve().then(() => { checkCommandDeadline(deadline); return action(); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(commandTimeoutError()), remaining); }),
    ]).finally(() => clearTimeout(timer));
  }

  const MANAGED_WINDOW_STORAGE_KEY = 'ai_helper_managed_window_v1';
  const ANCHOR_TAB_URL = 'about:blank#aih-anchor';
  let managedWindowState = null;
  let managedWindowQueue = Promise.resolve();

  function withManagedWindowLock(fn) {
    const run = managedWindowQueue.catch(() => {}).then(fn);
    managedWindowQueue = run.catch(() => {});
    return run;
  }

  function isAnchorTab(tab) {
    const url = tab?.url || tab?.pendingUrl || '';
    return url === ANCHOR_TAB_URL || url.startsWith('about:blank#aih-anchor');
  }

  async function loadManagedWindowState() {
    if (managedWindowState && Number.isInteger(managedWindowState.windowId)) {
      return managedWindowState;
    }
    try {
      const store = chrome.storage?.session || chrome.storage?.local;
      if (store) {
        const data = await store.get(MANAGED_WINDOW_STORAGE_KEY);
        const saved = data?.[MANAGED_WINDOW_STORAGE_KEY];
        if (saved && Number.isInteger(saved.windowId)) {
          managedWindowState = {
            windowId: saved.windowId,
            anchorTabId: Number.isInteger(saved.anchorTabId) ? saved.anchorTabId : null,
          };
          return managedWindowState;
        }
      }
    } catch {}
    return null;
  }

  async function saveManagedWindowState(state) {
    managedWindowState = state && Number.isInteger(state.windowId)
      ? {
          windowId: state.windowId,
          anchorTabId: Number.isInteger(state.anchorTabId) ? state.anchorTabId : null,
        }
      : null;
    try {
      const store = chrome.storage?.session || chrome.storage?.local;
      if (store) {
        if (managedWindowState) {
          await store.set({ [MANAGED_WINDOW_STORAGE_KEY]: managedWindowState });
        } else {
          await store.remove(MANAGED_WINDOW_STORAGE_KEY);
        }
      }
    } catch {}
    return managedWindowState;
  }

  async function setTabNoDiscard(tabId) {
    if (!Number.isInteger(tabId)) return false;
    try {
      await chrome.tabs.update(tabId, { autoDiscardable: false });
      return true;
    } catch {
      return false;
    }
  }

  async function protectAllAiTabsNoDiscard() {
    try {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (!Number.isInteger(tab?.id) || tab.autoDiscardable === false) continue;
        const url = tab.url || tab.pendingUrl || '';
        if (C.isSupportedUrl(url) || isAnchorTab(tab)) {
          await setTabNoDiscard(tab.id);
        }
      }
    } catch {}
  }

  async function ensureAnchorTab(windowId, existingTabs = null) {
    const tabs = Array.isArray(existingTabs) ? existingTabs : await chrome.tabs.query({ windowId });
    const anchor = tabs.find(t => isAnchorTab(t));
    if (anchor) {
      try {
        const updates = {};
        if (!anchor.pinned) updates.pinned = true;
        if (anchor.autoDiscardable !== false) updates.autoDiscardable = false;
        if (Object.keys(updates).length) await chrome.tabs.update(anchor.id, updates);
      } catch {}
      return anchor.id;
    }
    const created = await chrome.tabs.create({
      windowId,
      url: ANCHOR_TAB_URL,
      pinned: true,
      active: false,
    });
    await setTabNoDiscard(created.id);
    return created.id;
  }

  async function ensureManagedWindow({ bounds = null, focused = false, forceRebuild = false } = {}) {
    return withManagedWindowLock(async () => {
      if (!forceRebuild) {
        const saved = await loadManagedWindowState();
        if (saved?.windowId) {
          try {
            const win = await chrome.windows.get(saved.windowId, { populate: true });
            if (win && win.type === 'normal') {
              if (win.state === 'minimized') {
                await chrome.windows.update(win.id, { state: 'normal', focused: false }).catch(() => {});
              }
              const anchorTabId = await ensureAnchorTab(win.id, win.tabs);
              await saveManagedWindowState({ windowId: win.id, anchorTabId });
              return { windowId: win.id, anchorTabId, rebuilt: false };
            }
          } catch {}
        }
        try {
          const allWins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
          for (const win of allWins) {
            if ((win.tabs || []).some(t => isAnchorTab(t))) {
              if (win.state === 'minimized') {
                await chrome.windows.update(win.id, { state: 'normal', focused: false }).catch(() => {});
              }
              const anchorTabId = await ensureAnchorTab(win.id, win.tabs);
              await saveManagedWindowState({ windowId: win.id, anchorTabId });
              return { windowId: win.id, anchorTabId, rebuilt: false };
            }
          }
        } catch {}
      }

      const createOpts = { url: ANCHOR_TAB_URL, focused: focused === true, type: 'normal' };
      if (bounds) {
        createOpts.left = Math.round(bounds.left);
        createOpts.top = Math.round(bounds.top);
        createOpts.width = Math.round(bounds.width);
        createOpts.height = Math.round(bounds.height);
      }
      const win = await chrome.windows.create(createOpts);
      let anchorTabId = win.tabs?.[0]?.id ?? null;
      if (Number.isInteger(anchorTabId)) {
        try {
          await chrome.tabs.update(anchorTabId, { pinned: true, autoDiscardable: false });
        } catch {}
      } else {
        anchorTabId = await ensureAnchorTab(win.id);
      }
      await saveManagedWindowState({ windowId: win.id, anchorTabId });
      return { windowId: win.id, anchorTabId, rebuilt: true };
    });
  }

  async function openTabInManagedWindow(targetUrl, { bounds = null, focused = false } = {}) {
    let mw = await ensureManagedWindow({ bounds, focused });
    try {
      const tab = await chrome.tabs.create({ windowId: mw.windowId, url: targetUrl, active: focused === true });
      await setTabNoDiscard(tab.id);
      return { tab, windowId: mw.windowId, anchorTabId: mw.anchorTabId, windowRebuilt: mw.rebuilt };
    } catch {
      mw = await ensureManagedWindow({ bounds, focused, forceRebuild: true });
      const tab = await chrome.tabs.create({ windowId: mw.windowId, url: targetUrl, active: focused === true });
      await setTabNoDiscard(tab.id);
      return { tab, windowId: mw.windowId, anchorTabId: mw.anchorTabId, windowRebuilt: true };
    }
  }


  const SESSION_STATE_STORAGE_KEY = 'ai_helper_sessions_v1';
  const STALL_THRESHOLD_MS = 600_000;
  let sessionMap = null;
  let sessionQueue = Promise.resolve();

  function withSessionLock(fn) {
    const run = sessionQueue.catch(() => {}).then(fn);
    sessionQueue = run.catch(() => {});
    return run;
  }

  async function ensureSessionsLoaded() {
    if (sessionMap) return sessionMap;
    sessionMap = {};
    try {
      const store = chrome.storage?.session || chrome.storage?.local;
      if (store) {
        const data = await store.get(SESSION_STATE_STORAGE_KEY);
        const saved = data?.[SESSION_STATE_STORAGE_KEY];
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
          sessionMap = { ...saved };
        }
      }
    } catch {}
    return sessionMap;
  }

  async function persistSessions() {
    if (!sessionMap) return;
    try {
      const store = chrome.storage?.session || chrome.storage?.local;
      if (store) {
        await store.set({ [SESSION_STATE_STORAGE_KEY]: sessionMap });
      }
    } catch {}
  }

  function computeSessionView(rec, now = Date.now()) {
    if (!rec) return null;
    let state = rec.state || 'idle';
    let stalledAt = rec.stalledAt || null;
    let stallDurationMs = 0;
    if (state === 'generating' || state === 'stalled') {
      const refTs = rec.lastProgressAt || rec.generatingStartedAt || rec.stateChangedAt || now;
      const silentMs = Math.max(0, now - refTs);
      stallDurationMs = silentMs;
      if (silentMs >= STALL_THRESHOLD_MS) {
        state = 'stalled';
        stalledAt = stalledAt || (refTs + STALL_THRESHOLD_MS);
      }
    } else if (state === 'sending') {
      const refTs = rec.stateChangedAt || rec.lastActivityAt || now;
      const silentMs = Math.max(0, now - refTs);
      stallDurationMs = silentMs;
      if (silentMs >= STALL_THRESHOLD_MS) {
        state = 'stalled';
        stalledAt = stalledAt || (refTs + STALL_THRESHOLD_MS);
      }
    }
    return {
      ...rec,
      state,
      stalled: state === 'stalled',
      stalledAt,
      stallDurationMs,
      stallThresholdMs: STALL_THRESHOLD_MS,
    };
  }

  async function upsertSession(tabId, updater) {
    if (!Number.isInteger(tabId)) return null;
    return withSessionLock(async () => {
      const map = await ensureSessionsLoaded();
      const key = String(tabId);
      const now = Date.now();
      const prev = map[key] || {
        tabId,
        windowId: null,
        provider: null,
        isDot: false,
        state: 'idle',
        stateChangedAt: now,
        lastActivityAt: now,
        lastProgressAt: now,
        generatingStartedAt: null,
        stalledAt: null,
        lastContentDigest: null,
        lastAssistantLength: 0,
        lastAssistantTurns: 0,
        lastError: null,
        url: '',
        updatedAt: now,
      };
      const next = updater({ ...prev }, now);
      if (!next) {
        delete map[key];
      } else {
        next.tabId = tabId;
        next.updatedAt = now;
        map[key] = next;
      }
      await persistSessions();
      return next ? computeSessionView(next, now) : null;
    });
  }

  async function removeSession(tabId) {
    if (!Number.isInteger(tabId)) return;
    await upsertSession(tabId, () => null);
  }

  async function getSessionView(tabId) {
    if (!Number.isInteger(tabId)) return null;
    const map = await ensureSessionsLoaded();
    const rec = map[String(tabId)];
    return rec ? computeSessionView(rec) : null;
  }

  async function initSessionForTab(tab, { preserveActive = false } = {}) {
    if (!Number.isInteger(tab?.id)) return null;
    const url = tab.url || tab.pendingUrl || '';
    const provider = C.isGeminiUrl(url) ? 'gemini' : C.isChatUrl(url) ? 'chatgpt' : null;
    const isDot = C.isDotUrl(url);
    return upsertSession(tab.id, (prev, now) => {
      if (preserveActive && ['sending', 'generating', 'stalled', 'pending'].includes(prev.state)) {
        return {
          ...prev,
          windowId: tab.windowId ?? prev.windowId,
          provider: provider ?? prev.provider,
          isDot,
          url: url || prev.url,
        };
      }
      return {
        ...prev,
        windowId: tab.windowId ?? prev.windowId,
        provider,
        isDot,
        state: 'idle',
        stateChangedAt: now,
        lastActivityAt: now,
        lastProgressAt: now,
        generatingStartedAt: null,
        stalledAt: null,
        lastError: null,
        url,
      };
    });
  }

  async function markSessionSending(tab, meta = {}) {
    if (!Number.isInteger(tab?.id)) return null;
    const url = tab.url || tab.pendingUrl || '';
    const provider = meta.provider || (C.isGeminiUrl(url) ? 'gemini' : C.isChatUrl(url) ? 'chatgpt' : null);
    const isDot = meta.isDot ?? C.isDotUrl(url);
    return upsertSession(tab.id, (prev, now) => ({
      ...prev,
      windowId: tab.windowId ?? prev.windowId,
      provider,
      isDot,
      state: 'sending',
      stateChangedAt: now,
      lastActivityAt: now,
      lastProgressAt: now,
      generatingStartedAt: now,
      stalledAt: null,
      lastError: null,
      lastAssistantTurns: Number.isInteger(meta.prevAssistantTurns) ? meta.prevAssistantTurns : prev.lastAssistantTurns,
      url: url || prev.url,
    }));
  }

  async function markSessionSendResult(tabId, sent, fallbackError = null) {
    return upsertSession(tabId, (prev, now) => {
      if (!sent?.ok) {
        return {
          ...prev,
          state: 'error',
          stateChangedAt: now,
          lastActivityAt: now,
          stalledAt: null,
          lastError: sent?.error || sent?.code || fallbackError || 'SEND_FAILED',
        };
      }
      return {
        ...prev,
        state: 'generating',
        stateChangedAt: now,
        lastActivityAt: now,
        lastProgressAt: now,
        generatingStartedAt: prev.generatingStartedAt || now,
        stalledAt: null,
        lastError: null,
      };
    });
  }

  function extractSnapshotError(snap) {
    if (!snap) return null;
    if (snap.authRequired) return 'AUTH_REQUIRED';
    if (snap.challengeDetected) return 'CHALLENGE_DETECTED';
    if (snap.rateLimited) return 'RATE_LIMITED';
    if (snap.timeoutNotice) return 'TIMEOUT_NOTICE';
    if (snap.stoppedWithoutReply) return 'STOPPED_WITHOUT_REPLY';
    if (snap.interrupted) return 'INTERRUPTED';
    if (snap.loadError) return 'LOAD_ERROR';
    return null;
  }

  async function observeSessionSnapshot(tabId, snap, tabMeta = {}) {
    if (!Number.isInteger(tabId) || !snap) return null;
    const latestAssistant = Array.isArray(snap.messages)
      ? snap.messages.filter(m => m.role === 'assistant').at(-1)
      : null;
    const assistantLen = typeof snap.lastAssistantLength === 'number'
      ? snap.lastAssistantLength
      : (latestAssistant?.text ? latestAssistant.text.length : 0);
    const digest = typeof snap.contentDigest === 'string' && snap.contentDigest
      ? snap.contentDigest
      : (latestAssistant?.text ? C.hash(latestAssistant.text) : null);
    const turns = typeof snap.assistantTurns === 'number' ? snap.assistantTurns : null;
    const generating = Boolean(snap.generating);
    const errCode = extractSnapshotError(snap);
    const url = snap.url || tabMeta.url || '';
    const provider = snap.provider || tabMeta.provider || (C.isGeminiUrl(url) ? 'gemini' : C.isChatUrl(url) ? 'chatgpt' : null);
    const isDot = tabMeta.isDot ?? (url ? C.isDotUrl(url) : false);
    const dotReplyReady = isDot && snap.dotActivity === false && snap.replyReady === true;

    return upsertSession(tabId, (prev, now) => {
      const prevTurns = prev.lastAssistantTurns || 0;
      const turnsGrew = turns !== null && turns > prevTurns;
      const lenChanged = assistantLen !== (prev.lastAssistantLength || 0);
      const digestChanged = Boolean(digest) && digest !== prev.lastContentDigest;
      const progressed = turnsGrew || lenChanged || digestChanged;

      let nextState = prev.state || 'idle';
      let stateChangedAt = prev.stateChangedAt || now;
      let lastActivityAt = prev.lastActivityAt || now;
      let lastProgressAt = prev.lastProgressAt || now;
      let generatingStartedAt = prev.generatingStartedAt || null;
      let stalledAt = prev.stalledAt || null;
      let lastError = prev.lastError || null;

      if (progressed) {
        lastProgressAt = now;
        lastActivityAt = now;
        stalledAt = null;
      }

      if (errCode) {
        if (nextState !== 'error') stateChangedAt = now;
        nextState = 'error';
        lastError = errCode;
        stalledAt = null;
      } else if (generating) {
        if (!generatingStartedAt) {
          generatingStartedAt = now;
          lastProgressAt = now;
        }
        const silentMs = Math.max(0, now - lastProgressAt);
        if (silentMs >= STALL_THRESHOLD_MS) {
          if (nextState !== 'stalled') stateChangedAt = now;
          nextState = 'stalled';
          stalledAt = stalledAt || (lastProgressAt + STALL_THRESHOLD_MS);
        } else {
          if (nextState !== 'generating') stateChangedAt = now;
          nextState = 'generating';
          stalledAt = null;
        }
        lastError = null;
      } else if (isDot && !dotReplyReady && (snap.dotActivity !== false ||
          ['sending', 'generating', 'stalled', 'pending', 'completed'].includes(prev.state))) {
        if (nextState !== 'pending') stateChangedAt = now;
        nextState = 'pending';
        generatingStartedAt = null;
        stalledAt = null;
        lastError = null;
      } else {
        const wasActive = ['sending', 'generating', 'stalled', 'pending'].includes(prev.state);
        if (wasActive && (turnsGrew || (assistantLen > 0 && (prev.state !== 'sending' || progressed)))) {
          if (nextState !== 'completed') stateChangedAt = now;
          nextState = 'completed';
          generatingStartedAt = null;
          stalledAt = null;
          lastError = null;
          lastActivityAt = now;
        } else if (prev.state === 'sending') {
          const waitMs = Math.max(0, now - (prev.stateChangedAt || now));
          if (waitMs >= STALL_THRESHOLD_MS) {
            nextState = 'stalled';
            stateChangedAt = now;
            stalledAt = stalledAt || ((prev.stateChangedAt || now) + STALL_THRESHOLD_MS);
          } else {
            nextState = 'sending';
          }
        } else if (prev.state !== 'completed') {
          if (nextState !== 'idle') stateChangedAt = now;
          nextState = 'idle';
          generatingStartedAt = null;
          stalledAt = null;
          lastError = null;
        }
      }

      return {
        ...prev,
        windowId: tabMeta.windowId ?? prev.windowId,
        provider: provider ?? prev.provider,
        isDot,
        url: url || prev.url,
        state: nextState,
        stateChangedAt,
        lastActivityAt,
        lastProgressAt,
        generatingStartedAt,
        stalledAt,
        lastContentDigest: digest ?? prev.lastContentDigest,
        lastAssistantLength: assistantLen,
        lastAssistantTurns: turns !== null ? turns : prevTurns,
        lastError,
      };
    });
  }

  async function sweepSessionsWatchdog() {
    try {
      const map = await ensureSessionsLoaded();
      const ids = Object.keys(map).map(Number).filter(Number.isInteger);
      if (!ids.length) return;
      const openTabs = await chrome.tabs.query({});
      const openById = new Map(openTabs.map(t => [t.id, t]));
      for (const tabId of ids) {
        const tab = openById.get(tabId);
        if (!tab) {
          await removeSession(tabId);
          continue;
        }
        const rec = map[String(tabId)];
        if (!rec) continue;
        if (['sending', 'generating', 'stalled', 'pending'].includes(rec.state) && C.isSupportedUrl(tab.url || tab.pendingUrl || '') && !tab.discarded) {
          try {
            const snap = await sendToTab(tabId, 'inspect', { last: 1 });
            await observeSessionSnapshot(tabId, snap, { windowId: tab.windowId, url: tab.url || tab.pendingUrl || '' });
          } catch {}
        }
      }
    } catch {}
  }

  async function loadBridgeConfig() {
    try {
      const res = await fetch(chrome.runtime.getURL('bridge-config.json'), { cache: 'no-store' });
      if (!res.ok) return null;
      const cfg = await res.json();
      if (cfg && typeof cfg.host === 'string' && cfg.host.trim().length > 0 && Number.isInteger(cfg.port) && typeof cfg.token === 'string' && cfg.token.length >= 32) {
        bridgeConfig = cfg;
        return cfg;
      }
    } catch {}
    return null;
  }

  async function ensureContentScript(tabId) {
    const tab = await chrome.tabs.get(tabId);
    const url = tab.url || tab.pendingUrl || '';
    if (!C.isSupportedUrl(url)) throw new Error('UNSUPPORTED_AI_TAB: only ChatGPT and Gemini tabs are supported');
    if (tab.autoDiscardable !== false) void setTabNoDiscard(tabId);
    const ping = async () => {
      try {
        const pong = await chrome.tabs.sendMessage(tabId, { type: 'AIH_BRIDGE_PING' });
        return pong?.ok === true && pong.version === C.VERSION;
      } catch { return false; }
    };
    if (await ping()) return true;
    const files = C.isGeminiUrl(url) ? ['core.js', 'gemini.js'] : ['core.js', 'content.js'];
    await chrome.scripting.executeScript({ target: { tabId }, files });
    // Content scripts initialize asynchronously (storage/session restore before listener registration).
    // Do not send the first bridge command until the receiver has actually registered.
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await ping()) return true;
      await sleep(100);
    }
    throw new Error(`CONTENT_SCRIPT_NOT_READY: no ${C.isGeminiUrl(url) ? 'Gemini' : 'ChatGPT'} bridge receiver on tab ${tabId} (${url})`);
  }

  async function sendToTab(tabId, cmd, params = {}) {
    const mutatesUi = ['send', 'send_dot', 'send_draft', 'set_model', 'set_effort', 'ensure_chat_mode', 'ensure_work_mode', 'retry', 'dismiss_wellbeing'].includes(cmd) ||
      (cmd === 'inspect' && params.openMenu === true);
    const deadline = commandDeadline(params);
    checkCommandDeadline(deadline);
    let stopTarget = null;
    const dispatch = async operationDeadline => {
      // Finish content work slightly before the worker response deadline.
      const contentDeadline = operationDeadline - Math.min(100, Math.floor(Math.max(0, operationDeadline - Date.now()) / 10));
      await beforeTabDeadline(contentDeadline, () => ensureContentScript(tabId));
      if (stopTarget) {
        const current = await beforeTabDeadline(contentDeadline, () => chrome.tabs.get(tabId));
        const url = current.url || current.pendingUrl || '';
        const provider = C.isGeminiUrl(url) ? 'gemini' : C.isChatUrl(url) ? 'chatgpt' : null;
        if (provider !== stopTarget.provider) {
          throw Object.assign(new Error('Tab changed provider before stop dispatch'), { code: 'TAB_PROVIDER_CHANGED' });
        }
        if (current.windowId !== stopTarget.windowId) {
          throw Object.assign(new Error('Tab moved to another window before stop dispatch'), { code: 'TAB_WINDOW_CHANGED' });
        }
        if (current.id !== tabId || url !== stopTarget.url || (current.pendingUrl && current.pendingUrl !== url)) {
          throw Object.assign(new Error('Tab changed page before stop dispatch'), { code: 'PAGE_CHANGED' });
        }
      }
      const payload = { type: 'AIH_BRIDGE_CMD', cmd, params: { ...params, deadline: contentDeadline } };
      const res = await beforeTabDeadline(operationDeadline, () => {
        checkCommandDeadline(contentDeadline);
        return chrome.tabs.sendMessage(tabId, payload);
      });
      if (!res) throw new Error('No response from AI tab content script');
      return res;
    };
    if (cmd === 'stop') {
      const tab = await beforeTabDeadline(deadline, () => chrome.tabs.get(tabId));
      const url = tab.url || tab.pendingUrl || '';
      if (!C.isSupportedUrl(url)) throw new Error('UNSUPPORTED_AI_TAB: only ChatGPT and Gemini tabs are supported');
      const provider = C.isGeminiUrl(url) ? 'gemini' : 'chatgpt';
      if (params.provider !== undefined && params.provider !== provider) {
        throw Object.assign(new Error('Stop target does not match the requested provider'), { code: 'TAB_PROVIDER_CHANGED' });
      }
      if (tab.pendingUrl && tab.pendingUrl !== url) {
        throw Object.assign(new Error('Tab is navigating before stop dispatch'), { code: 'PAGE_CHANGED' });
      }
      stopTarget = { url, provider, windowId: tab.windowId };
      // Cancellation must reach the current content epoch before a queued send
      // can click. It needs neither tab activation nor the browser focus lock.
      return dispatch(deadline);
    }
    if (!mutatesUi) return dispatch(deadline);

    const remainingBudget = Math.max(0, deadline - Date.now());
    const workDeadline = deadline - Math.min(500, Math.floor(remainingBudget / 10));
    const initialTab = await beforeTabDeadline(workDeadline, () => chrome.tabs.get(tabId));
    const closeTargetUrl = cmd === 'dismiss_wellbeing' ? params.expectedUrl || initialTab.url || initialTab.pendingUrl || '' : null;
    const needsWindowFocus = C.isGeminiUrl(initialTab.url || initialTab.pendingUrl || '');
    const runUi = async () => {
      let previousActiveTabId = null;
      let previousFocusedWindowId = null;
      let activated = false;
      let focusedWindow = false;
      let focusAcquired = false;
      let tabAcquired = false;
      let focusChanged = false;
      let activeTabChanged = false;
      let expectedRestoreTabId = null;
      let trackingFocus = false;
      let focusRestoreError = null;
      let result;
      let operationError = null;
      const onFocusChanged = windowId => {
        if (windowId === initialTab.windowId) focusAcquired = true;
        else if (focusAcquired) focusChanged = true;
      };
      const onTabActivated = info => {
        if (info.windowId !== initialTab.windowId || info.tabId === expectedRestoreTabId) return;
        if (info.tabId === tabId) tabAcquired = true;
        else if (tabAcquired) activeTabChanged = true;
      };
      try {
        const tab = await beforeTabDeadline(workDeadline, () => chrome.tabs.get(tabId));
        if (closeTargetUrl && ((tab.url || tab.pendingUrl || '') !== closeTargetUrl || (tab.pendingUrl && tab.pendingUrl !== closeTargetUrl))) {
          return { ok: false, code: 'PAGE_CHANGED', error: 'The page changed before the reminder could be closed' };
        }
        if (tab.windowId !== initialTab.windowId) {
          throw Object.assign(new Error('Tab moved to another window before its UI operation'), { code: 'TAB_WINDOW_CHANGED' });
        }
        if (C.isGeminiUrl(tab.url || tab.pendingUrl || '') !== needsWindowFocus) {
          throw Object.assign(new Error('Tab changed provider before its UI operation'), { code: 'TAB_PROVIDER_CHANGED' });
        }
        const activeTabs = await beforeTabDeadline(workDeadline, () => chrome.tabs.query({ windowId: tab.windowId, active: true }));
        previousActiveTabId = activeTabs[0]?.id ?? null;
        if (needsWindowFocus) {
          const previousWindow = await beforeTabDeadline(workDeadline, () => chrome.windows.getLastFocused());
          // A last-focused Chrome window is not necessarily focused now.
          // Do not invent a restore target when another application was in front.
          previousFocusedWindowId = previousWindow.focused ? previousWindow.id : null;
          focusAcquired = previousWindow.focused && previousWindow.id === tab.windowId;
          tabAcquired = tab.active;
          chrome.windows.onFocusChanged.addListener(onFocusChanged);
          chrome.tabs.onActivated.addListener(onTabActivated);
          trackingFocus = true;
        }
        if (!tab.active) {
          activated = true;
          await beforeTabDeadline(workDeadline, () => chrome.tabs.update(tabId, { active: true }));
        }
        if (needsWindowFocus) {
          if (!focusAcquired) {
            focusedWindow = true;
            await beforeTabDeadline(workDeadline, () => chrome.windows.update(tab.windowId, { focused: true }));
          }
          const [currentWindow, currentTab] = await beforeTabDeadline(workDeadline, () => Promise.all([
            chrome.windows.get(tab.windowId),
            chrome.tabs.get(tabId),
          ]));
          if (!currentWindow.focused || !currentTab.active || currentTab.windowId !== tab.windowId || focusChanged || activeTabChanged) {
            throw Object.assign(new Error('Gemini UI window or active tab lost focus before dispatch'), { code: 'UI_FOCUS_UNAVAILABLE' });
          }
          focusAcquired = true;
          tabAcquired = true;
        }
        result = await dispatch(workDeadline);
      } catch (error) {
        operationError = error;
      } finally {
        try {
          // Leave later user focus/tab choices alone, including an away-and-back
          // transition that a final active/focused snapshot would miss.
          if ((!needsWindowFocus || (!focusChanged && !activeTabChanged)) && (activated || focusedWindow)) {
            const [currentTab, currentWindow] = await beforeTabDeadline(deadline, () => Promise.all([
              chrome.tabs.get(tabId),
              needsWindowFocus ? chrome.windows.get(initialTab.windowId) : Promise.resolve(null),
            ]));
            if (currentTab.active && currentTab.windowId === initialTab.windowId &&
                (!needsWindowFocus || (currentWindow.focused && !focusChanged && !activeTabChanged))) {
              let restoredActiveTabId = tabId;
              if (activated && Number.isInteger(previousActiveTabId) && previousActiveTabId !== tabId) {
                const previousTab = await beforeTabDeadline(deadline, () => chrome.tabs.get(previousActiveTabId));
                if (previousTab.windowId === initialTab.windowId && !focusChanged && !activeTabChanged) {
                  expectedRestoreTabId = previousActiveTabId;
                  await beforeTabDeadline(deadline, () => chrome.tabs.update(previousActiveTabId, { active: true }));
                  restoredActiveTabId = previousActiveTabId;
                }
              }
              if (focusedWindow && Number.isInteger(previousFocusedWindowId) && previousFocusedWindowId !== initialTab.windowId &&
                  !focusChanged && !activeTabChanged) {
                const [focused, active] = await beforeTabDeadline(deadline, () => Promise.all([
                  chrome.windows.get(initialTab.windowId),
                  chrome.tabs.get(restoredActiveTabId),
                ]));
                if (focused.focused && active.active && active.windowId === initialTab.windowId && !focusChanged && !activeTabChanged) {
                  await beforeTabDeadline(deadline, () => chrome.windows.update(previousFocusedWindowId, { focused: true }));
                }
              }
            }
          }
        } catch (error) {
          focusRestoreError = error?.message || String(error);
        } finally {
          if (trackingFocus) {
            chrome.windows.onFocusChanged.removeListener(onFocusChanged);
            chrome.tabs.onActivated.removeListener(onTabActivated);
          }
        }
      }
      if (operationError) throw operationError;
      return focusRestoreError ? { ...result, focusRestoreError } : result;
    };
    // Keep same-window tab mutations ordered. Gemini additionally needs the
    // browser-wide focus slot only for this UI command, not reply generation.
    return beforeTabDeadline(deadline, () => withTabSendLock('window:' + initialTab.windowId, () =>
      needsWindowFocus ? withTabSendLock('browser:gemini-focus', runUi) : runUi()
    ));
  }

  async function waitForTabReady(tabId, timeoutMs = 45_000, { expectedDotKey = null, deadline: sharedDeadline = null } = {}) {
    const startedAt = Date.now();
    const deadline = commandDeadline({ deadline: sharedDeadline, timeoutMs });
    let lastInfo = null;
    let lastError = null;
    let attemptedWellbeingClose = false;
    while (Date.now() < deadline) {
      let tab;
      try { tab = await beforeTabDeadline(deadline, () => chrome.tabs.get(tabId)); }
      catch (error) {
        if (isCommandDeadlineError(error)) throw error;
        throw new Error(`Tab ${tabId} was closed`);
      }
      const currentUrl = tab.url || tab.pendingUrl || '';
      if (!expectedDotKey && C.isDotUrl(currentUrl)) {
        return { ok: false, code: 'CROSS_TALK_DOT_URL', isDot: true, url: currentUrl, timedOut: false, error: 'Normal session redirected to a Dot page' };
      }
      if (tab.status === 'complete' && expectedDotKey && C.dotKey(currentUrl) !== expectedDotKey) {
        return { ok: false, code: 'DOT_TARGET_MISMATCH', url: currentUrl, timedOut: false, error: 'Dot tab did not reach the requested conversation' };
      }
      const readyToInspect =
        C.isSupportedUrl(currentUrl) &&
        (tab.status === 'complete' || (C.isGeminiUrl(currentUrl) && Date.now() - startedAt >= 2000));
      if (readyToInspect) {
        try {
          let info = await beforeTabDeadline(deadline, () => sendToTab(tabId, 'inspect', { last: 0, deadline }));
          lastInfo = info;
          const inspectedUrl = info?.url || currentUrl;
          if ((!expectedDotKey && C.isDotUrl(inspectedUrl)) || (expectedDotKey && C.dotKey(inspectedUrl) !== expectedDotKey)) {
            return { ...info, ok: false, code: expectedDotKey ? 'DOT_TARGET_MISMATCH' : 'CROSS_TALK_DOT_URL', error: 'Tab changed conversation during readiness check' };
          }
          if (info?.authRequired || info?.challengeDetected) {
            return { ...info, ok: false, code: info.authRequired ? 'AUTH_REQUIRED' : 'CHALLENGE_DETECTED', error: 'Page requires user attention before it is ready' };
          }
          if (info?.uiBlocked && info.uiBlockReason === 'wellbeing-nudge' && !attemptedWellbeingClose) {
            attemptedWellbeingClose = true;
            const closed = await sendToTab(tabId, 'dismiss_wellbeing', { deadline, expectedUrl: info.url || currentUrl });
            if (!closed?.ok) return { ...info, ...closed, ok: false };
            info = await sendToTab(tabId, 'inspect', { last: 0, deadline });
            lastInfo = info;
          }
          if (info?.uiBlocked) return { ...info, ok: false, code: info.code || 'UI_BLOCKED', error: info.error || 'A dialog is blocking the browser page' };
          if (info?.ok && info.composerReady && (tab.status === 'complete' || !C.isGeminiUrl(currentUrl) || info.pageMode || Date.now() - startedAt >= 5000)) return info;
        } catch (error) {
          if (isCommandDeadlineError(error)) throw error;
          lastError = error?.message || String(error);
        }
      }
      await sleep(Math.min(400, Math.max(0, deadline - Date.now())));
    }
    return { ...lastInfo, ok: false, composerReady: false, timedOut: true, code: lastInfo?.code || 'TAB_NOT_READY', error: lastInfo?.error || lastError || 'Tab composer did not become ready before the timeout' };
  }


  async function ensureChatModeForTab(tabId, params = {}) {
    const deadline = commandDeadline(params);
    const beforeTab = await beforeTabDeadline(deadline, () => chrome.tabs.get(tabId));
    const beforeUrl = beforeTab.url || beforeTab.pendingUrl || '';
    let result;
    try {
      result = await beforeTabDeadline(deadline, () => sendToTab(tabId, 'ensure_chat_mode', { mode: 'chat', recoverDot: params.recoverDot === true, timeoutMs: Math.max(1, deadline - Date.now()), deadline }));
    } catch (error) {
      if (isCommandDeadlineError(error)) throw error;
      const currentTab = await beforeTabDeadline(deadline, () => chrome.tabs.get(tabId));
      const currentUrl = currentTab.url || currentTab.pendingUrl || '';
      // A real new-chat navigation can replace the content-script receiver.
      // Verify its destination instead of repeating the click or navigating home.
      if (params.recoverDot !== true || !C.isDotUrl(beforeUrl) || C.isDotUrl(currentUrl) || !C.isSupportedUrl(currentUrl)) throw error;
      result = { ok: true, switched: true };
    }
    const changed = result?.changed === true || result?.switched === true;
    if (!result?.ok) return { ...result, changed };
    if (result.navigating) {
      return { ...result, ok: false, changed, recoveredFromDot: false, code: 'DOT_RECOVERY_NOT_READY', error: 'Dot recovery must complete through the new chat control' };
    }
    const ready = await waitForTabReady(tabId, Math.max(1, deadline - Date.now()), { deadline });
    const tab = await beforeTabDeadline(deadline, () => chrome.tabs.get(tabId));
    const currentUrl = tab.url || tab.pendingUrl || '';
    const isChatgpt = !C.isGeminiUrl(currentUrl);
    if (!ready?.ok || !ready.composerReady || C.isDotUrl(currentUrl) || (isChatgpt && ready.pageMode !== 'chat')) {
      return { ...result, ...ready, ok: false, changed, recoveredFromDot: false, code: ready?.code || 'CHAT_MODE_NOT_READY', error: ready?.error || 'Tab did not reach a ready normal chat', url: currentUrl };
    }
    return { ...result, ...ready, ok: true, changed, switched: changed, recoveredFromDot: C.isDotUrl(beforeUrl), navigating: false, url: currentUrl };
  }

  async function waitForReply(tabId, { minAssistantTurns, previousReply = '', timeoutMs = 180_000, abortOnStall = false, deadline: sharedDeadline = null } = {}) {
    const started = Date.now();
    const deadline = commandDeadline({ timeoutMs, deadline: sharedDeadline }, 180_000, started);
    let sawGenerating = false;
    let stableText = null;
    let stableHits = 0;
    let lastRead = null;
    let lastSession = null;

    while (Date.now() < deadline) {
      let read;
      try {
        read = await sendToTab(tabId, 'read', { last: 2, deadline });
      } catch (error) {
        if (isCommandDeadlineError(error)) break;
        await sleep(Math.min(800, Math.max(0, deadline - Date.now())));
        continue;
      }
      lastRead = read;
      let sessionView;
      try {
        sessionView = await beforeTabDeadline(deadline, () => observeSessionSnapshot(tabId, read));
        lastSession = sessionView;
      } catch (error) {
        if (isCommandDeadlineError(error)) break;
        throw error;
      }
      if (read?.authRequired || read?.challengeDetected) {
        return { ...read, ok: false, elapsedMs: Date.now() - started, sessionState: sessionView?.state || 'error', stalled: false, stallDurationMs: 0 };
      }
      if (abortOnStall && sessionView?.stalled) {
        return {
          ok: false,
          stalled: true,
          sessionState: 'stalled',
          stallDurationMs: sessionView.stallDurationMs,
          tabId,
          elapsedMs: Date.now() - started,
          generating: Boolean(read?.generating),
          url: read?.url ?? null,
          reply: (read?.messages || []).filter(m => m.role === 'assistant').at(-1)?.text ?? null,
          error: `STALLED_GENERATION: no progress for ${Math.round(sessionView.stallDurationMs / 1000)}s`,
        };
      }
      const dotPending = (read?.isDot === true || C.isDotUrl(read?.url || '')) &&
        (read.dotActivity !== false || read.replyReady !== true);
      if (read?.generating || dotPending) {
        if (read?.generating) sawGenerating = true;
        stableText = null;
        stableHits = 0;
        await sleep(Math.min(700, Math.max(0, deadline - Date.now())));
        continue;
      }
      const latestAssistant = (read?.messages || []).filter(m => m.role === 'assistant').at(-1);
      const countOk = Number.isInteger(minAssistantTurns) ? (read.assistantTurns >= minAssistantTurns) : (read.assistantTurns > 0);
      const changed = !previousReply || (latestAssistant?.text && latestAssistant.text !== previousReply);
      if (countOk && latestAssistant?.text && (sawGenerating || changed || (Date.now() - started > 2500))) {
        if (latestAssistant.text === stableText) {
          stableHits += 1;
          if (stableHits >= 2) {
            return {
              ok: true,
              tabId,
              provider: read.provider || (C.isGeminiUrl(read.url) ? 'gemini' : 'chatgpt'),
              url: read.url,
              conversationId: read.conversationId,
              pageMode: read.pageMode ?? null,
              model: read.model,
              reasoningEffort: read.reasoningEffort,
              uiBlocked: read.uiBlocked === true,
              uiBlockReason: read.uiBlockReason ?? null,
              uiBlockText: read.uiBlockText ?? null,
              userTurns: read.userTurns,
              assistantTurns: read.assistantTurns,
              latestMessageId: read.latestMessageId ?? null,
              latestAssistantMessageId: read.latestAssistantMessageId ?? null,
              reply: latestAssistant.text,
              elapsedMs: Date.now() - started,
            };
          }
        } else {
          stableText = latestAssistant.text;
          stableHits = 1;
        }
      }
      await sleep(Math.min(500, Math.max(0, deadline - Date.now())));
    }
    // Do not start a fresh read after the caller's deadline has elapsed.
    const finalRead = lastRead;
    const finalSession = lastSession;
    return {
      ok: false,
      timedOut: true,
      stalled: Boolean(finalSession?.stalled),
      sessionState: finalSession?.state || null,
      ...(finalSession?.state === 'pending' ? { pending: true } : {}),
      stallDurationMs: finalSession?.stallDurationMs || 0,
      tabId,
      elapsedMs: Date.now() - started,
      generating: finalRead?.generating ?? null,
      uiBlocked: finalRead?.uiBlocked === true,
      uiBlockReason: finalRead?.uiBlockReason ?? null,
      uiBlockText: finalRead?.uiBlockText ?? null,
      url: finalRead?.url ?? null,
      reply: (finalRead?.messages || []).filter(m => m.role === 'assistant').at(-1)?.text ?? null,
      error: `Timed out waiting for reply after ${timeoutMs}ms`,
    };
  }

  async function executeAction(action, params = {}) {
    const requestDeadline = commandDeadline(params, action === 'wait_reply' || (action === 'send_message' && params.wait) ? 180_000 : 45_000);
    checkCommandDeadline(requestDeadline);
    const bg = root.AIHelperBackgroundAPI;
    if (params.provider !== undefined && !['chatgpt', 'gemini'].includes(params.provider)) {
      throw new Error('INVALID_PROVIDER: provider must be chatgpt or gemini');
    }

    if (action === 'list_tabs') {
      const allTabs = await chrome.tabs.query({});
      const targetTabs = allTabs.filter(tab => {
        const url = tab.url || tab.pendingUrl || '';
        if (!params.all && !C.isSupportedUrl(url)) return false;
        return !params.provider || (params.provider === 'gemini' ? C.isGeminiUrl(url) : C.isChatUrl(url));
      });
      const cfg = bg ? await bg.getSettings() : null;
      const results = await Promise.all(targetTabs.map(async tab => {
        const base = {
          windowId: tab.windowId,
          tabId: tab.id,
          active: tab.active,
          status: tab.status,
          discarded: tab.discarded === true,
          autoDiscardable: tab.autoDiscardable !== false,
          isAnchor: isAnchorTab(tab),
          title: tab.title || '',
          url: tab.url || tab.pendingUrl || '',
          provider: C.isGeminiUrl(tab.url || tab.pendingUrl) ? 'gemini' : C.isChatUrl(tab.url || tab.pendingUrl) ? 'chatgpt' : null,
          conversationId: C.conversationId(tab.url || ''),
          isDot: C.isDotUrl(tab.url || tab.pendingUrl || ''),
          dot: C.dotIds(tab.url || tab.pendingUrl || ''),
          aiHelperEnabled: cfg ? C.getPageEnabled(cfg, tab.windowId, tab.url || tab.pendingUrl) : null,
          aiHelperPaused: cfg ? !C.isGeminiUrl(tab.url || tab.pendingUrl) && cfg.executionPaused === true : null,
        };
        if (params.fast || !C.isSupportedUrl(base.url) || tab.discarded) {
          const cached = await getSessionView(tab.id);
          return {
            ...base,
            sessionState: cached?.state ?? null,
            stalled: cached?.stalled ?? false,
            stallDurationMs: cached?.stallDurationMs ?? 0,
          };
        }
        try {
          const dom = await sendToTab(tab.id, 'inspect', { last: 0, deadline: requestDeadline });
          const sess = await observeSessionSnapshot(tab.id, dom, { windowId: tab.windowId, url: base.url, provider: base.provider, isDot: base.isDot });
          return {
            ...base,
            sessionState: sess?.state ?? null,
            stalled: sess?.stalled ?? false,
            stallDurationMs: sess?.stallDurationMs ?? 0,
            conversationId: dom.conversationId ?? base.conversationId,
            composerReady: dom.composerReady,
            authRequired: dom.authRequired,
            challengeDetected: dom.challengeDetected,
            generating: dom.generating,
            draftLength: dom.draftLength,
            draftPreview: dom.draftPreview,
            helperStatus: dom.helperStatus,
            timeoutNotice: dom.timeoutNotice,
            stoppedWithoutReply: dom.stoppedWithoutReply,
            interrupted: dom.interrupted,
            hasRetryButton: dom.hasRetryButton,
            retryLabel: dom.retryLabel,
            lengthLimit: dom.lengthLimit,
            rateLimited: dom.rateLimited,
            rateLimitText: dom.rateLimitText ?? null,
            rateLimitResetTime: dom.rateLimitResetTime ?? null,
            rateLimitResetAt: dom.rateLimitResetAt ?? null,
            cooldownUntil: dom.cooldownUntil ?? null,
            alertText: dom.alertText,
            needsAttention: dom.needsAttention,
            uiBlocked: dom.uiBlocked === true,
            uiBlockReason: dom.uiBlockReason ?? null,
            uiBlockText: dom.uiBlockText ?? null,
            contentDigest: dom.contentDigest,
            lastAssistantLength: dom.lastAssistantLength,
            pageMode: dom.pageMode ?? null,
            model: dom.model,
            reasoningEffort: dom.reasoningEffort,
            totalMessages: dom.totalMessages ?? null,
            latestMessageId: dom.latestMessageId ?? null,
            latestAssistantMessageId: dom.latestAssistantMessageId ?? null,
            userTurns: dom.userTurns,
            assistantTurns: dom.assistantTurns,
            loadError: dom.loadError,
          };
        } catch (err) {
          return { ...base, inspectError: err?.message || String(err) };
        }
      }));
      return {
        extensionVersion: C.VERSION,
        totalTabs: results.length,
        executionPaused: cfg ? cfg.executionPaused === true : null,
        tabs: results,
      };
    }

    if (action === 'ensure_managed_window') {
      const mw = await ensureManagedWindow({
        bounds: params.bounds || null,
        focused: params.focused === true,
        forceRebuild: params.forceRebuild === true,
      });
      return { ok: true, ...mw };
    }

    if (action === 'open_tab') {
      const targetUrl = typeof params.url === 'string' && params.url.trim()
        ? params.url.trim()
        : params.provider === 'gemini' ? 'https://gemini.google.com/app' : 'https://chatgpt.com/';
      const provider = C.isGeminiUrl(targetUrl) ? 'gemini' : C.isChatUrl(targetUrl) ? 'chatgpt' : null;
      if (params.provider && params.provider !== provider) throw new Error('PROVIDER_MISMATCH: URL does not match requested provider');
      if (params.pageMode !== undefined && !['chat', 'work'].includes(params.pageMode)) throw new Error('INVALID_PAGE_MODE: pageMode must be chat or work');
      const operationTimeoutMs = Math.max(1, Number(params.timeoutMs) || 45_000);
      const deadline = Math.min(requestDeadline, Date.now() + operationTimeoutMs);
      const initDeadline = deadline - Math.min(2000, Math.floor(Math.max(0, deadline - Date.now()) / 4));
      checkCommandDeadline(initDeadline);
      let tab;
      let windowId;
      let anchorTabId = null;
      let windowRebuilt = false;
      if (params.window === 'new') {
        const createOpts = {
          url: params.keepAnchor === true ? [ANCHOR_TAB_URL, targetUrl] : targetUrl,
          focused: params.focused === true,
        };
        if (params.bounds) {
          createOpts.left = Math.round(params.bounds.left);
          createOpts.top = Math.round(params.bounds.top);
          createOpts.width = Math.round(params.bounds.width);
          createOpts.height = Math.round(params.bounds.height);
        }
        const win = await chrome.windows.create(createOpts);
        windowId = win.id;
        if (params.keepAnchor === true && Array.isArray(win.tabs) && win.tabs.length >= 2) {
          anchorTabId = win.tabs[0].id;
          try { await chrome.tabs.update(anchorTabId, { pinned: true, autoDiscardable: false }); } catch {}
          tab = win.tabs[1];
        } else {
          tab = win.tabs?.[0];
        }
        if (tab?.id) await setTabNoDiscard(tab.id);
      } else if (Number.isInteger(params.window)) {
        try {
          windowId = params.window;
          tab = await chrome.tabs.create({ windowId, url: targetUrl, active: params.focused === true });
          await setTabNoDiscard(tab.id);
        } catch {
          const opened = await openTabInManagedWindow(targetUrl, { bounds: params.bounds || null, focused: params.focused === true });
          tab = opened.tab;
          windowId = opened.windowId;
          anchorTabId = opened.anchorTabId;
          windowRebuilt = true;
        }
      } else {
        // 'managed', 'current', or omitted -> use auto-rebuilding managed window with pinned anchor tab
        const opened = await openTabInManagedWindow(targetUrl, { bounds: params.bounds || null, focused: params.focused === true });
        tab = opened.tab;
        windowId = opened.windowId;
        anchorTabId = opened.anchorTabId;
        windowRebuilt = opened.windowRebuilt;
      }
      if (!tab) throw new Error('Failed to create tab');
      const createdTabId = tab.id;
      let state = null;
      let modeResult = null;
      const failOpen = async failure => {
        let closedTabId = null;
        let cleanupError = null;
        let failedUrl = state?.url || tab.url || targetUrl;
        try {
          const currentTab = await beforeTabDeadline(deadline, () => chrome.tabs.get(createdTabId));
          failedUrl = currentTab.url || currentTab.pendingUrl || failedUrl;
          if (createdTabId === anchorTabId || isAnchorTab(currentTab)) throw new Error('Refused to close the managed window anchor');
          // Every open_tab branch creates this tab. Never sweep or close a
          // different tab to compensate for a failed initialization.
          await beforeTabDeadline(deadline, () => chrome.tabs.remove(createdTabId));
          closedTabId = createdTabId;
          await beforeTabDeadline(deadline, () => removeSession(createdTabId));
        } catch (error) {
          cleanupError = error?.message || String(error);
        }
        return { ok: false, provider, windowId, tabId: createdTabId, url: failedUrl, state, modeResult, ...failure, ...(closedTabId !== null ? { closedTabId } : {}), ...(cleanupError ? { cleanupError } : {}), ...(anchorTabId ? { anchorTabId } : {}) };
      };
      try {
        if ((params.wait || params.pageMode !== undefined) && C.isSupportedUrl(targetUrl)) {
          const remainingMs = () => {
            const remaining = initDeadline - Date.now();
            if (remaining <= 0) throw Object.assign(new Error('Tab initialization deadline expired'), { code: 'TAB_INIT_TIMEOUT' });
            return remaining;
          };
          const expectedDotKey = C.dotKey(targetUrl);
          const wantsWork = !expectedDotKey && params.pageMode === 'work';
          const wantsChat = !expectedDotKey && !wantsWork && (params.pageMode === 'chat' || params.ensureChatMode === true || (provider === 'chatgpt' && params.ensureChatMode !== false));
          state = await waitForTabReady(tab.id, remainingMs(), { expectedDotKey, deadline: initDeadline });
          if (!state?.ok && provider === 'chatgpt' && !expectedDotKey && params.recoverDot === true && (wantsChat || wantsWork)) {
            const currentTab = await beforeTabDeadline(initDeadline, () => chrome.tabs.get(tab.id));
            if (C.isDotUrl(currentTab.url || currentTab.pendingUrl || '')) {
              modeResult = await ensureChatModeForTab(tab.id, { recoverDot: true, timeoutMs: remainingMs(), deadline: initDeadline });
              if (modeResult?.ok) state = modeResult;
            }
          }
          if (state?.ok && modeResult?.ok !== false && wantsWork) {
            modeResult = await beforeTabDeadline(initDeadline, () => sendToTab(tab.id, 'ensure_work_mode', { mode: 'work', deadline: initDeadline }));
          } else if (!modeResult && state?.ok && wantsChat) {
            if (provider === 'gemini' && state.pageMode === 'chat') {
              modeResult = { ok: true, provider: 'gemini', changed: false, mode: 'chat', pageMode: 'chat' };
            } else {
              modeResult = await ensureChatModeForTab(tab.id, { recoverDot: params.recoverDot === true || provider === 'chatgpt', timeoutMs: remainingMs(), deadline: initDeadline });
            }
          }
          if (modeResult?.ok) {
            state = await waitForTabReady(tab.id, remainingMs(), { expectedDotKey, deadline: initDeadline });
            if (state?.ok && ((wantsChat && state.pageMode !== 'chat') || (wantsWork && state.pageMode !== 'work'))) {
              state = { ...state, ok: false, code: 'PAGE_MODE_MISMATCH', error: 'Tab did not retain the requested page mode after initialization' };
            }
          }
          if (state?.ok === false || modeResult?.ok === false) {
            return await failOpen({ code: modeResult?.code || state?.code || 'BROWSER_TAB_INIT_FAILED', error: modeResult?.error || state?.error || 'Browser tab initialization failed' });
          }
        }
        tab = await beforeTabDeadline(initDeadline, () => chrome.tabs.get(createdTabId));
        windowId = tab.windowId;
        const session = await beforeTabDeadline(initDeadline, () => initSessionForTab({ id: tab.id, windowId, url: state?.url || tab.url || targetUrl }));
        return { ok: true, provider, windowId, tabId: tab.id, url: state?.url || tab.url || targetUrl, autoDiscardable: false, sessionState: session?.state || 'idle', stalled: false, stallDurationMs: 0, ...(anchorTabId ? { anchorTabId } : {}), ...(windowRebuilt ? { windowRebuilt: true } : {}), state, modeResult };
      } catch (error) {
        return await failOpen({ code: error?.code || 'BROWSER_TAB_INIT_FAILED', error: error?.message || String(error) });
      }
    }

    if (action === 'inspect_tab') {
      const tab = await chrome.tabs.get(params.tabId);
      const dom = await sendToTab(params.tabId, 'inspect', {
        last: params.last ?? 3,
        openMenu: Boolean(params.openMenu),
        debug: params.debug === true,
        deadline: requestDeadline,
      });
      const prov = C.isGeminiUrl(tab.url || tab.pendingUrl) ? 'gemini' : 'chatgpt';
      const session = await observeSessionSnapshot(tab.id, dom, { windowId: tab.windowId, url: tab.url || tab.pendingUrl || '', provider: prov });
      return { windowId: tab.windowId, tabId: tab.id, title: tab.title, provider: prov, ...dom, sessionState: session?.state ?? null, stalled: session?.stalled ?? false, stallDurationMs: session?.stallDurationMs ?? 0, session };
    }

    if (action === 'set_effort') {
      return await sendToTab(params.tabId, 'set_effort', { effort: params.effort, deadline: requestDeadline });
    }

    if (action === 'set_model') {
      return await sendToTab(params.tabId, 'set_model', { model: params.model, deadline: requestDeadline });
    }

    if (action === 'ensure_chat_mode') {
      return await ensureChatModeForTab(params.tabId, { recoverDot: params.recoverDot === true, deadline: requestDeadline });
    }

    if (action === 'ensure_work_mode') {
      return await sendToTab(params.tabId, 'ensure_work_mode', { mode: 'work', deadline: requestDeadline });
    }

    if (action === 'navigate_tab') {
      const tabId = params.tabId;
      const targetUrl = typeof params.url === 'string' ? params.url.trim() : '';
      if (!targetUrl || !C.isSupportedUrl(targetUrl)) throw new Error(`UNSUPPORTED_AI_TAB: ${targetUrl}`);
      await beforeTabDeadline(requestDeadline, () => chrome.tabs.update(tabId, { url: targetUrl, active: true }));
      const state = await waitForTabReady(tabId, Math.min(params.timeoutMs || 30_000, 35_000), { deadline: requestDeadline });
      return { ok: state?.ok !== false, tabId, url: state?.url || targetUrl, state };
    }

    if (action === 'set_mode') {
      if (!['chat', 'work'].includes(params.mode)) throw new Error('INVALID_PAGE_MODE: mode must be chat or work');
      return params.mode === 'work'
        ? await sendToTab(params.tabId, 'ensure_work_mode', { mode: 'work', deadline: requestDeadline })
        : await ensureChatModeForTab(params.tabId, { recoverDot: params.recoverDot === true, deadline: requestDeadline });
    }

    if (action === 'send_message') {
      const tabId = params.tabId;
      const tab = await chrome.tabs.get(tabId);
      const url = tab.url || tab.pendingUrl || '';
      if (!C.isSupportedUrl(url)) throw new Error('UNSUPPORTED_AI_TAB: only ChatGPT and Gemini tabs are supported');
      const provider = C.isGeminiUrl(url) ? 'gemini' : 'chatgpt';
      if (params.provider && params.provider !== provider) throw new Error('PROVIDER_MISMATCH: tab does not match requested provider');
      if (!tab.active) {
        try { await chrome.tabs.update(tabId, { active: true }); } catch {}
      }
      if (params.pageMode !== undefined && !['chat', 'work'].includes(params.pageMode)) throw new Error('INVALID_PAGE_MODE: pageMode must be chat or work');
      let continuationGuard = null;
      if (params.continuationGuard !== undefined) {
        const guard = params.continuationGuard;
        if (provider !== 'gemini' || !guard || typeof guard !== 'object' || Array.isArray(guard) ||
            !['pageKey', 'sourceAssistantId', 'token'].every(key => typeof guard[key] === 'string' && guard[key].trim()) ||
            !(guard.toolTask === null || (typeof guard.toolTask === 'string' && guard.toolTask.trim())) ||
            params.text !== '继续') {
          throw new Error('CONTINUATION_REQUEST_INVALID: invalid Gemini continuation request');
        }
        continuationGuard = guard;
      }
      let agentTimerGuard = null;
      if (params.agentTimerGuard !== undefined) {
        const guard = params.agentTimerGuard;
        if (provider !== 'gemini' || !C.isGeminiAgentUrl(url) || continuationGuard ||
            !guard || typeof guard !== 'object' || Array.isArray(guard) ||
            !['pageKey', 'signature', 'token'].every(key => typeof guard[key] === 'string' && guard[key].trim()) ||
            C.pageKey(url) !== guard.pageKey || !Number.isSafeInteger(guard.epoch) || guard.epoch < 0 ||
            typeof params.text !== 'string' || !params.text.trim()) {
          throw new Error('AGENT_TIMER_REQUEST_INVALID: invalid Gemini Agent timer request');
        }
        agentTimerGuard = guard;
      }
      const automaticSend = Boolean(continuationGuard || agentTimerGuard);
      let modeResult = null;
      let modelResult = null;
      let effortResult = null;
      if (provider === 'gemini' && !automaticSend) {
        const ui = await sendToTab(tabId, 'read', { last: 0, deadline: requestDeadline });
        if (ui?.uiBlocked) {
          if (ui.uiBlockReason !== 'wellbeing-nudge') return { ...ui, ok: false, tabId, code: ui.code || 'UI_BLOCKED', error: ui.error || 'A dialog is blocking the browser page' };
          const closed = await sendToTab(tabId, 'dismiss_wellbeing', { deadline: requestDeadline, expectedUrl: ui.url || url });
          if (!closed?.ok) return { ...closed, ok: false, provider, tabId };
        }
      }
      if (!automaticSend && params.pageMode === 'work') {
        modeResult = await sendToTab(tabId, 'ensure_work_mode', { mode: 'work', deadline: requestDeadline });
        if (!modeResult?.ok) {
          return {
            ok: false,
            provider,
            code: modeResult?.code || 'WORK_MODE_SWITCH_FAILED',
            tabId,
            modeResult,
            error: modeResult?.error || 'AI tab could not switch to Work mode; send aborted',
          };
        }
      } else if (!automaticSend && (params.pageMode === 'chat' || params.ensureChatMode === true || (provider === 'chatgpt' && params.ensureChatMode !== false))) {
        modeResult = await ensureChatModeForTab(tabId, { recoverDot: provider === 'chatgpt' || params.recoverDot === true, deadline: requestDeadline });
        if (!modeResult?.ok) {
          return {
            ok: false,
            provider,
            code: modeResult?.code || 'WORK_MODE_ACTIVE',
            tabId,
            modeResult,
            error: modeResult?.error || 'AI tab is not in Chat mode; send aborted',
          };
        }
      }
      if (!automaticSend && params.model) {
        modelResult = await sendToTab(tabId, 'set_model', { model: params.model, deadline: requestDeadline });
        if (!modelResult?.ok || modelResult.matched === false) {
          return {
            ok: false,
            provider,
            code: modelResult?.code || 'MODEL_MISMATCH',
            tabId,
            modeResult,
            modelResult,
            error: modelResult?.error || `Requested model "${params.model}" was not selected; send aborted`,
          };
        }
      }
      if (!automaticSend && params.effort) {
        effortResult = await sendToTab(tabId, 'set_effort', { effort: params.effort, deadline: requestDeadline });
        if ((!effortResult?.ok || effortResult?.matched === false) && !isCommandDeadlineError(effortResult)) {
          await beforeTabDeadline(requestDeadline, () => sleep(350));
          checkCommandDeadline(requestDeadline);
          effortResult = await sendToTab(tabId, 'set_effort', { effort: params.effort, deadline: requestDeadline });
        }
        if (!effortResult?.ok || effortResult?.matched === false) {
          return {
            ok: false,
            provider,
            code: effortResult?.code || 'EFFORT_MISMATCH',
            tabId,
            modeResult,
            modelResult,
            effortResult,
            error: effortResult?.error || `Requested effort "${params.effort}" did not match actual control "${effortResult?.reasoningControl?.label || effortResult?.reasoningEffort || 'unknown'}"; send aborted to prevent wrong tier`,
          };
        }
      }
      const pre = await sendToTab(tabId, 'read', { last: 1, deadline: requestDeadline });
      if (pre?.authRequired || pre?.challengeDetected) {
        return { ok: false, provider, tabId, modeResult, authRequired: pre.authRequired, challengeDetected: pre.challengeDetected, error: pre.authRequired ? 'AUTH_REQUIRED' : 'CHALLENGE_DETECTED' };
      }
      const prevAssistantTurns = pre?.assistantTurns || 0;
      const prevReply = (pre?.messages || []).filter(m => m.role === 'assistant').at(-1)?.text || '';

      await beforeTabDeadline(requestDeadline, () => markSessionSending(tab, { provider, isDot: C.isDotUrl(url), prevAssistantTurns }));
      checkCommandDeadline(requestDeadline);
      const sent = await sendToTab(tabId, 'send', {
        text: params.text,
        appendRule: Boolean(params.appendRule),
        clearDraft: params.clearDraft === true,
        deadline: requestDeadline,
        ...(Array.isArray(params.attachments) && params.attachments.length ? { attachments: params.attachments } : {}),
        ...(continuationGuard ? { continuationGuard } : {}),
        ...(agentTimerGuard ? { agentTimerGuard } : {}),
      });
      const session = await markSessionSendResult(tabId, sent);
      if (!sent?.ok) {
        return { ...sent, provider, tabId, modeResult, modelResult, effortResult, sessionState: session?.state || 'error', stalled: false, stallDurationMs: 0 };
      }
      if (!params.wait) {
        return { ...sent, provider, tabId, modeResult, modelResult, effortResult, sessionState: session?.state || 'generating', stalled: false, stallDurationMs: 0 };
      }
      const reply = await waitForReply(tabId, {
        minAssistantTurns: prevAssistantTurns + 1,
        previousReply: prevReply,
        timeoutMs: params.timeoutMs || 180_000,
        abortOnStall: params.abortOnStall === true,
        deadline: requestDeadline,
      });
      return { ...reply, provider, sent, modeResult, modelResult, effortResult };
    }

    if (action === 'read_messages') {
      const tab = await chrome.tabs.get(params.tabId);
      const data = await sendToTab(params.tabId, 'read', {
        last: params.last ?? (params.sinceMessageId ? 50 : 3),
        sinceMessageId: params.sinceMessageId || null,
        deadline: requestDeadline,
      });
      const prov = C.isGeminiUrl(tab.url || tab.pendingUrl) ? 'gemini' : 'chatgpt';
      const session = await observeSessionSnapshot(tab.id, data, { windowId: tab.windowId, url: tab.url || tab.pendingUrl || '', provider: prov });
      return { windowId: tab.windowId, tabId: tab.id, title: tab.title, provider: prov, ...data, sessionState: session?.state ?? null, stalled: session?.stalled ?? false, stallDurationMs: session?.stallDurationMs ?? 0, session };
    }

    if (action === 'dot_reload') {
      const tab = await resolveDotTab(params);
      await beforeTabDeadline(requestDeadline, () => chrome.tabs.reload(tab.id));
      await beforeTabDeadline(requestDeadline, () => setTabNoDiscard(tab.id));
      globalThis.__pabDotReloadAt = globalThis.__pabDotReloadAt || new Map();
      globalThis.__pabDotReloadAt.set(tab.id, Date.now());
      const state = params.wait === false ? null : await waitForTabReady(tab.id, params.timeoutMs || 45_000, { expectedDotKey: C.dotKey(tab.url || tab.pendingUrl || ''), deadline: requestDeadline });
      return { ok: state?.ok !== false, reloaded: true, windowId: tab.windowId, tabId: tab.id, url: state?.url || tab.url, state };
    }

    if (action === 'dot_ensure') {
      const targetUrl = typeof params.url === 'string' ? params.url.trim() : '';
      const targetKey = C.dotKey(targetUrl);
      if (!targetKey) throw new Error(`INVALID_DOT_URL: ${targetUrl}`);
      const allTabs = await beforeTabDeadline(requestDeadline, () => chrome.tabs.query({}));
      const existing = allTabs.find(t => C.dotKey(t.url || t.pendingUrl || '') === targetKey);
      if (existing) {
        globalThis.__pabDotReloadAt = globalThis.__pabDotReloadAt || new Map();
        const lastReload = globalThis.__pabDotReloadAt.get(existing.id) || 0;
        const staleIdle = params.forceReload === true || (lastReload > 0 && Date.now() - lastReload >= 6 * 60 * 60 * 1000);
        let didReload = false;
        if (existing.discarded || staleIdle) {
          const curSess = (await ensureSessionsLoaded())[String(existing.id)];
          const isBusy = curSess && ['generating', 'sending'].includes(curSess.state);
          if (existing.discarded || !isBusy) {
            await beforeTabDeadline(requestDeadline, () => chrome.tabs.reload(existing.id));
            globalThis.__pabDotReloadAt.set(existing.id, Date.now());
            didReload = true;
          }
        } else if (!lastReload) {
          globalThis.__pabDotReloadAt.set(existing.id, Date.now());
        }
        await beforeTabDeadline(requestDeadline, () => setTabNoDiscard(existing.id));
        await beforeTabDeadline(requestDeadline, () => initSessionForTab(existing, { preserveActive: true }));
        let state = null;
        if (params.wait !== false) {
          try {
            state = await waitForTabReady(existing.id, Math.min(params.timeoutMs || 45_000, didReload ? 45_000 : 20_000), { expectedDotKey: targetKey, deadline: requestDeadline });
          } catch (firstErr) {
            if (!didReload && Date.now() + 8_000 < requestDeadline) {
              await chrome.tabs.reload(existing.id).catch(() => {});
              globalThis.__pabDotReloadAt.set(existing.id, Date.now());
              state = await waitForTabReady(existing.id, Math.max(5_000, requestDeadline - Date.now()), { expectedDotKey: targetKey, deadline: requestDeadline });
            } else {
              throw firstErr;
            }
          }
        }
        return {
          ok: state?.ok !== false,
          reused: true,
          windowId: existing.windowId,
          tabId: existing.id,
          url: state?.url || existing.url || targetUrl,
          dot: C.dotIds(state?.url || existing.url || targetUrl),
          ...(state?.code ? { code: state.code } : {}),
          ...(state?.error ? { error: state.error } : {}),
          state,
        };
      }
      const opened = await executeAction('open_tab', {
        url: targetUrl,
        window: params.window || 'new',
        bounds: params.bounds,
        focused: params.focused === true,
        wait: params.wait !== false,
        ensureChatMode: false,
        timeoutMs: params.timeoutMs || 45_000,
        deadline: requestDeadline,
      });
      return {
        ...opened,
        ok: opened.ok !== false && opened.state?.ok !== false,
        reused: false,
        dot: C.dotIds(opened.url || targetUrl),
      };
    }

    if (action === 'dot_poll') {
      const tab = await resolveDotTab(params);
      const data = await sendToTab(tab.id, 'read', {
        last: params.last ?? (params.sinceMessageId ? 50 : 10),
        sinceMessageId: params.sinceMessageId || null,
        deadline: requestDeadline,
      });
      const session = await observeSessionSnapshot(tab.id, data, { windowId: tab.windowId, url: tab.url || tab.pendingUrl || '', provider: 'chatgpt', isDot: true });
      return { windowId: tab.windowId, tabId: tab.id, title: tab.title, ...data, sessionState: session?.state ?? null, stalled: session?.stalled ?? false, stallDurationMs: session?.stallDurationMs ?? 0, session };
    }

    if (action === 'dot_send') {
      if (Array.isArray(params.attachments) && params.attachments.length) {
        return { ok: false, code: 'ATTACHMENT_UNSUPPORTED', error: 'Dot surface does not accept image attachments' };
      }
      const tab = await resolveDotTab(params);
      if (!tab.active) {
        try { await chrome.tabs.update(tab.id, { active: true }); } catch {}
      }
      return await beforeTabDeadline(requestDeadline, () => withTabSendLock(tab.id, async () => {
        await beforeTabDeadline(requestDeadline, () => markSessionSending(tab, { provider: 'chatgpt', isDot: true }));
        checkCommandDeadline(requestDeadline);
        const sent = await sendToTab(tab.id, 'send_dot', { text: params.text, clearDraft: params.clearDraft !== false, deadline: requestDeadline });
        const session = await markSessionSendResult(tab.id, sent);
        return { windowId: tab.windowId, tabId: tab.id, title: tab.title, ...sent, sessionState: session?.state || (sent?.ok ? 'generating' : 'error'), stalled: false, stallDurationMs: 0 };
      }));
    }

    if (action === 'wait_reply') {
      return await waitForReply(params.tabId, {
        minAssistantTurns: params.minAssistantTurns,
        timeoutMs: params.timeoutMs || 180_000,
        deadline: requestDeadline,
      });
    }

    if (action === 'dismiss_wellbeing') {
      const tab = await chrome.tabs.get(params.tabId);
      if (!C.isGeminiUrl(tab.url || tab.pendingUrl || '')) return { ok: false, code: 'PROVIDER_MISMATCH', error: 'Wellbeing reminders are only handled on Gemini pages' };
      return await sendToTab(params.tabId, 'dismiss_wellbeing', { deadline: requestDeadline, expectedUrl: params.expectedUrl || tab.url || tab.pendingUrl });
    }

    if (action === 'stop_generation') {
      return await sendToTab(params.tabId, 'stop', {
        deadline: requestDeadline,
        ...(params.provider !== undefined ? { provider: params.provider } : {}),
      });
    }

    if (action === 'retry_tab') {
      return await sendToTab(params.tabId, 'retry', { deadline: requestDeadline });
    }

    if (action === 'send_draft') {
      return await sendToTab(params.tabId, 'send_draft', { deadline: requestDeadline });
    }

    if (action === 'helper_control') {
      if (!bg) throw new Error('Background API unavailable');
      return await bg.helperControl(params);
    }

    if (action === 'close_target') {
      const storedSettings = C.normalizeSettings((await chrome.storage.local.get(C.SETTINGS_KEY))[C.SETTINGS_KEY]);
      if (!storedSettings.autoCloseTabsEnabled && params.force !== true) {
        throw new Error('REFUSE_CLOSE_DISABLED: 自动关闭标签页已在插件中全局关闭');
      }
      const forceDot = params.forceDot === true;
      const forceAnchor = params.forceAnchor === true;
      if (Number.isInteger(params.tabId)) {
        const tab = await chrome.tabs.get(params.tabId);
        if (!forceAnchor && isAnchorTab(tab)) {
          throw new Error(`REFUSE_CLOSE_ANCHOR: tab ${params.tabId} is the managed window anchor tab. Pass forceAnchor: true to override.`);
        }
        if (!forceDot && C.isDotUrl(tab.url || tab.pendingUrl || '')) {
          throw new Error(`REFUSE_CLOSE_DOT: tab ${params.tabId} is a persistent Dot tab (${C.dotKey(tab.url || tab.pendingUrl)}). Pass --force-dot to override.`);
        }
        const saved = await loadManagedWindowState();
        if (saved?.windowId && tab.windowId === saved.windowId) {
          const anchorTabId = await ensureAnchorTab(saved.windowId).catch(() => null);
          if (anchorTabId) await saveManagedWindowState({ windowId: saved.windowId, anchorTabId });
        }
        await chrome.tabs.remove(params.tabId);
        await removeSession(params.tabId);
        return { ok: true, closedTabId: params.tabId };
      }
      if (Number.isInteger(params.windowId)) {
        if (!forceDot) {
          const tabs = await chrome.tabs.query({ windowId: params.windowId });
          const dotTab = tabs.find(t => C.isDotUrl(t.url || t.pendingUrl || ''));
          if (dotTab) {
            throw new Error(`REFUSE_CLOSE_DOT: window ${params.windowId} contains persistent Dot tab ${dotTab.id} (${C.dotKey(dotTab.url || dotTab.pendingUrl)}). Pass --force-dot to override.`);
          }
        }
        await chrome.windows.remove(params.windowId);
        return { ok: true, closedWindowId: params.windowId };
      }
      throw new Error('Either tabId or windowId is required');
    }

    if (action === 'get_sessions') {
      if (params.prune !== false) await sweepSessionsWatchdog();
      const map = await ensureSessionsLoaded();
      if (Number.isInteger(params.tabId)) {
        const one = map[String(params.tabId)] ? computeSessionView(map[String(params.tabId)]) : null;
        return { ok: true, stallThresholdMs: STALL_THRESHOLD_MS, session: one };
      }
      const sessions = Object.values(map).map(r => computeSessionView(r));
      return { ok: true, stallThresholdMs: STALL_THRESHOLD_MS, total: sessions.length, stalledCount: sessions.filter(s => s.stalled).length, sessions };
    }

    if (action === 'reload_extension') {
      setTimeout(() => {
        try { chrome.runtime.reload(); } catch (_) {}
      }, 150);
      return { ok: true, reloading: true, version: C.VERSION };
    }

    throw new Error(`Unknown bridge action: ${action}`);
  }

  async function postResult(cfg, payload) {
    await fetch(`http://${cfg.host}:${cfg.port}/ext/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': cfg.token,
      },
      body: JSON.stringify(payload),
    });
  }

  async function handleCommand(cfg, cmd) {
    try {
      const data = await executeAction(cmd.action, cmd.params || {});
      await postResult(cfg, { id: cmd.id, ok: true, data });
    } catch (err) {
      await postResult(cfg, { id: cmd.id, ok: false, error: err?.message || String(err) }).catch(() => {});
    }
  }

  async function pollLoop() {
    if (polling) return;
    polling = true;
    try {
      const cfg = bridgeConfig || await loadBridgeConfig();
      if (!cfg) return;
      while (polling) {
        pollController = new AbortController();
        const url = `http://${cfg.host}:${cfg.port}/ext/poll?extId=${encodeURIComponent(chrome.runtime.id)}&version=${encodeURIComponent(C.VERSION)}`;
        let res;
        try {
          res = await fetch(url, {
            method: 'GET',
            headers: { 'X-Bridge-Token': cfg.token },
            cache: 'no-store',
            signal: pollController.signal,
          });
        } catch {
          // Local bridge server offline or restarted — silent backoff, never interfere with AI 辅助
          await sleep(4000);
          continue;
        } finally {
          pollController = null;
        }
        if (!res.ok) {
          if (res.status === 401) {
            bridgeConfig = null;
            await loadBridgeConfig();
          }
          await sleep(4000);
          continue;
        }
        let body;
        try { body = await res.json(); } catch { await sleep(1000); continue; }
        if (body?.superseded) {
          return;
        }
        const commands = Array.isArray(body?.commands) ? body.commands : [];
        for (const cmd of commands) {
          void handleCommand(cfg, cmd);
        }
      }
    } finally {
      polling = false;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => kick(), 3000);
    }
  }

  function kick() {
    if (!polling) void pollLoop();
  }

  chrome.windows.onRemoved.addListener(removedWindowId => {
    if (managedWindowState?.windowId === removedWindowId) {
      void saveManagedWindowState(null);
    }
  });

  chrome.tabs.onRemoved.addListener((removedTabId, removeInfo) => {
    void removeSession(removedTabId);
    if (removeInfo?.isWindowClosing) return;
    if (managedWindowState?.anchorTabId === removedTabId && Number.isInteger(managedWindowState.windowId)) {
      const winId = managedWindowState.windowId;
      void withManagedWindowLock(async () => {
        try {
          const win = await chrome.windows.get(winId, { populate: true });
          if (win && win.type === 'normal') {
            const anchorTabId = await ensureAnchorTab(winId, win.tabs);
            await saveManagedWindowState({ windowId: winId, anchorTabId });
          }
        } catch {
          await saveManagedWindowState(null);
        }
      });
    }
  });

  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ALARM_NAME || alarm.name === 'ai-helper-v2-heartbeat') {
      kick();
      void protectAllAiTabsNoDiscard();
      void sweepSessionsWatchdog();
    }
  });
  void protectAllAiTabsNoDiscard();

  root.AIHelperBridge = { kick, executeAction, ensureManagedWindow, protectAllAiTabsNoDiscard, sweepSessionsWatchdog };
})(globalThis);
