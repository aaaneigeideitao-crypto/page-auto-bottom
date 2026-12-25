'use strict';
importScripts('core.js', 'bridge-client.js');
const C = AIHelperCore;
const JOB = 'ai-helper:v2:job:';
const REF = 'ai-helper:v2:tab-job:';
const TOKEN_REF = 'ai-helper:v2:token-job:';
const LEGACY_SOURCE = 'ai-helper:v2:legacy-source:';
const LEGACY_INDEXED = 'ai-helper:v2:legacy-source-indexed';
const STATUS = 'ai-helper:v2:status:';
const WINDOW_PREF = 'ai-helper:window-preferences:';
let serial = Promise.resolve();
const handoffSources = new Set();
const handoffTabs = new Set();
let refreshingPages = false;
function conversationJobId(sourceId) { return 'conversation-' + sourceId; }
function mutate(fn) { const next = serial.then(fn, fn); serial = next.catch(() => {}); return next; }
async function indexLegacySources() {
  const progress = ['captured', 'forwarded', 'inserted', 'sending', 'confirmed'];
  const indexed = new Map();
  for (const [key, job] of Object.entries(await chrome.storage.local.get(null))) {
    if (!job?.id || key !== JOB + job.id) continue;
    const sourceId = C.conversationId(job.sourceUrl);
    if (!sourceId || job.id === conversationJobId(sourceId) || !progress.includes(job.phase)) continue;
    const previous = indexed.get(sourceId);
    const rank = progress.indexOf(job.phase), previousRank = progress.indexOf(previous?.phase);
    if (!previous || rank > previousRank || (rank === previousRank && (job.updatedAt || job.createdAt) > (previous.updatedAt || previous.createdAt))) indexed.set(sourceId, job);
  }
  await chrome.storage.local.set({ [LEGACY_INDEXED]: true, ...Object.fromEntries([...indexed].map(([sourceId, job]) => [LEGACY_SOURCE + sourceId, job.id])) });
}
const ready = (async () => {
  const stored = await chrome.storage.local.get([C.SETTINGS_KEY, 'ai-helper:auto-goal-prompt', LEGACY_INDEXED]);
  const migration = 'ai-helper:v2:pruned-v1';
  if (!(await chrome.storage.local.get(migration))[migration]) {
    const keys = chrome.storage.local.getKeys ? await chrome.storage.local.getKeys() : Object.keys(await chrome.storage.local.get(null));
    for (const key of keys.filter(key => key.startsWith(JOB))) {
      const record = (await chrome.storage.local.get(key))[key];
      if (record?.phase !== 'confirmed' || !record.targetConversationId) continue;
      await C.pruneConfirmed(record);
      await chrome.storage.local.set({ [key]: record });
    }
    await chrome.storage.local.set({ [migration]: true });
  }
  if (!stored[LEGACY_INDEXED]) await indexLegacySources();
  const settings = C.normalizeSettings(stored[C.SETTINGS_KEY] || { prompt: stored['ai-helper:auto-goal-prompt'] });
  if (settings.allEnabled) {
    const windows = new Set((await chrome.tabs.query({})).map(tab => String(tab.windowId)));
    settings.windows = Object.fromEntries(Object.entries(settings.windows).filter(([id]) => windows.has(id)));
    settings.allEnabled = false;
  }
  const preferenceKeys = (await chrome.storage.local.getKeys()).filter(key => key.startsWith(WINDOW_PREF));
  const preferences = await chrome.storage.local.get(preferenceKeys);
  const cleaned = {};
  for (const [key, prefs] of Object.entries(preferences)) {
    if (!Object.prototype.hasOwnProperty.call(prefs.features || {}, 'geminiAllow')) continue;
    const features = { ...prefs.features };
    delete features.geminiAllow;
    cleaned[key] = { ...prefs, features };
  }
  await chrome.storage.local.set({ [C.SETTINGS_KEY]: settings, ...cleaned });
  await chrome.alarms.create('ai-helper-v2-heartbeat', { periodInMinutes: 0.5 });
})();
async function settings() { await ready; return C.normalizeSettings((await chrome.storage.local.get(C.SETTINGS_KEY))[C.SETTINGS_KEY]); }
async function windowSettings(windowId) {
  const base = await settings();
  const key = WINDOW_PREF + windowId;
  const prefs = (await chrome.storage.local.get(key))[key] || {};
  const windowPrompt = typeof prefs.prompt === 'string' ? prefs.prompt.trim() : '';
  const hasWindowHeartbeat = Number.isInteger(prefs.heartbeatSeconds) && prefs.heartbeatSeconds >= 0 && prefs.heartbeatSeconds <= 86400;
  const windowHeartbeatSeconds = hasWindowHeartbeat ? prefs.heartbeatSeconds : null;
  const config = C.normalizeSettings({ ...base, ...prefs, geminiEnabled: base.geminiEnabled, autoCloseTabsEnabled: base.autoCloseTabsEnabled, heartbeatSeconds: hasWindowHeartbeat ? windowHeartbeatSeconds : base.heartbeatSeconds, prompt: windowPrompt || base.prompt, features: { ...base.features, ...prefs.features } });
  return { ...config, windowPrompt, globalPrompt: base.prompt, windowHeartbeatSeconds, globalHeartbeatSeconds: base.heartbeatSeconds };
}
chrome.windows.onRemoved.addListener(windowId => { void chrome.storage.local.remove(WINDOW_PREF + windowId); });
async function currentTab(sender, explicit) {
  if (sender.tab) return sender.tab;
  if (Number.isInteger(explicit)) return chrome.tabs.get(explicit);
  return (await chrome.tabs.query({ active: true, currentWindow: true }))[0] || null;
}
async function recoverPendingSourceTarget(job, currentTabId) {
  if (['sending', 'confirmed'].includes(job.phase) || !job.targetTabId) return job;
  const sourceId = C.conversationId(job.sourceUrl);
  const scoped = job.id === conversationJobId(sourceId);
  if (scoped ? job.phase !== 'forwarded' || handoffSources.has(sourceId) : job.sameTab && job.targetTabId === currentTabId) return job;
  let live = null, lost = false;
  try { live = await chrome.tabs.get(job.targetTabId); lost = !live; }
  catch (error) { lost = /No tab with id|Invalid tab ID|does not exist|closed tab/i.test(error.message || ''); }
  if (live && scoped) {
    lost = !!live.url && !C.isHandoffLanding(live.url, job.targetUrl) && !C.isHandoffLanding(live.pendingUrl, job.targetUrl);
  } else if (live) {
    if (live.url && !C.isChatUrl(live.url) && !C.isChatUrl(live.pendingUrl)) lost = true;
    else if (C.isChatUrl(live.url)) {
      try {
        const identity = await chrome.tabs.sendMessage(live.id, { type: 'AIH_OWNER' });
        if (job.targetToken && typeof identity?.token === 'string' && identity.token !== job.targetToken) lost = true;
      } catch {}
    }
  }
  if (!lost) return job;
  if (job.restoreAllowed && (await chrome.tabs.query({})).some(tab => C.isHandoffLanding(tab.url, job.targetUrl) || C.isHandoffLanding(tab.pendingUrl, job.targetUrl))) return job;
  return mutate(async () => {
    const keys = [JOB + job.id, REF + job.targetTabId, ...(job.targetToken ? [TOKEN_REF + job.targetToken] : [])];
    const stored = await chrome.storage.local.get(keys);
    const latest = stored[JOB + job.id];
    if (!latest || ['sending', 'confirmed'].includes(latest.phase) || latest.targetTabId !== job.targetTabId) return latest || job;
    if (scoped && (latest.phase !== 'forwarded' || handoffSources.has(sourceId))) return latest;
    const recovered = { ...latest, targetTabId: null, targetWindowId: null, phase: 'captured', updatedAt: Date.now() };
    await chrome.storage.local.set({ [JOB + job.id]: recovered });
    const remove = [];
    if (stored[REF + job.targetTabId] === job.id) remove.push(REF + job.targetTabId);
    if (job.targetToken && stored[TOKEN_REF + job.targetToken]?.id === job.id) remove.push(TOKEN_REF + job.targetToken);
    if (remove.length) await chrome.storage.local.remove(remove);
    return recovered;
  });
}
async function restoreHandoffTarget(job, tabId, url) {
  if (!job.restoreAllowed || !C.isHandoffLanding(url, job.targetUrl)) return null;
  let previous = null;
  try { previous = await chrome.tabs.get(job.targetTabId); }
  catch (error) { if (!/No tab with id|Invalid tab ID|does not exist|closed tab/i.test(error.message || '')) return null; }
  if (previous && (C.isChatUrl(previous.url) || C.isChatUrl(previous.pendingUrl))) return null;
  return mutate(async () => {
    const latest = (await chrome.storage.local.get(JOB + job.id))[JOB + job.id];
    const tab = await chrome.tabs.get(tabId);
    if (!latest?.restoreAllowed || latest.targetTabId !== job.targetTabId || !C.isHandoffLanding(tab?.url, latest.targetUrl)) return null;
    const restored = { ...latest, targetTabId: tab.id, targetWindowId: tab.windowId, restoreAllowed: false, ...(latest.sameTab ? { sourceTabId: tab.id, sourceWindowId: tab.windowId } : {}) };
    await chrome.storage.local.set({ [JOB + job.id]: restored, [REF + tab.id]: job.id });
    return restored;
  });
}
async function getJob(tabId, url, token, allowRestore = false) {
  if (!C.isChatUrl(url)) return null;
  const conversationId = C.conversationId(url);
  const sourceKey = conversationId && JOB + conversationJobId(conversationId);
  const stored = await chrome.storage.local.get([REF + tabId, ...(token ? [TOKEN_REF + token] : []), ...(sourceKey ? [sourceKey, LEGACY_SOURCE + conversationId] : [])]);
  let source = sourceKey && stored[sourceKey];
  const legacyId = conversationId && stored[LEGACY_SOURCE + conversationId];
  if (!source && legacyId) source = (await chrome.storage.local.get(JOB + legacyId))[JOB + legacyId];
  if (source && (source.id === conversationJobId(conversationId) || source.id === legacyId) && C.conversationId(source.sourceUrl) === conversationId) {
    const recovered = await recoverPendingSourceTarget(source, tabId);
    if (recovered.targetTabId && recovered.sourceTabId !== tabId) return { id: recovered.id, role: 'duplicate' };
    return { ...recovered, role: 'source' };
  }
  const binding = token ? stored[TOKEN_REF + token] : null;
  const tabRef = stored[REF + tabId];
  let job = tabRef ? (await chrome.storage.local.get(JOB + tabRef))[JOB + tabRef] : null;
  if ((!job || (token && job.sourceToken !== token && job.targetToken !== token)) && binding?.id) job = (await chrome.storage.local.get(JOB + binding.id))[JOB + binding.id];
  if (!job) return null;
  let role = token ? (job.sourceToken === token ? 'source' : 'target') : job.sourceTabId === tabId ? 'source' : 'target';
  if (token && (role === 'source' ? job.sourceToken : job.targetToken) !== token) return null;
  const onSourcePage = conversationId !== null && C.conversationId(job.sourceUrl) === conversationId;
  if (job.sameTab && onSourcePage) role = 'source';
  else if (job.sameTab && tabId === job.sourceTabId) role = 'target';
  if (url && role === 'source' && !onSourcePage) return null;
  if (role === 'source') {
    let current = null; try { current = await chrome.tabs.get(tabId); } catch { return null; }
    if (job.sourceTabId !== tabId || job.sourceWindowId !== current?.windowId) return null;
    job = await recoverPendingSourceTarget(job, tabId);
  }
  let receiptOnly = false;
  if (role === 'target') {
    let current = null; try { current = await chrome.tabs.get(tabId); } catch { return null; }
    const exactOwner = job.targetTabId === tabId && job.targetWindowId === current?.windowId;
    const markedTarget = C.isHandoffLanding(url, job.targetUrl);
    const sourceId = C.conversationId(job.sourceUrl);
    if (markedTarget && sourceId && job.id !== conversationJobId(sourceId)) {
      const sourceKey = JOB + conversationJobId(sourceId), legacyKey = LEGACY_SOURCE + sourceId;
      const indexed = await chrome.storage.local.get([sourceKey, legacyKey]);
      if (indexed[sourceKey] || (indexed[legacyKey] && indexed[legacyKey] !== job.id)) return { id: job.id, role: 'duplicate' };
    }
    if (!exactOwner) {
      const restored = allowRestore && markedTarget ? await restoreHandoffTarget(job, tabId, url) : null;
      if (restored) job = restored;
      else if (!markedTarget) return null;
      else role = 'duplicate';
    } else if (job.targetConversationId) {
      if (job.targetConversationId !== conversationId) return null;
    } else if (!markedTarget) {
      if (!C.isConversationUrl(url) || onSourcePage || !['inserted', 'sending', 'confirmed'].includes(job.phase)) return null;
      receiptOnly = true;
    }
  }
  if (role === 'duplicate') return { id: job.id, role };
  if (token && role !== 'duplicate' && !tabRef) await mutate(async () => {
    if (!(await chrome.storage.local.get(REF + tabId))[REF + tabId]) await chrome.storage.local.set({ [REF + tabId]: job.id });
  });
  return { ...job, role, receiptOnly };
}
async function state(sender, explicit, token) {
  let tab = await currentTab(sender, explicit);
  const config = await windowSettings(tab?.windowId);
  let pageKey = C.pageKey(tab?.url);
  const job = sender.tab && pageKey ? await getJob(tab.id, tab.url, token, true) : null;
  let status = null;
  if (!sender.tab && pageKey) {
    if (!tab.pendingUrl || tab.pendingUrl === tab.url) {
      const report = await chrome.tabs.sendMessage(tab.id, { type: 'AIH_PAGE_STATUS' }, { frameId: 0 }).catch(() => null);
      if (report?.pageKey === pageKey) status = report.status;
      if (!status && tab.status !== 'loading') {
        const saved = (await chrome.storage.local.get(STATUS + tab.id))[STATUS + tab.id];
        if (saved?.pageKey === pageKey && saved.code === 'completed') status = saved;
      }
    }
    tab = await chrome.tabs.get(tab.id).catch(() => null);
    const currentKey = C.pageKey(tab?.url);
    if (currentKey !== pageKey || (tab?.pendingUrl && tab.pendingUrl !== tab.url)) status = null;
    pageKey = currentKey;
  }
  const loading = tab?.status === 'loading' || !!(tab?.pendingUrl && tab.pendingUrl !== tab.url);
  if (loading && status?.code !== 'load-error') status = null;
  return { ok: true, settings: config, enabled: !!pageKey && C.getPageEnabled(config, tab.windowId, tab.url), windowId: tab?.windowId ?? null, tabId: tab?.id ?? null, supported: !!pageKey, pageKey, loading, job, status, version: C.VERSION };
}
function contentFiles(url) {
  if (C.isGeminiUrl(url)) return ['core.js', 'gemini.js'];
  if (C.isChatUrl(url)) return ['core.js', 'content.js'];
  throw new Error('仅支持 ChatGPT 和 Gemini 网页');
}
async function notify(force = false, windowId, geminiOnly = false) {
  const query = Number.isInteger(windowId) ? { windowId } : {};
  if (geminiOnly) query.url = 'https://gemini.google.com/*';
  const tabs = await chrome.tabs.query(query);
  const config = force ? null : await settings();
  await Promise.allSettled(tabs.filter(t => C.isSupportedUrl(t.url) && (force || C.getPageEnabled(config, t.windowId, t.url))).map(async tab => {
    try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: contentFiles(tab.url) }); } catch { return; }
    try { await chrome.tabs.sendMessage(tab.id, { type: force ? 'AIH_CONFIG' : 'AIH_TICK' }); } catch {}
  }));
}
async function setGeminiEnabled(enabled) {
  await mutate(async () => {
    const config = await settings();
    config.geminiEnabled = enabled;
    await chrome.storage.local.set({ [C.SETTINGS_KEY]: config });
  });
  await notify(true, undefined, true);
}
async function setGeminiAgentTimer({ enabled, seconds, text }) {
  if (typeof enabled !== 'boolean' || !Number.isInteger(seconds) || seconds < 1 || seconds > 86400 ||
      typeof text !== 'string' || text.length > 8000 || (enabled && !text.trim())) {
    throw new Error('Gemini Agent 定时发送设置无效');
  }
  await mutate(async () => {
    const config = await settings();
    config.geminiAgentTimerEnabled = enabled;
    config.geminiAgentTimerSeconds = seconds;
    config.geminiAgentTimerText = text;
    await chrome.storage.local.set({ [C.SETTINGS_KEY]: C.normalizeSettings(config) });
  });
  await notify(true, undefined, true);
}
function inspectChatErrorPage(loadErrorSource) {
  const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
  const conversationLoadError = new RegExp(loadErrorSource, 'i');
  const visible = node => {
    if (!(node instanceof HTMLElement) || node.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const bodyText = normalize(document.body?.innerText);
  const composer = [...document.querySelectorAll('#prompt-textarea, [contenteditable="true"][role="textbox"], textarea[placeholder]')].some(visible);
  const age = Date.now() - performance.timeOrigin;
  if (!composer && age >= 30000 && (!bodyText || document.readyState === 'loading' || (bodyText.length < 300 && document.querySelector('[aria-busy="true"]')))) return { abnormal: true, reason: 'loading-timeout' };
  if (!composer && bodyText.length < 1800 && (/^(?:\d{3}\s+)?(?:Service (?:Temporarily )?Unavailable|Bad Gateway|Gateway (?:Time-?out|Timeout)|Internal Server Error)/i.test(bodyText) || /^(?:502|503|504)\b/i.test(bodyText) || /ERR_(?:CONNECTION|NAME|INTERNET|TIMED|HTTP|NETWORK|EMPTY_RESPONSE|FAILED)|无法访问此网站|无法连接到此网站|This site can.t be reached|页面无法正常运作/i.test(bodyText))) return { abnormal: true, reason: 'load-error' };
  const root = document.querySelector('[aria-label="对话"], [aria-label="Conversation"], main, [role="main"]') || document.body;
  if (!root) return { abnormal: false };
  let users = [...document.querySelectorAll('[data-message-author-role="user"]')];
  if (!users.length) users = [...document.querySelectorAll('h4, [role="heading"][aria-level="4"]')].filter(h => /^(你说|您说|You said)\s*[:：]/i.test(h.textContent.trim())).map(h => h.closest('[data-testid^="conversation-turn-"], article') || h.parentElement);
  users = users.filter(node => visible(node) || [...node.children].some(visible));
  const lastUser = users.at(-1);
  const current = node => !node.closest('nav, aside:not([role="alert"]):not([role="alertdialog"]), [role="navigation"], pre, code, blockquote') && !users.some(user => user.contains(node)) && (!lastUser || !(node.compareDocumentPosition(lastUser) & Node.DOCUMENT_POSITION_FOLLOWING));
  const failure = /unknown error|cloudflare[_ ]challenge|stream cache expired|resume stream unavailable|(?:something|an error) went wrong|(?:failed|unable) to (?:load|fetch|connect)|(?:request|connection|network|server|application) (?:error|failed|timeout)|load failed|connection (?:lost|interrupted)|(?:^|\s)(?:error|错误)\s*[:：]|消息传输超时|(?:无法|未能|不能)加载|加载失败|网络(?:错误|异常)|连接(?:已中断|失败)|发生(?:了)?错误|出现(?:了)?(?:错误|问题)|服务(?:暂时)?不可用|达到此对话的长度上限|conversation.{0,35}(?:too long|maximum|length limit)|超时|报错/i;
  const marked = '[role="alert"], [role="alertdialog"], [aria-live="assertive"], [data-testid*="error"], [class*="error"], [class*="danger"], [class*="destructive"], [class*="text-red"], [class*="border-red"]';
  const red = value => {
    const match = String(value).match(/^rgba?\(\s*(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)/i);
    return !!match && Number(match[1]) >= 130 && Number(match[2]) < Number(match[1]) * .8 && Number(match[3]) < Number(match[1]) * .85;
  };
  for (const node of root.querySelectorAll('div, p, span, h1, h2, [role="alert"], [role="status"]')) {
    if (!visible(node) || !current(node)) continue;
    const text = normalize(node.innerText);
    if (!text || text.length > 1200 || !failure.test(text)) continue;
    if (!composer && conversationLoadError.test(text) && !node.closest('[data-message-author-role], [data-testid^="conversation-turn-"]')) return { abnormal: true, reason: 'conversation-load-error' };
    for (let card = node, depth = 0; card && card !== root && depth < 5; depth++, card = card.parentElement) {
      if (normalize(card.innerText).length > 1600 || !current(card)) break;
      const style = getComputedStyle(card);
      if (card.matches(marked) || red(style.color) || red(style.borderTopColor) || (card.getAttribute('role') === 'status' && /连接已中断|无法加载|加载失败/i.test(text))) return { abnormal: true, reason: 'visible-error' };
    }
  }
  return { abnormal: false };
}
async function refreshPages(mode) {
  if (!['all', 'errors'].includes(mode)) throw new Error('未知刷新操作');
  if (refreshingPages) throw new Error('正在刷新，请稍后再试');
  refreshingPages = true;
  try {
    const tabs = (await chrome.tabs.query({})).filter(tab => C.isChatUrl(tab.url));
    const results = await Promise.allSettled(tabs.map(async tab => {
      if (tab.pendingUrl && !C.isChatUrl(tab.pendingUrl)) return false;
      if (mode === 'errors') {
        if (tab.discarded) return false;
        let abnormal = false;
        try {
          const probe = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: inspectChatErrorPage, args: [C.CONVERSATION_LOAD_ERROR.source] });
          abnormal = probe?.[0]?.result?.abnormal === true;
        } catch (error) {
          if (/chrome-error:\/\/|showing error page/i.test(error.message || '') || /无法访问此网站|无法连接到此网站|This site can.t be reached|页面无法正常运作|(?:502|503|504) (?:Bad Gateway|Service|Gateway)/i.test(tab.title || '')) abnormal = true;
          else throw error;
        }
        if (!abnormal) return false;
      }
      const latest = await chrome.tabs.get(tab.id);
      if (!latest || latest.url !== tab.url || !C.isChatUrl(latest.url) || (latest.pendingUrl && !C.isChatUrl(latest.pendingUrl))) return false;
      await chrome.tabs.reload(tab.id);
      return true;
    }));
    const changed = results.filter(result => result.status === 'fulfilled' && result.value === true).length;
    const skipped = results.filter(result => result.status === 'fulfilled' && result.value === false).length;
    const failed = results.filter(result => result.status === 'rejected').length;
    return { action: 'refresh-' + mode, changed, skipped, failed, message: '已刷新 ' + changed + ' 个，跳过 ' + skipped + ' 个，失败 ' + failed + ' 个' };
  } finally { refreshingPages = false; }
}
async function executionAll(action) {
  if (!['pause', 'resume'].includes(action)) throw new Error('未知执行操作');
  const epoch = await mutate(async () => {
    const config = await settings();
    config.executionEpoch += 1;
    config.executionPaused = true;
    await chrome.storage.local.set({ [C.SETTINGS_KEY]: config });
    return config.executionEpoch;
  });
  const tabs = (await chrome.tabs.query({})).filter(tab => C.isChatUrl(tab.url));
  const results = await Promise.allSettled(tabs.map(async tab => {
    if ((await settings()).executionEpoch !== epoch) return { ok: true, changed: false, reason: 'superseded' };
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['core.js', 'content.js'] });
    if ((await settings()).executionEpoch !== epoch) return { ok: true, changed: false, reason: 'superseded' };
    try {
      const response = await chrome.tabs.sendMessage(tab.id, { type: action === 'pause' ? 'AIH_EXECUTION_PAUSE' : 'AIH_EXECUTION_RESUME', epoch });
      if (action === 'resume' && response?.ok !== true && await committedSameTabHandoff(tab.id, epoch)) return { ok: true, changed: true, reason: 'navigated' };
      return response;
    } catch (error) {
      if (action === 'resume' && await committedSameTabHandoff(tab.id, epoch)) return { ok: true, changed: true, reason: 'navigated' };
      throw error;
    }
  }));
  if (action === 'resume') {
    const released = await mutate(async () => {
      const config = await settings();
      if (config.executionEpoch !== epoch) return false;
      config.executionPaused = false;
      await chrome.storage.local.set({ [C.SETTINGS_KEY]: config });
      return true;
    });
    if (released) void notify(true);
  }
  let changed = 0, skipped = 0, failed = 0;
  for (const result of results) {
    if (result.status !== 'fulfilled' || result.value?.ok !== true) failed++;
    else if (result.value.changed === true) changed++;
    else skipped++;
  }
  return { action, changed, skipped, failed, message: `${action === 'pause' ? '已暂停' : '已继续'} ${changed} 个，跳过 ${skipped} 个，失败 ${failed} 个` };
}
async function requireHandoffExecution(epoch, manual, windowId) {
  const config = await windowSettings(windowId);
  if ((!manual && config.executionPaused) || config.executionEpoch !== epoch || !config.features.carry) throw new Error('接续已暂停，完整原文仍已保存');
  return config;
}
async function committedSameTabHandoff(tabId, epoch) {
  const ref = (await chrome.storage.local.get(REF + tabId))[REF + tabId];
  if (!ref) return false;
  const job = (await chrome.storage.local.get(JOB + ref))[JOB + ref];
  if (!job?.sameTab || job.targetTabId !== tabId || job.executionEpoch !== epoch || job.phase === 'captured') return false;
  let tab; try { tab = await chrome.tabs.get(tabId); } catch { return false; }
  if (!tab || !C.isChatUrl(tab.url)) return false;
  const targetId = C.conversationId(tab.url);
  return C.isHandoffLanding(tab.url, job.targetUrl) || C.isHandoffLanding(tab.pendingUrl, job.targetUrl) ||
    (!!targetId && (job.targetConversationId ? targetId === job.targetConversationId : ['sending', 'confirmed'].includes(job.phase) && targetId !== C.conversationId(job.sourceUrl)));
}
async function currentConversationWindows() {
  const ids = new Set();
  for (const tab of await chrome.tabs.query({})) {
    if (C.isHelperConversationUrl(tab.url)) { ids.add(tab.windowId); continue; }
    if (!C.isChatUrl(tab.url)) continue;
    const marker = new URL(tab.url).hash.match(/^#ai-helper-handoff=([^&]+)$/);
    if (!marker) continue;
    let token; try { token = 'handoff:' + decodeURIComponent(marker[1]); } catch { continue; }
    const id = (await chrome.storage.local.get(TOKEN_REF + token))[TOKEN_REF + token]?.id;
    if (!id) continue;
    const job = (await chrome.storage.local.get(JOB + id))[JOB + id];
    if (job && job.phase !== 'confirmed' && job.targetTabId === tab.id && job.targetWindowId === tab.windowId && C.isHandoffLanding(tab.url, job.targetUrl)) ids.add(tab.windowId);
  }
  return [...ids];
}
async function beginHandoff(tab, message, sourceId) {
  const config = await windowSettings(tab.windowId);
  const manual = message.executionEpoch !== undefined;
  if (manual && (!Number.isSafeInteger(message.executionEpoch) || message.executionEpoch < 0 || message.executionEpoch !== config.executionEpoch)) throw new Error('接续操作已过期，保留原窗口');
  const current = await chrome.tabs.get(tab.id);
  if (C.conversationId(current?.url) !== sourceId || current.windowId !== tab.windowId || (current.pendingUrl && current.pendingUrl !== current.url)) throw new Error('原对话地址不匹配');
  const existing = await getJob(tab.id, current.url, message.token);
  if (existing?.role === 'duplicate' || (existing?.role === 'source' && existing.targetTabId && (['confirmed', 'sending'].includes(existing.phase) || (existing.sameTab && message.recapture !== true)))) return { ok: true, skipped: true };
  const saved = existing?.role === 'source' && existing.phase === 'captured' && existing.captureMethod === 'last-reply' && message.recapture !== true ? existing : null;
  const sourceText = saved ? saved.sourceText : message.sourceText;
  if (typeof sourceText !== 'string' || !sourceText.trim()) throw new Error('未取得原对话内容，保留原窗口');
  if (config.executionPaused && !manual) throw new Error('接续已暂停，保留原窗口');
  if ((!manual && !C.getEffectiveEnabled(config, tab.windowId)) || !config.features.carry) throw new Error('当前窗口已停止');
  const executionEpoch = config.executionEpoch;
  const id = conversationJobId(sourceId);
  const marker = crypto.randomUUID();
  const targetUrl = 'https://chatgpt.com/#ai-helper-handoff=' + marker;
  const prompt = C.effectivePrompt(config.prompt);
  const sourceUrl = saved?.sourceUrl || message.sourceUrl;
  const sourceTitle = String(saved?.sourceTitle || message.sourceTitle || tab.title || '原对话');
  const job = {
    id, sourceToken: message.token || null, targetToken: 'handoff:' + marker, sourceTabId: tab.id, sourceWindowId: tab.windowId, sourceUrl,
    sameTab: true, targetUrl, executionEpoch, manualDelivery: manual,
    restoreAllowed: false,
    previousPayload: saved ? saved.previousPayload || (saved.prompt !== prompt ? saved.payload : null) : existing?.role === 'source' ? existing.payload : null,
    sourceTitle, sourceText,
    captureMethod: saved?.captureMethod || message.captureMethod || 'conversation-text', selectedLength: saved?.selectedLength || message.selectedLength || sourceText.length, reasoningEffort: 'max',
    prompt, createdAt: Date.now(), phase: 'captured', targetTabId: null,
    sourceHash: C.hash(sourceText), payload: C.buildPayload(sourceText, sourceTitle, sourceUrl, prompt)
  };
  const digestKey = 'ai-helper:v2:reply-digest:' + await C.draftDigest(job.payload);
  await chrome.storage.local.set({ [digestKey]: id, [JOB + id]: job, [REF + tab.id]: id, ...(job.sourceToken ? { [TOKEN_REF + job.sourceToken]: { id, role: 'source' } } : {}) });
  const copied = (await chrome.storage.local.get(JOB + id))[JOB + id];
  if (!copied || copied.sourceHash !== job.sourceHash || copied.payload !== job.payload) throw new Error('完整内容保存校验失败，保留原窗口');
  await requireHandoffExecution(executionEpoch, manual, tab.windowId);
  job.targetTabId = tab.id;
  job.targetWindowId = tab.windowId;
  job.phase = 'forwarded';
  await mutate(async () => {
    const latest = await windowSettings(tab.windowId);
    if ((!manual && latest.executionPaused) || latest.executionEpoch !== executionEpoch || !latest.features.carry) throw new Error('接续已暂停，完整原文仍已保存');
    if (!manual && !C.getEffectiveEnabled(latest, tab.windowId)) throw new Error('当前窗口已停止，完整原文仍已保存');
    await chrome.storage.local.set({ [JOB + id]: job, [REF + tab.id]: id, [TOKEN_REF + job.targetToken]: { id, role: 'target' } });
  });
  try {
    await requireHandoffExecution(executionEpoch, manual, tab.windowId);
    const current = await chrome.tabs.get(tab.id);
    if (C.conversationId(current?.url) !== sourceId || current.windowId !== tab.windowId || (current.pendingUrl && current.pendingUrl !== current.url)) throw new Error('原标签页已切换，完整原文仍已保存');
    const latest = await requireHandoffExecution(executionEpoch, manual, tab.windowId);
    if (!manual && !C.getEffectiveEnabled(latest, tab.windowId)) throw new Error('当前窗口已停止，完整原文仍已保存');
    await chrome.tabs.update(tab.id, { url: targetUrl });
  } catch (error) {
    if (!await committedSameTabHandoff(tab.id, executionEpoch)) {
      await mutate(async () => {
        const stored = (await chrome.storage.local.get(JOB + id))[JOB + id];
        if (!stored || stored.phase === 'confirmed') return;
        const recovered = { ...stored, phase: 'captured', targetTabId: null, targetWindowId: null, navigationError: String(error.message || error), updatedAt: Date.now() };
        await chrome.storage.local.set({ [JOB + id]: recovered, [REF + tab.id]: id, ...(job.sourceToken ? { [TOKEN_REF + job.sourceToken]: { id, role: 'source' } } : {}) });
        const binding = (await chrome.storage.local.get(TOKEN_REF + job.targetToken))[TOKEN_REF + job.targetToken];
        if (job.targetToken !== job.sourceToken && binding?.id === id) await chrome.storage.local.remove(TOKEN_REF + job.targetToken);
      });
      throw error;
    }
  }
  return { ok: true, jobId: id, targetTabId: tab.id, sameTab: true };
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message?.type?.startsWith('AIH_')) return;
  void (async () => {
    await ready;
    if (message.type === 'AIH_RESET_STATE') {
      if (sender.tab || sender.url !== chrome.runtime.getURL('popup.html')) throw new Error('请从插件面板重置');
      await mutate(async () => {
        const tabs = (await chrome.tabs.query({})).filter(tab => C.isChatUrl(tab.url) && !tab.discarded);
        await Promise.all(tabs.map(tab => chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
          globalThis.__aiHelperV2?.dispose();
          globalThis.__aiHelperV2 = null;
        } })));
        const keys = Object.keys(await chrome.storage.local.get(null));
        const config = await settings();
        config.executionEpoch++;
        await chrome.storage.local.set({ [C.SETTINGS_KEY]: config, 'ai-helper:v2:reset-generation': crypto.randomUUID() });
        await chrome.storage.local.remove(keys.filter(key => key.startsWith('ai-helper:v2:') && key !== C.SETTINGS_KEY && key !== 'ai-helper:v2:reset-generation'));
      }).finally(() => notify(true));
      return state(sender);
    }
    if (message.type === 'AIH_STATE') return state(sender, message.tabId, message.token);
    if (message.type === 'AIH_AGENT_TIMER') {
      if (sender.tab || sender.url !== chrome.runtime.getURL('popup.html')) throw new Error('请从插件面板设置 Agent 定时发送');
      await setGeminiAgentTimer(message);
      return state(sender, message.tabId, message.token);
    }
    if (message.type === 'AIH_GEMINI') {
      if (sender.tab || sender.url !== chrome.runtime.getURL('popup.html') || typeof message.enabled !== 'boolean') throw new Error('请从插件的 Gemini 全局开关操作');
      await setGeminiEnabled(message.enabled);
      return state(sender, message.tabId, message.token);
    }
    if (message.type === 'AIH_AUTO_CLOSE_TABS') {
      if (sender.tab || sender.url !== chrome.runtime.getURL('popup.html') || typeof message.enabled !== 'boolean') throw new Error('请从插件的全局开关操作');
      await mutate(async () => {
        const config = await settings();
        config.autoCloseTabsEnabled = message.enabled === true;
        await chrome.storage.local.set({ [C.SETTINGS_KEY]: C.normalizeSettings(config) });
      });
      return state(sender, message.tabId, message.token);
    }
    const tab = await currentTab(sender, message.tabId);
    if (message.type === 'AIH_COMPLETED') {
      if (!sender.tab || !tab || !C.isHelperConversationUrl(tab.url) || message.assistantText !== '已完成' || !C.isHelperConversationUrl(message.sourceUrl) || C.pageKey(message.sourceUrl) !== C.pageKey(tab.url)) return { ok: false, error: '完成状态不匹配' };
      let changed = false;
      let windowId = tab.windowId;
      await mutate(async () => {
        const current = await chrome.tabs.get(tab.id);
        if (!current || !C.isHelperConversationUrl(current.url) || C.pageKey(current.url) !== C.pageKey(message.sourceUrl) || (current.pendingUrl && current.pendingUrl !== current.url)) throw new Error('对话已切换，忽略旧完成状态');
        windowId = current.windowId;
        const config = await settings();
        if (!C.getEffectiveEnabled(config, windowId)) return;
        config.windows[windowId] = false;
        await chrome.storage.local.set({ [C.SETTINGS_KEY]: config, [STATUS + tab.id]: { pageKey: C.pageKey(current.url), code: 'completed', message: '已完成，当前窗口已停止', at: Date.now() } });
        changed = true;
      });
      if (changed) {
        const peers = (await chrome.tabs.query({ windowId })).filter(peer => C.isChatUrl(peer.url));
        void Promise.allSettled(peers.map(peer => chrome.tabs.sendMessage(peer.id, { type: 'AIH_CONFIG' })));
      }
      return { ok: true, changed, windowId };
    }
    if (message.type === 'AIH_REFRESH_ALL') {
      const bulk = await refreshPages(message.mode);
      return { ...(await state(sender, message.tabId, message.token)), bulk };
    }
    if (message.type === 'AIH_EXECUTION_ALL') {
      const bulk = await executionAll(message.action);
      return { ...(await state(sender, message.tabId, message.token)), bulk };
    }
    if (message.type === 'AIH_GLOBAL_HEARTBEAT') {
      const seconds = message.heartbeatSeconds;
      if (sender.tab || sender.url !== chrome.runtime.getURL('popup.html') || !Number.isInteger(seconds) || seconds < 0 || seconds > 86400) return {ok:false};
      await mutate(async () => {
        const config = await settings();
        config.heartbeatSeconds = seconds;
        await chrome.storage.local.set({[C.SETTINGS_KEY]:config});
      });
      void notify(true);
      return state(sender, message.tabId, message.token);
    }
    if (message.type === 'AIH_GLOBAL_PROMPT') {
      if (sender.tab || sender.url !== chrome.runtime.getURL('popup.html') || typeof message.prompt !== 'string') return {ok:false};
      await mutate(async () => {
        const config = await settings();
        config.prompt = message.prompt.trim();
        await chrome.storage.local.set({[C.SETTINGS_KEY]:config});
      });
      return state(sender, message.tabId, message.token);
    }
    if (['AIH_PATCH', 'AIH_ALL', 'AIH_WINDOW'].includes(message.type)) {
      if (message.type !== 'AIH_ALL' && !C.isChatUrl(tab?.url)) throw new Error('当前窗口设置仅用于 ChatGPT');
      await mutate(async () => {
        const config = await settings();
        if (message.type === 'AIH_ALL') {
          config.allEnabled = false;
          config.windows = message.enabled === true ? Object.fromEntries((await currentConversationWindows()).map(id => [id, true])) : {};
          config.executionEpoch += 1;
          if (message.enabled === true) config.executionPaused = false;
        }
        if (message.type === 'AIH_WINDOW') {
          const windowId = Number.isInteger(message.windowId) ? message.windowId : tab?.windowId;
          if (!Number.isInteger(windowId)) throw new Error('找不到当前窗口');
          config.windows[windowId] = message.enabled === true;
        }
        if (message.type === 'AIH_PATCH') {
          if (!Number.isInteger(message.windowId) || tab?.windowId !== message.windowId) throw new Error('当前窗口已切换');
          const key = WINDOW_PREF + message.windowId;
          const prefs = (await chrome.storage.local.get(key))[key] || {};
          const patch = message.patch || {};
          if (typeof patch.prompt === 'string') {
            if (patch.prompt.trim()) prefs.prompt = patch.prompt.trim();
            else delete prefs.prompt;
          }
          if ('heartbeatSeconds' in patch) {
            if (patch.heartbeatSeconds === null || patch.heartbeatSeconds === '') {
              delete prefs.heartbeatSeconds;
            } else if (Number.isInteger(patch.heartbeatSeconds) && patch.heartbeatSeconds >= 0 && patch.heartbeatSeconds <= 86400) {
              prefs.heartbeatSeconds = patch.heartbeatSeconds;
            } else {
              throw new Error('心跳请输入 0–86400 的整数秒');
            }
          }
          if (patch.features) {
            prefs.features = { ...prefs.features };
            for (const name of C.FEATURES) if (typeof patch.features[name] === 'boolean') prefs.features[name] = patch.features[name];
          }
          await chrome.storage.local.set({ [key]: prefs });
          return;
        }
        await chrome.storage.local.set({ [C.SETTINGS_KEY]: C.normalizeSettings(config) });
      });
      void notify(true, message.type === 'AIH_ALL' ? undefined : message.windowId);
      return state(sender, message.tabId, message.token);
    }
    if (!tab || !C.isSupportedUrl(tab.url)) return { ok: false, error: '仅支持 ChatGPT 和 Gemini 网页' };
    if (message.type === 'AIH_GEMINI_AGENT_TIMER') {
      const guard = message.agentTimerGuard;
      if (!sender.tab || sender.frameId !== 0 || !guard || typeof guard !== 'object' || Array.isArray(guard) ||
          !['pageKey', 'signature', 'token'].every(key => typeof guard[key] === 'string' && guard[key].trim()) ||
          !Number.isSafeInteger(guard.epoch) || guard.epoch < 0 || typeof message.text !== 'string' || !message.text.trim()) {
        return { ok: false, code: 'AGENT_TIMER_REQUEST_INVALID', error: 'Agent 定时发送请求无效' };
      }
      const current = await chrome.tabs.get(sender.tab.id).catch(() => null);
      if (!current || !C.isGeminiAgentUrl(current.url) || C.pageKey(current.url) !== guard.pageKey ||
          (current.pendingUrl && current.pendingUrl !== current.url)) {
        return { ok: false, code: 'PAGE_CHANGED', error: 'Agent 页面已切换，已取消定时发送' };
      }
      const config = await settings();
      const signature = config.geminiAgentTimerSeconds + ':' + C.hash(config.geminiAgentTimerText);
      if (!config.geminiAgentTimerEnabled || config.geminiAgentTimerText !== message.text || signature !== guard.signature) {
        return { ok: false, code: 'AGENT_TIMER_CHANGED', error: 'Agent 定时设置已变更，已取消旧请求' };
      }
      if (typeof globalThis.AIHelperBridge?.executeAction !== 'function') {
        return { ok: false, code: 'BRIDGE_UNAVAILABLE', error: 'Agent 发送入口暂不可用' };
      }
      return globalThis.AIHelperBridge.executeAction('send_message', {
        tabId: current.id, provider: 'gemini', text: message.text, wait: false,
        agentTimerGuard: { pageKey: guard.pageKey, signature: guard.signature, epoch: guard.epoch, token: guard.token },
      });
    }
    if (message.type === 'AIH_GEMINI_CONTINUE') {
      if (!sender.tab || sender.frameId !== 0) return { ok: false, code: 'CONTINUATION_REQUEST_INVALID', error: '自动继续请求来源无效' };
      const guard = message.continuationGuard;
      if (!guard || typeof guard !== 'object' || Array.isArray(guard) ||
          !['pageKey', 'sourceAssistantId', 'token'].every(key => typeof guard[key] === 'string' && guard[key].trim()) ||
          !(guard.toolTask === null || (typeof guard.toolTask === 'string' && guard.toolTask.trim()))) {
        return { ok: false, code: 'CONTINUATION_REQUEST_INVALID', error: '自动继续请求缺少对话依据' };
      }
      const current = await chrome.tabs.get(sender.tab.id).catch(() => null);
      if (!current || !C.isGeminiUrl(current.url) || C.pageKey(current.url) !== guard.pageKey ||
          (current.pendingUrl && current.pendingUrl !== current.url)) {
        return { ok: false, code: 'PAGE_CHANGED', error: '对话已切换，已取消自动继续' };
      }
      const config = await settings();
      if (!config.geminiEnabled) {
        return { ok: false, code: 'GEMINI_DISABLED', error: '自动继续已暂停' };
      }
      if (typeof globalThis.AIHelperBridge?.executeAction !== 'function') {
        return { ok: false, code: 'BRIDGE_UNAVAILABLE', error: '自动继续发送入口暂不可用' };
      }
      return globalThis.AIHelperBridge.executeAction('send_message', {
        tabId: current.id,
        provider: 'gemini',
        text: '继续',
        wait: false,
        continuationGuard: { pageKey: guard.pageKey, sourceAssistantId: guard.sourceAssistantId, token: guard.token, toolTask: guard.toolTask },
      });
    }
    if (message.type === 'AIH_STATUS') {
      if (!sender.tab) return { ok: false };
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      const pageKey = C.pageKey(current?.url);
      if (!pageKey || message.pageKey !== pageKey || (current.pendingUrl && current.pendingUrl !== current.url)) return { ok: false };
      await chrome.storage.local.set({ [STATUS + tab.id]: { pageKey, code: String(message.code), message: String(message.message || ''), at: Date.now() } });
      return { ok: true };
    }
    if (message.type === 'AIH_NOW') {
      try { await chrome.tabs.sendMessage(tab.id, { type: 'AIH_CHECK_NOW' }); } catch {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: contentFiles(tab.url) });
        await chrome.tabs.sendMessage(tab.id, { type: 'AIH_CHECK_NOW' });
      }
      return state(sender, message.tabId, message.token);
    }
    if (!C.isChatUrl(tab.url)) return { ok: false, error: '此操作仅支持 ChatGPT 对话' };
    if (message.type === 'AIH_CLICK_REVIEW_RUN') {
      if (!sender.tab?.id) return { ok: false, clicked: false };
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId: sender.tab.id, allFrames: true },
          func: () => {
            try {
              const app = document.querySelector('main#app');
              if (!app) return { clicked: false };
              const actions = app.querySelector('.actions');
              if (!actions) return { clicked: false };
              const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
              const runBtn = [...actions.querySelectorAll('button')].find(btn => {
                if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
                const rect = btn.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return false;
                const style = getComputedStyle(btn);
                if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
                const txt = norm(btn.innerText || btn.textContent);
                return btn.classList.contains('primary') && /^(?:Run|Run once|运行|执行)$/i.test(txt);
              });
              if (!runBtn) return { clicked: false };
              const hasCancel = [...actions.querySelectorAll('button')].some(btn =>
                btn !== runBtn && /^(?:Cancel|取消)$/i.test(norm(btn.innerText || btn.textContent))
              );
              if (!hasCancel) return { clicked: false };
              const hintText = norm(app.querySelector('.hint')?.innerText || '');
              const titleText = norm(app.querySelector('.title')?.innerText || '');
              const leadText = norm(app.querySelector('.lead')?.innerText || '');
              const isReviewPanel =
                /Run sends it once|Check it first/i.test(hintText) ||
                (/Run a command/i.test(titleText) && /blocked this call|confirm|waiting/i.test(leadText));
              if (!isReviewPanel) return { clicked: false };
              const now = Date.now();
              const prev = Number(runBtn.dataset.aihReviewRunAt || 0);
              if (now - prev < 15000) return { clicked: false, reason: 'cooldown' };
              runBtn.dataset.aihReviewRunAt = String(now);
              try { runBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch {}
              runBtn.click();
              return { clicked: true, label: norm(runBtn.innerText || runBtn.textContent) || 'Run', frameUrl: location.href };
            } catch (err) {
              return { clicked: false, error: String(err?.message || err) };
            }
          }
        });
        const hit = (results || []).map(r => r?.result).find(r => r?.clicked);
        return hit ? { ok: true, ...hit } : { ok: true, clicked: false };
      } catch (err) {
        return { ok: false, clicked: false, error: String(err?.message || err) };
      }
    }
    if (message.type === 'AIH_HANDOFF') {
      const sourceId = C.conversationId(tab.url);
      if (!sender.tab || !sourceId || C.conversationId(message.sourceUrl) !== sourceId) throw new Error('原对话地址不匹配');
      if (handoffSources.has(sourceId) || handoffTabs.has(tab.id)) return { ok: true, skipped: true };
      handoffSources.add(sourceId);
      handoffTabs.add(tab.id);
      try { return await beginHandoff(tab, message, sourceId); }
      finally { handoffSources.delete(sourceId); handoffTabs.delete(tab.id); }
    }
    if (message.type === 'AIH_PHASE') {
      if (!sender.tab) return { ok: false, error: '接续记录不匹配' };
      const resolved = await getJob(tab.id, tab.url, message.token);
      if (!resolved || resolved.id !== message.jobId || resolved.role !== 'target') return { ok: false, error: '接续记录不匹配' };
      return mutate(async () => {
        const job = (await chrome.storage.local.get(JOB + resolved.id))[JOB + resolved.id];
        if (!job || job.targetTabId !== tab.id || job.targetWindowId !== tab.windowId || (message.token && job.targetToken !== message.token)) return { ok: false, error: '接续记录不匹配' };
        if (!['inserted', 'sending', 'confirmed'].includes(message.phase)) return { ok: false };
        const current = await chrome.tabs.get(tab.id);
        if (job.targetWindowId !== current?.windowId || (current.pendingUrl && current.pendingUrl !== current.url)) return { ok: false, error: '接续目标已切换' };
        if (message.phase === 'confirmed') {
          const targetId = C.conversationId(message.targetPageUrl);
          if (!targetId || C.conversationId(current.url) !== targetId || C.conversationId(job.sourceUrl) === targetId || (job.targetConversationId && job.targetConversationId !== targetId) || !['inserted', 'sending', 'confirmed'].includes(job.phase)) return { ok: false, error: '接续目标已切换' };
          job.targetConversationId = targetId;
        } else if (job.phase === 'confirmed' || !C.isHandoffLanding(current.url, job.targetUrl) || !C.isHandoffLanding(message.targetPageUrl, job.targetUrl)) return { ok: false, error: '接续目标已切换' };
        delete job.role;
        job.targetTabId = tab.id;
        job.targetWindowId = tab.windowId;
        job.phase = message.phase;
        job.updatedAt = Date.now();
        if (message.phase === 'confirmed') {
          job.confirmedAt = Date.now();
          await C.pruneConfirmed(job);
        }
        await chrome.storage.local.set({ [JOB + job.id]: job });
        return { ok: true };
      });
    }
    return { ok: false, error: '未知操作' };
  })().then(respond, error => respond({ ok: false, error: error.message }));
  return true;
});
globalThis.AIHelperBackgroundAPI = {
  getSettings: () => settings(),
  async helperControl(params = {}) {
    const action = String(params.action || 'status');
    if (action === 'status') {
      if (Number.isInteger(params.tabId)) return state({}, params.tabId);
      const cfg = await settings();
      return { ok: true, version: C.VERSION, settings: cfg };
    }
    if (action === 'gemini-enable' || action === 'gemini-disable') {
      await setGeminiEnabled(action === 'gemini-enable');
      return { ok: true, action, settings: await settings() };
    }
    if (action === 'agent-timer') {
      if (params.tabId !== undefined || params.windowId !== undefined) throw new Error('Agent 定时发送是全局设置，不接受单个标签页或窗口');
      await setGeminiAgentTimer(params);
      return { ok: true, action, scope: 'gemini-agent-all-tabs', settings: await settings() };
    }
    if (action === 'pause' || action === 'resume') {
      return await executionAll(action);
    }
    if (action === 'enable' || action === 'disable') {
      const targetWindowId = Number.isInteger(params.windowId)
        ? params.windowId
        : (Number.isInteger(params.tabId) ? (await chrome.tabs.get(params.tabId)).windowId : null);
      await mutate(async () => {
        const cfg = await settings();
        if (Number.isInteger(targetWindowId)) {
          const targetTab = Number.isInteger(params.tabId) ? await chrome.tabs.get(params.tabId) : null;
          if (targetTab && targetTab.windowId !== targetWindowId) throw new Error('标签页和窗口不匹配');
          if (C.isGeminiUrl(targetTab?.url)) throw new Error('Gemini 请使用独立的全局开关');
          cfg.windows[targetWindowId] = action === 'enable';
          if (typeof params.prompt === 'string' && params.prompt.trim()) {
            const key = WINDOW_PREF + targetWindowId;
            const prefs = (await chrome.storage.local.get(key))[key] || {};
            prefs.prompt = params.prompt.trim();
            await chrome.storage.local.set({ [key]: prefs });
          }
        } else {
          cfg.allEnabled = false;
          cfg.windows = action === 'enable' ? Object.fromEntries((await currentConversationWindows()).map(id => [id, true])) : {};
          cfg.executionEpoch += 1;
          if (action === 'enable') cfg.executionPaused = false;
        }
        await chrome.storage.local.set({ [C.SETTINGS_KEY]: C.normalizeSettings(cfg) });
      });
      void notify(true, Number.isInteger(targetWindowId) ? targetWindowId : undefined);
      return { ok: true, action, windowId: targetWindowId, settings: await settings() };
    }
    if (action === 'check') {
      if (Number.isInteger(params.tabId)) {
        const tab = await chrome.tabs.get(params.tabId);
        await chrome.scripting.executeScript({ target: { tabId: params.tabId }, files: contentFiles(tab.url) });
        await chrome.tabs.sendMessage(params.tabId, { type: 'AIH_CHECK_NOW' });
        return { ok: true, action: 'check', tabId: params.tabId };
      }
      await notify(true, Number.isInteger(params.windowId) ? params.windowId : undefined);
      return { ok: true, action: 'check', windowId: params.windowId ?? null };
    }
    if (action === 'reload') {
      setTimeout(() => chrome.runtime.reload(), 150);
      return { ok: true, action: 'reload' };
    }
    throw new Error(`Unknown helper action: ${action}`);
  },
};
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'ai-helper-v2-heartbeat') {
    void notify(false);
    globalThis.AIHelperBridge?.kick();
  }
});
async function reinjectOpenAiTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      const url = tab?.url || '';
      if (!tab?.id || tab.discarded || !C.isSupportedUrl(url)) continue;
      void chrome.scripting.executeScript({ target: { tabId: tab.id }, files: contentFiles(url) })
        .then(() => chrome.tabs.sendMessage(tab.id, { type: 'AIH_CONFIG' }))
        .catch(() => {});
    }
  } catch {}
}
chrome.runtime.onInstalled.addListener(() => { void ready.then(() => { notify(true); globalThis.AIHelperBridge?.kick(); void reinjectOpenAiTabs(); }); });
chrome.runtime.onStartup.addListener(() => { void ready.then(() => mutate(async () => {
  const config = await settings(); config.windows = {};
  const stored = await chrome.storage.local.get(null);
  const restored = Object.fromEntries(Object.entries(stored).filter(([key, value]) => key.startsWith(JOB) && value?.phase !== 'confirmed').map(([key, value]) => [key, { ...value, restoreAllowed: true }]));
  await chrome.storage.local.remove(Object.keys(stored).filter(key => key.startsWith(REF)));
  await chrome.storage.local.set({ [C.SETTINGS_KEY]: config, ...restored });
})).then(() => { notify(true); globalThis.AIHelperBridge?.kick(); void reinjectOpenAiTabs(); }); });
void ready.then(() => { globalThis.AIHelperBridge?.kick(); void reinjectOpenAiTabs(); });
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === 'complete' && C.isSupportedUrl(tab.url)) {
    void chrome.scripting.executeScript({ target: { tabId }, files: contentFiles(tab.url) }).then(() => chrome.tabs.sendMessage(tabId, { type: 'AIH_CONFIG' })).catch(() => {});
  }
});
