(function (root) {
  'use strict';

  const C = root.AIHelperCore;
  const ALARM_NAME = 'ai-helper-bridge-watchdog';
  let bridgeConfig = null;
  let polling = false;
  let pollController = null;
  let retryTimer = null;

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function loadBridgeConfig() {
    try {
      const res = await fetch(chrome.runtime.getURL('bridge-config.json'), { cache: 'no-store' });
      if (!res.ok) return null;
      const cfg = await res.json();
      if (cfg && cfg.host === '127.0.0.1' && Number.isInteger(cfg.port) && typeof cfg.token === 'string' && cfg.token.length >= 32) {
        bridgeConfig = cfg;
        return cfg;
      }
    } catch {}
    return null;
  }

  async function ensureContentScript(tabId) {
    try {
      const pong = await chrome.tabs.sendMessage(tabId, { type: 'AIH_BRIDGE_PING' });
      if (pong?.ok && pong.version === C.VERSION) return true;
    } catch {}
    await chrome.scripting.executeScript({ target: { tabId }, files: ['core.js', 'content.js'] });
    return true;
  }

  async function sendToTab(tabId, cmd, params = {}) {
    await ensureContentScript(tabId);
    const res = await chrome.tabs.sendMessage(tabId, { type: 'AIH_BRIDGE_CMD', cmd, params });
    if (!res) throw new Error('No response from ChatGPT tab content script');
    return res;
  }

  async function waitForTabReady(tabId, timeoutMs = 45_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let tab;
      try { tab = await chrome.tabs.get(tabId); } catch { throw new Error(`Tab ${tabId} was closed`); }
      if (tab.status === 'complete' && C.isChatUrl(tab.url)) {
        try {
          const info = await sendToTab(tabId, 'inspect', { last: 0 });
          if (info?.ok && (info.composerReady || info.authRequired || info.challengeDetected)) {
            return info;
          }
        } catch {}
      }
      await sleep(400);
    }
    const info = await sendToTab(tabId, 'inspect', { last: 0 }).catch(() => null);
    return info || { ok: false, composerReady: false, timedOut: true };
  }

  async function waitForReply(tabId, { minAssistantTurns, previousReply = '', timeoutMs = 180_000 } = {}) {
    const started = Date.now();
    const deadline = started + timeoutMs;
    let sawGenerating = false;
    let stableText = null;
    let stableHits = 0;

    while (Date.now() < deadline) {
      let read;
      try {
        read = await sendToTab(tabId, 'read', { last: 2 });
      } catch {
        await sleep(800);
        continue;
      }
      if (read?.authRequired || read?.challengeDetected) {
        return { ...read, ok: false, elapsedMs: Date.now() - started };
      }
      if (read?.generating) {
        sawGenerating = true;
        stableText = null;
        stableHits = 0;
        await sleep(700);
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
              url: read.url,
              conversationId: read.conversationId,
              model: read.model,
              reasoningEffort: read.reasoningEffort,
              userTurns: read.userTurns,
              assistantTurns: read.assistantTurns,
              reply: latestAssistant.text,
              elapsedMs: Date.now() - started,
            };
          }
        } else {
          stableText = latestAssistant.text;
          stableHits = 1;
        }
      }
      await sleep(500);
    }
    const finalRead = await sendToTab(tabId, 'read', { last: 2 }).catch(() => null);
    return {
      ok: false,
      timedOut: true,
      tabId,
      elapsedMs: Date.now() - started,
      generating: finalRead?.generating ?? null,
      url: finalRead?.url ?? null,
      reply: (finalRead?.messages || []).filter(m => m.role === 'assistant').at(-1)?.text ?? null,
      error: `Timed out waiting for reply after ${timeoutMs}ms`,
    };
  }

  async function executeAction(action, params = {}) {
    const bg = root.AIHelperBackgroundAPI;

    if (action === 'list_tabs') {
      const allTabs = await chrome.tabs.query({});
      const targetTabs = params.all ? allTabs : allTabs.filter(tab => C.isChatUrl(tab.url || tab.pendingUrl));
      const cfg = bg ? await bg.getSettings() : null;
      const results = await Promise.all(targetTabs.map(async tab => {
        const base = {
          windowId: tab.windowId,
          tabId: tab.id,
          active: tab.active,
          status: tab.status,
          discarded: tab.discarded === true,
          title: tab.title || '',
          url: tab.url || tab.pendingUrl || '',
          conversationId: C.conversationId(tab.url || ''),
          aiHelperEnabled: cfg ? C.getEffectiveEnabled(cfg, tab.windowId) : null,
          aiHelperPaused: cfg ? cfg.executionPaused === true : null,
        };
        if (params.fast || !C.isChatUrl(base.url) || tab.discarded) return base;
        try {
          const dom = await sendToTab(tab.id, 'inspect', { last: 0 });
          return {
            ...base,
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
            contentDigest: dom.contentDigest,
            lastAssistantLength: dom.lastAssistantLength,
            pageMode: dom.pageMode ?? null,
            model: dom.model,
            reasoningEffort: dom.reasoningEffort,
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

    if (action === 'open_tab') {
      const targetUrl = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : 'https://chatgpt.com/';
      let tab;
      let windowId;
      if (params.window === 'new' || !params.window) {
        const createOpts = { url: targetUrl, focused: params.focused === true };
        if (params.bounds) {
          createOpts.left = Math.round(params.bounds.left);
          createOpts.top = Math.round(params.bounds.top);
          createOpts.width = Math.round(params.bounds.width);
          createOpts.height = Math.round(params.bounds.height);
        }
        const win = await chrome.windows.create(createOpts);
        windowId = win.id;
        tab = win.tabs?.[0];
      } else if (Number.isInteger(params.window)) {
        windowId = params.window;
        tab = await chrome.tabs.create({ windowId, url: targetUrl, active: params.focused === true });
      } else {
        tab = await chrome.tabs.create({ url: targetUrl, active: params.focused === true });
        windowId = tab.windowId;
      }
      if (!tab) throw new Error('Failed to create tab');
      let state = null;
      let modeResult = null;
      if (params.wait && C.isChatUrl(targetUrl)) {
        state = await waitForTabReady(tab.id, params.timeoutMs || 45_000);
        if (params.ensureChatMode !== false) {
          try {
            modeResult = await sendToTab(tab.id, 'ensure_chat_mode', {});
          } catch {}
        }
      }
      return { windowId, tabId: tab.id, url: tab.url || targetUrl, state, modeResult };
    }

    if (action === 'inspect_tab') {
      const tab = await chrome.tabs.get(params.tabId);
      const dom = await sendToTab(params.tabId, 'inspect', {
        last: params.last ?? 3,
        openMenu: Boolean(params.openMenu),
      });
      return { windowId: tab.windowId, tabId: tab.id, title: tab.title, ...dom };
    }

    if (action === 'set_effort') {
      return await sendToTab(params.tabId, 'set_effort', { effort: params.effort });
    }

    if (action === 'set_model') {
      return await sendToTab(params.tabId, 'set_model', { model: params.model });
    }

    if (action === 'ensure_chat_mode') {
      return await sendToTab(params.tabId, 'ensure_chat_mode', {});
    }

    if (action === 'send_message') {
      const tabId = params.tabId;
      let modeResult = null;
      let modelResult = null;
      let effortResult = null;
      if (params.ensureChatMode !== false) {
        modeResult = await sendToTab(tabId, 'ensure_chat_mode', {});
        if (!modeResult?.ok) {
          return {
            ok: false,
            code: modeResult?.code || 'WORK_MODE_ACTIVE',
            tabId,
            modeResult,
            error: modeResult?.error || 'ChatGPT tab is not in Chat mode; send aborted',
          };
        }
      }
      if (params.model) {
        modelResult = await sendToTab(tabId, 'set_model', { model: params.model });
      }
      if (params.effort) {
        effortResult = await sendToTab(tabId, 'set_effort', { effort: params.effort });
        if (!effortResult?.ok || effortResult?.matched === false) {
          await sleep(350);
          effortResult = await sendToTab(tabId, 'set_effort', { effort: params.effort });
        }
        if (!effortResult?.ok || effortResult?.matched === false) {
          return {
            ok: false,
            code: 'EFFORT_MISMATCH',
            tabId,
            modeResult,
            modelResult,
            effortResult,
            error: effortResult?.error || `Requested effort "${params.effort}" did not match actual control "${effortResult?.reasoningControl?.label || effortResult?.reasoningEffort || 'unknown'}"; send aborted to prevent wrong tier`,
          };
        }
      }
      const pre = await sendToTab(tabId, 'read', { last: 1 });
      if (pre?.authRequired || pre?.challengeDetected) {
        return { ok: false, tabId, modeResult, authRequired: pre.authRequired, challengeDetected: pre.challengeDetected, error: pre.authRequired ? 'AUTH_REQUIRED' : 'CHALLENGE_DETECTED' };
      }
      const prevAssistantTurns = pre?.assistantTurns || 0;
      const prevReply = (pre?.messages || []).filter(m => m.role === 'assistant').at(-1)?.text || '';

      const sent = await sendToTab(tabId, 'send', {
        text: params.text,
        appendRule: Boolean(params.appendRule),
      });
      if (!sent?.ok) {
        return { ...sent, tabId, modeResult, modelResult, effortResult };
      }
      if (!params.wait) {
        return { ...sent, tabId, modeResult, modelResult, effortResult };
      }
      const reply = await waitForReply(tabId, {
        minAssistantTurns: prevAssistantTurns + 1,
        previousReply: prevReply,
        timeoutMs: params.timeoutMs || 180_000,
      });
      return { ...reply, sent, modeResult, modelResult, effortResult };
    }

    if (action === 'read_messages') {
      const tab = await chrome.tabs.get(params.tabId);
      const data = await sendToTab(params.tabId, 'read', { last: params.last ?? 3 });
      return { windowId: tab.windowId, tabId: tab.id, title: tab.title, ...data };
    }

    if (action === 'wait_reply') {
      return await waitForReply(params.tabId, {
        minAssistantTurns: params.minAssistantTurns,
        timeoutMs: params.timeoutMs || 180_000,
      });
    }

    if (action === 'stop_generation') {
      return await sendToTab(params.tabId, 'stop', {});
    }

    if (action === 'retry_tab') {
      return await sendToTab(params.tabId, 'retry', {});
    }

    if (action === 'send_draft') {
      return await sendToTab(params.tabId, 'send_draft', {});
    }

    if (action === 'helper_control') {
      if (!bg) throw new Error('Background API unavailable');
      return await bg.helperControl(params);
    }

    if (action === 'close_target') {
      if (Number.isInteger(params.tabId)) {
        await chrome.tabs.remove(params.tabId);
        return { ok: true, closedTabId: params.tabId };
      }
      if (Number.isInteger(params.windowId)) {
        await chrome.windows.remove(params.windowId);
        return { ok: true, closedWindowId: params.windowId };
      }
      throw new Error('Either tabId or windowId is required');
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

  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ALARM_NAME || alarm.name === 'ai-helper-v2-heartbeat') kick();
  });

  root.AIHelperBridge = { kick, executeAction };
})(globalThis);
