(function () {
  'use strict';
  const C = globalThis.AIHelperCore;
  if (!C || !C.isGeminiUrl(location.href) || window.top !== window) return;
  const previous = globalThis.__aiHelperGemini;
  if (previous?.version === C.VERSION && previous.alive()) return;
  previous?.dispose();

  const runtime = chrome.runtime;
  let active = true;
  let pending = null;
  let busy = false;
  let queued = false;
  let pageKey = C.pageKey(location.href);
  let lastStatus = null;
  let bridgeMutation = false;
  let commandEpoch = 0;
  let commandDeadline = null;
  let commandAgentTimerGuard = null;
  let autoStopUserId = null;
  let wellbeingDismissal = null;
  const wellbeingClicked = new WeakSet();
  let observedMode = null;
  const observedModeStorageKey = 'aih:gemini-observed-mode';
  let observedEffort = null;
  let activeModelMenu = null;
  let agentTimerHandle = null;
  let agentTimerSignature = null;
  let agentTimerRunning = false;
  let agentTimerPending = null;
  let agentTimerSyncEpoch = 0;
  const messageIds = new WeakMap();
  let messageSequence = 0;
  const pendingActions = new Map();
  const handled = new Map();
  const completedCards = new Set();
  const USER_TURN_SELECTOR = 'user-query, [data-test-id="user-query"]';
  const ASSISTANT_TURN_SELECTOR = 'model-response, [data-test-id="model-response"]';
  const TURN_SELECTOR = USER_TURN_SELECTOR + ', ' + ASSISTANT_TURN_SELECTOR;
  const owner = { version: C.VERSION, alive, dispose };
  globalThis.__aiHelperGemini = owner;
  const controls = 'button, [role="button"], input[type="button"], input[type="submit"], input[type="checkbox"], [role="checkbox"], [role="menuitem"], [role="menuitemcheckbox"]';
  const excluded = 'pre, code, blockquote, textarea, [contenteditable="true"], nav, aside, [role="navigation"]';
  const WELLBEING_SELECTOR = 'digital-wellbeing-nudge, .digital-wellbeing-nudge-container';
  const UI_DIALOG_SELECTOR = 'mat-dialog-container, dialog[open], [role="dialog"], [role="alertdialog"]';
  const UI_BACKDROP_SELECTOR = '.cdk-overlay-backdrop, .cdk-overlay-dark-backdrop';
  const permissionHeading = /(?:let|allow)\s+Gemini\s+(?:to\s+)?(?:use|access|run|share\s+information)\b|(?:允许|允許|让|讓)\s*Gemini\s*(?:使用|访问|存取|执行|執行|调用|調用|(?:共享|分享|共用)\s*(?:信息|資訊))/i;

  function alive() { return active && Boolean(runtime.id) && globalThis.__aiHelperGemini === owner; }
  function currentPage() {
    const next = C.pageKey(location.href);
    if (next !== pageKey) { resetReply(); continuationPending = null; autoStopUserId = null; observedMode = null; observedEffort = null; pageKey = next; lastStatus = null; pendingActions.clear(); handled.clear(); completedCards.clear(); stopAgentTimer(); void syncAgentTimer(); }
    return pageKey;
  }
  function visible(node) {
    if (!(node instanceof HTMLElement) || !node.isConnected || node.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  function label(node) {
    const associated = node.getAttribute('aria-labelledby');
    const labelled = associated ? associated.split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ') : '';
    const nativeLabels = Array.from(node.labels || []).map(item => item.innerText).join(' ');
    return (C.stripButtonShortcut || C.normalizeText)(node.getAttribute('aria-label') || labelled || nativeLabels || node.innerText || node.value || node.getAttribute('title'));
  }
  function always(labelText) { return /^(始终允许|總是允許|总是允许|一律允許|always allow)$/i.test(labelText); }
  function allowed(labelText) { return always(labelText) || /^(允许|允許|允许一次|允許一次|allow|allow once)$/i.test(labelText); }
  function checked(node) { return node.matches('input[type="checkbox"]') ? node.checked : node.getAttribute('aria-checked') === 'true'; }
  function permissionCard(node) {
    if (node.closest(excluded)) return null;
    const boundary = 'main, [role="main"], ' + USER_TURN_SELECTOR + ', [data-message-author-role="user"], rich-textarea, textarea, [contenteditable="true"]';
    const denies = container => Array.from(container.querySelectorAll('button, [role="button"]')).filter(item => visible(item) && /^(不允许|不允許|拒绝|拒絕|取消|do not allow|don['’]t allow|deny|decline|cancel)$/i.test(label(item)));
    let group = node.parentElement;
    let deny = null;
    for (let depth = 0; group && group !== document.body && depth < 3; depth++, group = group.parentElement) {
      if (group.matches(boundary) || group.querySelector(boundary)) return null;
      if (group.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"], pre, code, section, article, [role="dialog"], [role="alertdialog"]')) return null;
      const buttons = denies(group);
      if (buttons.length > 1) return null;
      if (buttons.length === 1) { deny = buttons[0]; break; }
    }
    if (!deny) return null;
    for (let card = group, depth = 0; card && card !== document.body && depth < 4; depth++, card = card.parentElement) {
      if (card.matches(boundary) || card.querySelector(boundary)) return null;
      const buttons = denies(card);
      if (buttons.length !== 1 || buttons[0] !== deny) return null;
      const copy = card.cloneNode(true);
      copy.querySelectorAll('pre, code, blockquote, textarea, [contenteditable], script, style').forEach(item => item.remove());
      if (permissionHeading.test(copy.textContent)) return card;
      if (card.matches('dialog, [role="dialog"], [role="alertdialog"]')) return null;
    }
    return null;
  }
  function candidates() {
    const found = [];
    for (const card of completedCards) if (!card.isConnected || !visible(card)) completedCards.delete(card);
    for (const [node, card] of handled) if (!node.isConnected || !card.isConnected || !visible(card)) handled.delete(node);
    for (const node of document.querySelectorAll(controls)) {
      if (!allowed(label(node)) || !visible(node) || node.matches(':disabled, [aria-disabled="true"]') || checked(node)) continue;
      const card = permissionCard(node);
      if (card && !completedCards.has(card) && !pendingActions.has(card)) found.push({ node, card, text: label(node) });
    }
    return found.filter(item => handled.get(item.node) !== item.card).sort((a, b) => Number(always(b.text)) - Number(always(a.text)));
  }
  function report(code, message) {
    if (!alive()) return;
    const key = currentPage();
    if (lastStatus?.pageKey === key && lastStatus.code === code && lastStatus.message === message) return;
    lastStatus = { pageKey: key, code, message, at: Date.now() };
    void runtime.sendMessage({ type: 'AIH_STATUS', ...lastStatus }).catch(failed);
  }
  function failed(error) {
    if (!runtime.id || /Extension context invalidated/i.test(error.message || '')) { dispose(); return; }
    console.warn('AI 辅助 Gemini：' + (error.message || String(error)));
  }
  function normalizeContinuationText(value, keepTool = false) {
    const text = String(value || '').normalize('NFKC')
      .replace(/\r\n?/g, '\n').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/^[\t ]*```[^\n]*\n/gm, '')
      .replace(/^[\t ]*(?:>[\t ]*)+/gm, '')
      .replace(/^[\t ]*(?:[-+•][\t ]+|\d+[.)、][\t ]*)/gm, '')
      .replace(/[*_`]/g, '')
      .replace(/繼/g, '继').replace(/續/g, '续');
    // Apply the same tool normalization before intent, negation and task-anchor checks.
    return keepTool ? text : text.replace(/@?\s*Desktop\s*Commander\s*Remote\s*Mcp\b/giu, ' ');
  }
  function requestsContinuation(value) {
    const text = normalizeContinuationText(value);
    const signals = [
      /(?:回\s*复|回\s*覆|答\s*复|输\s*入|发\s*送)\s*(?:(?:我|一下|一句|一个|两个字|这两个字|(?:以下|下列)(?:内容|文字)|内容|文字|消息)\s*)*[\s\p{P}\p{S}]*继\s*续\s*[」』”"'’】\])]?\s*(?=$|[\n，,。.!！?？;；:：|]|即可|就(?:行|好|能|可以|会)|便可|(?:之)?后|(?:这)?两个字|我(?:就|会))/gu,
      /(?:^|[\n。.!！?？;；])\s*(?:[-+>#•]\s*)*[「『“"'‘【\[(]?\s*继\s*续\s*[」』”"'’】\])]?(?=\s*(?:[\n。.!！?？;；]|$))/gu
    ];
    return signals.some(signal => Array.from(text.matchAll(signal)).some(match => {
      const prefix = text.slice(0, match.index + match[0].indexOf('继'))
        .split(/[。.!！?？;；]/u).at(-1).replace(/[\s\p{P}\p{S}]+/gu, '');
      if (/(?:不(?:需要|需|必|用|要|再|能|可|应|会|允许)|无(?:需|须|法)|请勿|勿|(?:^|请|你|您|先|还|也|暂时|最好|千万)别|禁止|避免)(?:你|您|我|给我|向我|再|再次|重复|手动|自动|主动|额外|现在|立即|直接|任何|回复|回覆|答复|输入|发送|一下|一句|一个|这?两个字|以下|下列|内容|文字|消息)*$/u.test(prefix)) return false;
      const lead = text.slice(0, match.index).split(/\n\s*\n|[。.!！?？;；]/u).at(-1)
        .replace(/[\s\p{P}\p{S}]+/gu, '');
      if (/(?:示例|例子|例如|比如|引用|原文|历史(?:记录|消息|回复)|(?:上次|之前|此前|刚才)的?(?:回复|消息|内容))(?:为|是|如下)?(?:请|你|您|只需|只要)*$/u.test(lead)) return false;
      return !/(?:刚才|此前|之前|上次|曾经|已经)(?:我|你|您|用户)?(?:回复|回覆|答复|输入|发送)$/u.test(prefix);
    }));
  }
  function toolMentionState(value) {
    const text = normalizeContinuationText(value, true).replace(/\s+/gu, '');
    const blocked = /(?:不(?:需要|需|必|用|要|再|允许)|无(?:需|须)|请勿|禁止|别)(?:再|重新|再次|自动|尝试|帮我|为我|手动|去|进行)*(?:挂载|加载|接入|绑定|启用|连接|提及|补发|发送|回复|恢复|继续)/u.test(text);
    const missing = text.split(/[。.!！?？;；]/u).some(clause => {
      if (!/(?:当前|目前|现在|本轮|本次|这(?:一)?轮|这次|此轮|(?:本|此|这个|这段)(?:会话|对话|聊天|上下文))/u.test(clause)) return false;
      if (/(?:示例|例子|例如|比如|引用|原文|历史(?:记录|消息|回复)|日志)[：:]|(?:此前|之前|先前|原先|当时|曾经|上次|上一轮)|(?:问题|情况)(?:现)?已(?:经)?(?:解决|恢复)|(?:现已|已恢复)(?:成功)?挂载/u.test(clause)) return false;
      if (/(?:如果|假如|假设|一旦|是否|是不是)[^，,:：]{0,80}(?:尚未|未|没有|没能)(?:成功)?(?:挂载|加载|接入|绑定|启用)|(?:并非|不是|并不是)(?:尚未|未|没有)(?:成功)?(?:挂载|加载|接入|绑定|启用)/u.test(clause)) return false;
      return /(?:尚未|并未|未|没有|没能)(?:成功)?(?:挂载|加载|接入|绑定|启用)(?:上|这个|该|工具|连接器|[:：，,])*@?DesktopCommanderRemoteMcp\b/iu.test(clause) ||
        /DesktopCommanderRemoteMcp\b(?:工具|连接器)?(?:在|于)?(?:当前|目前|现在|本轮|本次|这(?:一)?轮|本会话|当前会话|当前对话)?(?:会话|对话|聊天|上下文)?(?:仍然|仍|还)?(?:尚未|并未|未|没有|没能)(?:成功)?(?:被)?(?:挂载|加载|接入|绑定|启用)/iu.test(clause);
    });
    return missing ? (blocked ? 'blocked' : 'missing') : null;
  }
  function toolMentionTask(messages) {
    const task = messages.filter(item => item.role === 'user' &&
      normalizeContinuationText(item.text).replace(/[\s\p{P}\p{S}]+/gu, '') !== '继续').at(-1);
    return task && !/:session-\d+$/u.test(task.id) ? task.id + ':' + C.hash(task.text) : null;
  }
  const continuation = '继续 @Desktop Commander Remote Mcp';
  let candidate = null;
  let continuationPending = null;
  let settleTimer;
  function resetReply() {
    clearTimeout(settleTimer);
    candidate = null;
  }
  async function continueReply(manual) {
    if (bridgeMutation || agentTimerRunning || continuationPending !== null) return;
    if (C.isGeminiAgentUrl(pageKey) && agentTimerStopped(pageKey)) return;
    const messages = bridgeMessages();
    const latestUserId = messages.filter(item => item.role === 'user').at(-1)?.id || 'no-user';
    if (autoStopUserId !== null) {
      if (!manual && latestUserId === autoStopUserId) return;
      autoStopUserId = null;
    }
    const latest = messages.at(-1);
    const reply = Array.from(document.querySelectorAll(TURN_SELECTOR)).at(-1);
    if (latest?.role !== 'assistant' || latest.id.includes(':session-') ||
        !reply?.matches(ASSISTANT_TURN_SELECTOR) || !visible(reply) || bridgeGenerating()) return resetReply();
    const text = latest.text;
    const toolState = toolMentionState(text);
    if (toolState === 'blocked') return resetReply();
    const needsTool = toolState === 'missing';
    if (!needsTool && !requestsContinuation(text)) return resetReply();
    const toolKey = 'aih:tool-mention:' + pageKey;
    const toolTask = needsTool ? toolMentionTask(messages) : null;
    if (needsTool && !toolTask) {
      resetReply();
      report('gemini-tool-waiting', '等待当前任务消息就绪');
      return;
    }
    if (needsTool && (sessionStorage.getItem(toolKey) === toolTask || localStorage.getItem(sharedToolKey(pageKey, toolTask)) === toolTask)) {
      resetReply();
      report('gemini-tool-unavailable', '已补发工具提及，本轮仍未挂载，请检查工具连接');
      return;
    }
    const key = 'aih:continued:' + pageKey;
    const token = latest.id + ':' + C.hash(text);
    if (sessionStorage.getItem(key) === token || localStorage.getItem(sharedContinuationKey(pageKey, latest.id)) !== null) return resetReply();
    if (candidate?.reply !== reply || candidate.token !== token) {
      resetReply();
      candidate = { reply, token, ready: false };
      settleTimer = setTimeout(() => { if (candidate?.token === token) { candidate.ready = true; schedule(); } }, 800);
      return;
    }
    const settled = reply.getAttribute('data-turn-status') === 'settled' ||
      Array.from(reply.querySelectorAll('message-actions, .response-actions, [data-testid="chat-response-action-bar"], button[aria-label*="复制"], button[aria-label*="Copy" i]')).some(visible);
    if (!candidate.ready || !settled) return;
    const editor = bridgeComposer();
    if (!editor || editor.innerText.trim() || bridgeHasMentionChip(editor) || bridgeAutoDraftBlocked()) return;
    const commandKey = currentPage();
    resetReply();
    continuationPending = token;
    try {
      const result = await runtime.sendMessage({
        type: 'AIH_GEMINI_CONTINUE',
        continuationGuard: { pageKey: commandKey, sourceAssistantId: latest.id, token, toolTask }
      });
      const alreadyHandled = result?.code === 'CONTINUATION_ALREADY_HANDLED';
      report(result?.submitted ? 'gemini-continue' : alreadyHandled ? 'gemini-continue-handled' : 'gemini-unconfirmed',
        result?.submitted ? '已发送“' + (C.isGeminiAgentUrl(commandKey) ? '继续' : continuation) + '”' :
          alreadyHandled ? '当前回复已续发，已跳过重复发送' : result?.error || '未确认发送，请检查对话');
    } catch (error) {
      report('gemini-unconfirmed', error.message || '未确认发送，请检查对话');
    } finally {
      if (continuationPending === token) continuationPending = null;
    }
  }
  const bridgeSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function bridgeError(code, message) { return Object.assign(new Error(message), { code }); }
  // The existing browser-wide Gemini focus queue serializes the check/write
  // immediately before clicking. Persist that click for every tab of the feed.
  function sharedContinuationKey(key, assistantId) { return 'aih:continued-source:' + key + ':' + assistantId; }
  function sharedToolKey(key, task) { return 'aih:tool-task:' + key + ':' + task; }
  // ARIA hiding behind a modal affects interaction, not whether a task is running.
  function bridgeUiVisible(node, backdrop = false, closing = false) {
    if (!(node instanceof HTMLElement) || !node.isConnected || node.closest('[hidden]')) return false;
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          (!backdrop && !closing && Number(style.opacity) === 0)) return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && (!backdrop || closing || getComputedStyle(node).pointerEvents !== 'none');
  }
  function wellbeingSurfacePresent(record) {
    // A fading dialog/backdrop still owns layout and focus until its normal
    // close lifecycle removes or hides it. Opacity/pointer events are not a receipt.
    return bridgeUiVisible(record.root, false, true) || bridgeUiVisible(record.dialog, false, true) ||
      record.backdrops.some(node => bridgeUiVisible(node, true, true));
  }
  function bridgeUiBlockState() {
    if (wellbeingDismissal && !wellbeingDismissal.pending && !wellbeingSurfacePresent(wellbeingDismissal)) wellbeingDismissal = null;
    const eligible = node => !node.closest(TURN_SELECTOR + ', pre, code, blockquote, textarea, [contenteditable="true"], nav, aside, [role="navigation"]');
    const roots = [...new Set(Array.from(document.querySelectorAll(WELLBEING_SELECTOR))
      .filter(node => eligible(node) && bridgeUiVisible(node))
      .map(node => {
        const host = node.closest('digital-wellbeing-nudge');
        return host && bridgeUiVisible(host) ? host : node;
      }))];
    const dialogs = Array.from(document.querySelectorAll(UI_DIALOG_SELECTOR)).filter(node => eligible(node) && bridgeUiVisible(node));
    const backdrops = Array.from(document.querySelectorAll(UI_BACKDROP_SELECTOR)).filter(node => eligible(node) && bridgeUiVisible(node, true));
    const retained = wellbeingDismissal?.key === C.pageKey(location.href) &&
      (wellbeingDismissal.pending || wellbeingSurfacePresent(wellbeingDismissal)) ? wellbeingDismissal : null;
    const blocked = (reason, node, text = null) => ({
      uiBlocked: true, uiBlockReason: reason,
      uiBlockText: text || C.normalizeText(node?.innerText || node?.getAttribute('aria-label') || '').slice(0, 240) || null
    });
    if (roots.length > 1) return blocked('dialog', roots[0]);
    const root = roots[0] || retained?.root;
    if (root) {
      const previous = retained?.root === root ? retained : null;
      const dialog = previous?.dialog || root.closest('mat-dialog-container, dialog, [role="dialog"], [role="alertdialog"]');
      const overlay = previous?.overlay || root.closest('.cdk-overlay-container');
      const otherDialog = dialogs.find(node => node !== dialog && !node.contains(root) && !root.contains(node));
      if (otherDialog) return blocked('dialog', otherDialog);
      const ownedBackdrops = overlay ? backdrops.filter(node => overlay.contains(node)) : [];
      if (ownedBackdrops.length > 1 || backdrops.length !== ownedBackdrops.length ||
          (previous?.clicked && ownedBackdrops.some(node => !previous.backdrops.includes(node)))) {
        return blocked('backdrop', null);
      }
      const text = previous?.error || previous?.uiBlockText || null;
      return { ...blocked('wellbeing-nudge', root, text), root, dialog, overlay,
        backdrops: previous?.clicked ? previous.backdrops : ownedBackdrops };
    }
    if (dialogs.length) return blocked('dialog', dialogs[0]);
    if (backdrops.length) return blocked('backdrop', null);
    return { uiBlocked: false, uiBlockReason: null, uiBlockText: null };
  }
  function bridgeUiSnapshot(state = bridgeUiBlockState()) {
    return { uiBlocked: state.uiBlocked, uiBlockReason: state.uiBlockReason, uiBlockText: state.uiBlockText };
  }
  function bridgeUiFailure(code, error, state = bridgeUiBlockState(), dismissed = false) {
    return { ok: false, dismissed, ...bridgeUiSnapshot(state), code, error };
  }
  function bridgeAssertUiReady() {
    const state = bridgeUiBlockState();
    if (state.uiBlocked) throw Object.assign(bridgeError('UI_BLOCKED', state.uiBlockText || '页面有弹窗或遮罩，请先处理'), bridgeUiSnapshot(state));
  }
  async function bridgeDismissWellbeing(key, epoch, params = {}) {
    let run = null;
    const automatic = Boolean(params.automatic || params.continuationGuard || params.agentTimerGuard);
    const guard = () => {
      bridgeGuard(key, epoch);
      if (params.continuationGuard) bridgeAssertContinuation(params.continuationGuard, key, epoch);
      if (automatic && (run?.cancelled ||
          (C.isGeminiAgentUrl(key) && agentTimerStopped(key)) ||
          autoStopUserId === (bridgeMessages().filter(item => item.role === 'user').at(-1)?.id || 'no-user'))) {
        throw bridgeError('COMMAND_CANCELLED', '自动操作已暂停，未继续处理弹窗');
      }
    };
    const requireAutomaticEnabled = async () => {
      if (!automatic) return;
      const state = await runtime.sendMessage({ type: 'AIH_STATE' });
      guard();
      if (!state?.ok || state.pageKey !== key || state.version !== C.VERSION ||
          !state.enabled || state.settings?.executionPaused) {
        throw bridgeError('COMMAND_CANCELLED', '自动操作已暂停，未继续处理弹窗');
      }
    };
    guard();
    const initial = bridgeUiBlockState();
    if (!initial.uiBlocked) return { ok: true, dismissed: false, ...bridgeUiSnapshot(initial) };
    if (initial.uiBlockReason !== 'wellbeing-nudge') return bridgeUiFailure('UI_BLOCKED', initial.uiBlockText || '页面有未识别的弹窗或遮罩，请先处理', initial);
    const screen = bridgeRead({ last: 0 });
    if (screen.authRequired || screen.challengeDetected) {
      return bridgeUiFailure(screen.authRequired ? 'AUTH_REQUIRED' : 'CHALLENGE_DETECTED', '请先完成页面登录或验证', initial);
    }
    await requireAutomaticEnabled();
    guard();
    const refreshed = bridgeUiBlockState();
    if (!refreshed.uiBlocked) return { ok: true, dismissed: false, ...bridgeUiSnapshot(refreshed) };
    if (refreshed.uiBlockReason !== 'wellbeing-nudge' || refreshed.root !== initial.root) {
      return bridgeUiFailure('UI_BLOCKED', '弹窗已变化，未点击确认', refreshed);
    }
    if (wellbeingDismissal?.root === initial.root && wellbeingDismissal.error) {
      return bridgeUiFailure(wellbeingDismissal.code, wellbeingDismissal.error);
    }
    if (wellbeingClicked.has(initial.root)) {
      return bridgeUiFailure('WELLBEING_DISMISS_UNCONFIRMED', '已点击休息提醒的确认按钮，尚未确认关闭，未重复点击');
    }
    run = { ...refreshed, key, epoch, automatic, pending: true, clicked: false, cancelled: false, code: null, error: null };
    wellbeingDismissal = run;
    const deadline = Date.now() + 2500;
    const fail = (code, error) => {
      run.code = code;
      run.error = error;
      run.pending = false;
      report('gemini-ui-blocked', error);
      return bridgeUiFailure(code, error);
    };
    const finish = dismissed => {
      run.pending = false;
      if (wellbeingDismissal === run) wellbeingDismissal = null;
      const after = bridgeUiBlockState();
      if (after.uiBlocked) return bridgeUiFailure('UI_BLOCKED', after.uiBlockText || '页面仍有其他弹窗或遮罩', after, dismissed);
      if (dismissed) report('gemini-wellbeing-dismissed', '已关闭休息提醒');
      return { ok: true, dismissed, ...bridgeUiSnapshot(after) };
    };
    try {
      const choice = await bridgeWait(() => {
        guard();
        if (!wellbeingSurfacePresent(run)) return { closed: true };
        const current = bridgeUiBlockState();
        if (current.uiBlockReason !== 'wellbeing-nudge' || current.root !== run.root) {
          throw Object.assign(bridgeError('UI_BLOCKED', '弹窗已变化，未点击确认'), bridgeUiSnapshot(current));
        }
        run.dialog = current.dialog;
        run.backdrops = current.backdrops;
        const buttons = Array.from(run.root.querySelectorAll('button, [role="button"]')).filter(node =>
          visible(node) && !node.matches(':disabled, [aria-disabled="true"]') && label(node) === '知道了');
        return buttons.length === 1 ? { button: buttons[0] } : null;
      }, 500);
      guard();
      if (choice?.closed) return finish(false);
      if (!choice) return fail('WELLBEING_DISMISS_UNAVAILABLE', '休息提醒中没有唯一可用的“知道了”按钮，未自动点击');
      const button = choice.button;
      await requireAutomaticEnabled();
      guard();
      if (!wellbeingSurfacePresent(run)) return finish(false);
      const current = bridgeUiBlockState();
      const currentButtons = Array.from(run.root.querySelectorAll('button, [role="button"]')).filter(node =>
        visible(node) && !node.matches(':disabled, [aria-disabled="true"]') && label(node) === '知道了');
      if (current.uiBlockReason !== 'wellbeing-nudge' || current.root !== run.root ||
          currentButtons.length !== 1 || currentButtons[0] !== button) {
        return fail('UI_BLOCKED', '弹窗或确认按钮已变化，未点击');
      }
      run.dialog = current.dialog;
      run.backdrops = current.backdrops;
      wellbeingClicked.add(run.root);
      run.clicked = true;
      button.click();
      const closed = await bridgeWait(() => {
        guard();
        return !wellbeingSurfacePresent(run);
      }, Math.max(0, deadline - Date.now()));
      guard();
      if (!closed) return fail('WELLBEING_DISMISS_UNCONFIRMED', '已点击“知道了”，但休息提醒或遮罩仍在，未重复点击');
      await requireAutomaticEnabled();
      guard();
      return finish(true);
    } finally {
      run.pending = false;
      if (wellbeingDismissal === run && !run.clicked && !run.error) wellbeingDismissal = null;
    }
  }
  function bridgeAutoDraftBlocked() {
    const hasDraftAttachment = Array.from(document.querySelectorAll('uploader-file-preview, .file-preview-container:not(:empty)'))
      .some(node => visible(node) && !node.closest(TURN_SELECTOR));
    return hasDraftAttachment || bridgeUiBlockState().uiBlocked;
  }
  function agentTimerStopKey(key) { return 'aih:agent-timer-stopped:' + key; }
  function agentTimerLastClickKey(key) { return 'aih:agent-timer-last-click:' + key; }
  function agentTimerStopped(key) {
    const stopKey = agentTimerStopKey(key), legacy = sessionStorage.getItem(stopKey);
    if (legacy !== null) {
      if (localStorage.getItem(stopKey) === null) localStorage.setItem(stopKey, legacy);
      sessionStorage.removeItem(stopKey);
    }
    return localStorage.getItem(stopKey) !== null;
  }
  function clearAgentTimerStop(key) {
    sessionStorage.removeItem(agentTimerStopKey(key));
    localStorage.removeItem(agentTimerStopKey(key));
  }
  function suspendAgentTimer(key, reason = 'stopped') {
    localStorage.setItem(agentTimerStopKey(key), reason);
    sessionStorage.removeItem(agentTimerStopKey(key));
    if (C.pageKey(location.href) === key) stopAgentTimer();
  }
  function agentTimerSettingsSignature(settings) {
    return settings.geminiAgentTimerSeconds + ':' + C.hash(String(settings.geminiAgentTimerText || ''));
  }
  function bridgeAssertAgentTimer(guard, key, epoch) {
    if (!guard || typeof guard !== 'object' || Array.isArray(guard) ||
        !['pageKey', 'signature', 'token'].every(name => typeof guard[name] === 'string' && guard[name]) ||
        !Number.isSafeInteger(guard.epoch)) {
      throw bridgeError('AGENT_TIMER_REQUEST_INVALID', 'Agent 定时发送缺少本轮依据');
    }
    if (!C.isGeminiAgentUrl(key) || guard.pageKey !== key || C.pageKey(location.href) !== key ||
        guard.epoch !== epoch || epoch !== commandEpoch) {
      throw bridgeError('AGENT_TIMER_STALE', 'Agent 页面或执行轮次已变化，已取消定时发送');
    }
    if (agentTimerStopped(key)) throw bridgeError('AGENT_TIMER_STOPPED', '当前 Agent 对话的自动发送已停止');
    const run = agentTimerPending;
    if (!agentTimerRunning || !run || run.pageKey !== key || run.epoch !== epoch ||
        run.signature !== guard.signature || agentTimerSignature !== guard.signature || run.token !== guard.token) {
      throw bridgeError('AGENT_TIMER_STALE', 'Agent 定时发送已失效，未重复发送');
    }
    if (continuationPending !== null) throw bridgeError('BRIDGE_BUSY', '当前页面正在处理自动继续');
    const currentMessages = bridgeMessages();
    if (bridgeGenerating() || currentMessages.filter(item => item.role === 'user').at(-1)?.id !== run.sourceUserId ||
        currentMessages.filter(item => item.role === 'assistant').at(-1)?.id !== run.sourceAssistantId) {
      throw bridgeError('AGENT_TIMER_STALE', 'Agent 对话已更新，本轮定时发送已取消');
    }
    const lastClick = Number(localStorage.getItem(agentTimerLastClickKey(key)) || 0);
    const intervalMs = Number(guard.signature.split(':', 1)[0]) * 1000;
    if (lastClick && Date.now() - lastClick < intervalMs) {
      throw bridgeError('AGENT_TIMER_COOLDOWN', '当前 Agent 对话本轮已发送，等待下一周期');
    }
    return run;
  }
  function bridgeGuard(key, epoch) {
    if (!alive()) throw bridgeError('EXTENSION_UPDATED', 'AI 辅助已更新，请重新读取页面');
    if (epoch !== commandEpoch) throw bridgeError('COMMAND_CANCELLED', '操作已停止');
    if (commandDeadline !== null && Date.now() >= commandDeadline) throw bridgeError('COMMAND_DEADLINE_EXCEEDED', '操作已超时，请读取页面核对状态');
    if (C.pageKey(location.href) !== key) throw bridgeError('PAGE_CHANGED', '对话已切换，操作已中止');
    if (commandAgentTimerGuard) bridgeAssertAgentTimer(commandAgentTimerGuard, key, epoch);
  }
  async function bridgeWait(predicate, timeout = 4000) {
    const deadline = Date.now() + timeout;
    do {
      const result = predicate();
      if (result) return result;
      await bridgeSleep(100);
    } while (Date.now() < deadline && alive());
    return null;
  }
  function bridgeComposer() {
    const standard = Array.from(document.querySelectorAll('rich-textarea [contenteditable="true"][role="textbox"]')).find(visible);
    if (standard) return standard;
    // Gemini's current standard chat composer no longer wraps its textbox in
    // rich-textarea; it exposes a prompt-input contenteditable directly.
    const current = Array.from(document.querySelectorAll('[contenteditable="true"][role="textbox"], [contenteditable="true"][data-test-id="prompt-input"]')).find(node =>
      visible(node) && (node.matches('[data-test-id="prompt-input"]') ||
        /^(问问 Gemini|Ask Gemini|Message Gemini)$/i.test(C.normalizeText(node.getAttribute('aria-label') || node.getAttribute('data-placeholder') || '')))
    );
    if (current) return current;
    if (C.isGeminiAgentUrl(location.href)) {
      return Array.from(document.querySelectorAll('[contenteditable="true"]')).find(node =>
        visible(node) && /^(问问 Gemini|Ask Gemini|Message Gemini)$/i.test(C.normalizeText(node.getAttribute('aria-label') || ''))
      ) || null;
    }
    return null;
  }
  function bridgeControl(node) {
    return visible(node) && !node.closest(TURN_SELECTOR + ', nav, aside, [role="navigation"]') &&
      !node.matches(':disabled, [aria-disabled="true"]');
  }
  function bridgeStopControls(interactive = true) {
    return Array.from(document.querySelectorAll('button')).filter(node => (interactive ? visible(node) : bridgeUiVisible(node)) &&
      !node.closest(TURN_SELECTOR + ', nav, aside, [role="navigation"]') &&
      (/^(停止(?:回答|生成|响应|回應|任务|任務)?|stop(?: responding| response| generating| generation| task)?)$/i.test(label(node)) ||
       node.matches('button.stop, button.stop-button')));
  }
  function bridgeStopButton() {
    return bridgeStopControls().find(node => !node.matches(':disabled, [aria-disabled="true"]')) || null;
  }
  function bridgeGenerating() {
    if (bridgeStopControls(false).length) return true;
    const last = Array.from(document.querySelectorAll(TURN_SELECTOR)).at(-1);
    const latest = Array.from(document.querySelectorAll(ASSISTANT_TURN_SELECTOR)).at(-1);
    const status = latest?.getAttribute('data-turn-status');
    if (C.isGeminiAgentUrl(location.href) && document.querySelector('[data-testid="vega-turn-list"]')) {
      if (last?.matches(USER_TURN_SELECTOR)) return true;
    }
    return Boolean(status ? status !== 'settled' : latest && Array.from(latest.querySelectorAll('[aria-busy="true"], .loading-indicator')).some(node => bridgeUiVisible(node)));
  }
  function bridgeSendReady(node) {
    if (!(node instanceof HTMLElement) || !node.isConnected) return false;
    if (node.closest(TURN_SELECTOR + ', nav, aside, [role="navigation"]')) return false;
    if (node.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    if (node.matches(':disabled, [aria-disabled="true"], .stop, .stop-button')) return false;
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    }
    return true;
  }
  function bridgeSendButton() {
    const sendName = /^(发送(?:消息)?|傳送(?:訊息)?|send(?: message)?|send prompt)$/i;
    const isSendControl = node => {
      const name = C.normalizeText(node.getAttribute('aria-label') || node.getAttribute('title') || label(node));
      const testId = String(node.getAttribute('data-test-id') || node.getAttribute('data-testid') || '').toLowerCase();
      return sendName.test(name) || /(^|[-_])send([-_]|$)/.test(testId);
    };
    const isUsable = node => node instanceof HTMLElement && node.isConnected && visible(node) &&
      !node.matches(':disabled, [aria-disabled="true"], .stop, .stop-button') &&
      !node.closest('[hidden], [inert], [aria-hidden="true"], ' + TURN_SELECTOR + ', nav, aside, [role="navigation"]');
    // Work mode renders the active editor and submit control inside a region.
    // Search from the active editor first; do not reject that region wrapper.
    const editor = bridgeComposer();
    for (let scope = editor?.parentElement; scope && scope !== document.body; scope = scope.parentElement) {
      const candidate = Array.from(scope.querySelectorAll('button, [role="button"]'))
        .find(node => isSendControl(node) && isUsable(node));
      if (candidate) return candidate;
    }
    return Array.from(document.querySelectorAll('button, [role="button"]'))
      .find(node => isSendControl(node) && isUsable(node)) || null;
  }
  function bridgeModelButton() {
    return Array.from(document.querySelectorAll('button[data-test-id="bard-mode-menu-button"], button.input-area-switch')).find(bridgeControl) || null;
  }
  function bridgeModelLabel(node = bridgeModelButton()) {
    if (!node) return null;
    return C.normalizeText(node.getAttribute('aria-label') || label(node)).replace(/^(?:已选模型|已選模型|Selected model)\s*[:：]\s*/i, '').replace(/\s*keyboard_arrow_down\s*$/i, '').trim();
  }
  function rememberMode(key, mode) {
    if (!['chat', 'work'].includes(mode) || (observedMode?.key === key && observedMode.mode === mode)) return;
    observedMode = { key, mode };
    sessionStorage.setItem(observedModeStorageKey, JSON.stringify(observedMode));
  }
  function rememberedMode(key) {
    if (observedMode?.key === key) return observedMode.mode;
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(observedModeStorageKey) || 'null'); }
    catch { return null; }
    if (saved?.key !== key || !['chat', 'work'].includes(saved.mode)) return null;
    observedMode = { key, mode: saved.mode };
    return observedMode.mode;
  }
  function bridgeModeState() {
    const buttons = Array.from(document.querySelectorAll('gem-segmented-button button, [role="tablist"] [role="tab"]')).filter(visible);
    const modes = buttons.map(node => ({
      node, label: label(node),
      mode: /^(对话|對話|chat)$/i.test(label(node)) ? 'chat' : /^(任务|任務|tasks?)$/i.test(label(node)) ? 'work' : null,
      selected: node.getAttribute('aria-pressed') === 'true' || node.getAttribute('aria-selected') === 'true',
      disabled: node.matches(':disabled, [aria-disabled="true"]')
    })).filter(item => item.mode);
    const selected = modes.find(item => item.selected);
    const key = C.pageKey(location.href);
    const transcript = document.querySelector('article[aria-label="对话"], article[aria-label="Conversation"]');
    if (selected) rememberMode(key, selected.mode);
    const isWorkPath = C.isGeminiAgentUrl(location.href) || /^\/work(?:\/|$)/i.test(location.pathname);
    return {
      mode: selected?.mode || (isWorkPath ? 'work' : null) ||
        rememberedMode(key) || (bridgeComposer() ? 'chat' : null),
      switchAvailable: modes.some(item => !item.disabled),
      options: modes.map(({ node, ...item }) => item)
    };
  }
  function bridgeExtractHiddenText(el) {
    const clone = el.cloneNode(true);
    for (const junk of clone.querySelectorAll('style, script, noscript, svg, mat-icon, button, .code-block-decoration, .buttons-container')) {
      junk.remove();
    }
    for (const br of clone.querySelectorAll('br')) br.replaceWith('\n');
    for (const cell of clone.querySelectorAll('td, th')) cell.append('\t');
    for (const block of clone.querySelectorAll('p, li, tr, pre, blockquote, h1, h2, h3, h4, h5, h6, hr')) {
      block.append('\n');
    }
    return (clone.textContent || '')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  function bridgeExtractElementText(el) {
    const visible = (el.innerText || '').trim();
    if (visible && !el.querySelector('.pending')) return visible;
    const fallback = bridgeExtractHiddenText(el);
    return fallback.length > visible.length ? fallback : visible;
  }
  function bridgeMessageText(node) {
    if (node.matches(ASSISTANT_TURN_SELECTOR)) {
      const bubbles = Array.from(node.querySelectorAll('[data-testid="vega-response-bubble"]'));
      if (bubbles.length) {
        return bubbles.map(bubble => bubble.getAttribute('data-vega-quote-text') ?? bridgeExtractElementText(bubble)).filter(Boolean).join('\n\n');
      }
      const rawNodes = [
        ...node.querySelectorAll('[data-inline-copy-host]'),
        ...node.querySelectorAll('message-content .markdown'),
        ...node.querySelectorAll('message-content')
      ];
      const extracted = [];
      for (const el of rawNodes) {
        if (!el || extracted.some(item => item.el === el || item.el.contains(el) || el.contains(item.el))) continue;
        const chunk = bridgeExtractElementText(el);
        if (chunk) extracted.push({ el, text: chunk });
      }
      const containers = extracted.map(item => item.el);
      const text = extracted.map(item => item.text).filter(Boolean).join('\n\n');
      const links = new Map();
      for (const el of containers) {
        for (const link of el.querySelectorAll('a[href]') || []) {
          if (/^https?:/.test(link.href) && !text.includes(link.href)) {
            links.set(link.href, C.normalizeText(link.innerText || link.textContent || '') + ' (' + link.href + ')');
          }
        }
      }
      return text + (links.size ? '\n\n' + Array.from(links.values()).join('\n') : '');
    }
    const query = node.querySelector('[data-testid="user-prompt-content"]') || node.querySelector('.query-text');
    if (!query) return '';
    return Array.from(query.childNodes).filter(child => !(child instanceof Element && child.matches('h5, button')))
      .map(child => child instanceof HTMLElement ? child.innerText : child.textContent).join('\n').trim();
  }
  function bridgeMessages() {
    return Array.from(document.querySelectorAll(TURN_SELECTOR)).map((node, index) => {
      const role = node.matches(USER_TURN_SELECTOR) ? 'user' : 'assistant';
      const turn = node.closest('.conversation-container[id], [data-testid$="turn-exchange"][id]') || node.closest('article div[id]');
      let identity;
      if (C.isGeminiAgentUrl(location.href)) {
        const serverId = value => /^r_[A-Za-z0-9_-]+$/.test(value || '') ? value : null;
        const requestIds = [...new Set(Array.from(node.querySelectorAll('[data-vega-request-id]'))
          .map(child => serverId(child.getAttribute('data-vega-request-id'))).filter(Boolean))];
        // A live tab can retain a client:chat turn key after acknowledgement;
        // its request-id becomes the same durable ID seen after reloading.
        identity = serverId(node.getAttribute('data-vega-request-id')) ||
          (requestIds.length === 1 ? requestIds[0] : null) || serverId(node.getAttribute('data-turn-id'));
      } else {
        identity = turn?.id || node.getAttribute('data-response-id') || node.querySelector('[data-model-response-turn-id]')?.getAttribute('data-model-response-turn-id') || node.querySelector('message-content[id]')?.id;
      }
      if (!identity) {
        if (!messageIds.has(node)) messageIds.set(node, 'session-' + (++messageSequence));
        identity = messageIds.get(node);
      }
      const id = 'gemini:' + role + ':' + identity;
      const turnStatus = node.getAttribute('data-turn-status');
      return { index, role, id, messageId: id, text: bridgeMessageText(node),
        ...(role === 'assistant' && C.isGeminiAgentUrl(location.href)
          ? { settled: turnStatus ? turnStatus === 'settled' : null } : {}) };
    });
  }
  const BRIDGE_NOTICE_BODY = 'pre, code, blockquote, q, textarea, [contenteditable="true"], script, style, ' +
    '[data-inline-copy-host], message-content, .markdown, [data-testid="vega-response-bubble"], ' +
    '[data-testid="user-prompt-content"], .query-text';
  const BRIDGE_ERROR_NOTICE = '[data-testid*="error" i], [data-test-id*="error" i], ' +
    '[data-testid*="rate-limit" i], [data-test-id*="rate-limit" i], ' +
    '.error-message, .error-container, .response-error, .rate-limit-notice';
  const BRIDGE_NOTICE_SELECTOR = '[role="alert"], [role="alertdialog"], [role="status"], [role="banner"], ' + BRIDGE_ERROR_NOTICE;
  const bridgeNoticeObservations = new WeakMap();
  function bridgeNoticeFlags(text) {
    const isExplained429 = /\bexplained\s+http\s+429\b/i.test(text);
    const flags = {
      rateLimited: !isExplained429 && /\brate[ -]?limit(?:ed| exceeded| reached)?\b|too many requests|\b(?:http[\s/:_-]*429|status(?:\s*code)?[\s:=]*429|error[\s:=]*429)\b|(?:usage|message|request|daily|quota)\s+limit\s+(?:reached|exceeded)|(?:reached|exceeded|hit|used up).{0,45}(?:limit|quota)|(?:limit|quota).{0,24}(?:exhausted|exceeded|reached)|已(?:经)?达到.{0,30}(?:限额|上限)|(?:额度|配额|使用次数).{0,20}(?:用尽|耗尽|上限)|(?:请求|访问|操作).{0,10}过于频繁|受到临时限制/i.test(text),
      loadError: /(?:(?:unable|failed)\s+to|could(?:n['’]t| not)|can(?:not|['’]t))\s+load|(?:error|problem)\s+loading\s+(?:this\s+)?(?:conversation|chat|task|history)|(?:无法|未能|不能|未成功)加载|加载.{0,12}(?:失败|错误)|something went wrong|internal server error|bad gateway|service unavailable|server error|\b5\d{2}\b|(?:服务|服务器).{0,12}(?:不可用|错误|故障)|出了点问题|出错了|发生(?:了)?错误/i.test(text),
      interrupted: /(?:connection|network).{0,24}(?:lost|interrupted|disconnected|closed|error)|lost (?:the )?connection|(?:网络|连接).{0,14}(?:中断|断开|断線|错误|异常)|(?:回答|响应|回應).{0,10}中断/i.test(text),
      timeout: /\b(?:timed?\s*out|timeout)\b|超时|逾时|逾時/i.test(text),
      stopped: /^(?:(?:you |you['’]ve )?stopped (?:this |the )?(?:response|generation|task|thinking)|(?:response|generation|task|thinking)(?: was| has been)? (?:stopped|cancelled|canceled)|(?:已停止|停止了)(?:回答|回复|生成|响应|回应|思考|任务)|(?:回答|回复|生成|响应|思考|任务)已停止|(?:你|您)(?:已)?停止了?(?:这个|本次|此)?(?:回答|回复|生成)|已取消(?:回答|回复|生成|任务))(?:[。.!！]|\s*(?:重试|再试一次|retry|try again))?$/i.test(text),
      lengthLimit: /(?:conversation|chat|context).{0,35}(?:too long|length limit|maximum length|limit reached)|(?:reached|exceeded).{0,30}(?:conversation|context|chat).{0,16}(?:length|limit)|(?:对话|對話|聊天|上下文).{0,24}(?:长度上限|長度上限|长度限制|太长|過長|过长)|达到.{0,18}(?:对话|上下文).{0,12}(?:长度|上限)/i.test(text)
    };
    if (flags.lengthLimit) flags.rateLimited = false;
    return flags;
  }
  function bridgeRateLimitReset(text, observedAt) {
    const empty = { resetTime: null, resetAt: null };
    const relative = text.match(/(?:in|after)\s+(\d{1,4})\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b|(\d{1,4})\s*(秒|分钟|分鐘|小时|小時)后/i);
    if (relative) {
      const amount = Number(relative[1] || relative[3]);
      const unit = relative[2] || relative[4];
      const multiplier = /^(?:h|小时|小時)/i.test(unit) ? 3600000 : /^(?:m|分钟|分鐘)/i.test(unit) ? 60000 : 1000;
      if (!amount || amount * multiplier > 7 * 86400000) return empty;
      const reset = new Date(observedAt + amount * multiplier);
      return { resetTime: String(reset.getHours()).padStart(2, '0') + ':' + String(reset.getMinutes()).padStart(2, '0'), resetAt: reset.toISOString() };
    }
    if (!/reset|try again|retry|available|重置|恢复|再试|重试|再使用|可用/i.test(text)) return empty;
    const clock = text.match(/(?:(上午|下午|AM|PM)\s*)?(\d{1,2})[:：](\d{2})(?:\s*(AM|PM))?/i);
    if (!clock) return empty;
    let hours = Number(clock[2]);
    const minutes = Number(clock[3]), period = (clock[1] || clock[4] || '').toUpperCase();
    if (hours > 23 || minutes > 59 || (period && (hours < 1 || hours > 12))) return empty;
    if ((period === 'PM' || period === '下午') && hours < 12) hours += 12;
    if ((period === 'AM' || period === '上午') && hours === 12) hours = 0;
    const resetTime = String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0');
    // A dated/zoned notice needs an explicit timestamp; do not guess its day or zone.
    if (/\b(?:UTC|GMT|[ECMP][DS]T)\b|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}月\d{1,2}日/i.test(text)) return { resetTime, resetAt: null };
    const reset = new Date(observedAt);
    reset.setHours(hours, minutes, 0, 0);
    if (/tomorrow|明天|明日/i.test(text) || reset.getTime() < observedAt - 300000) reset.setDate(reset.getDate() + 1);
    return { resetTime, resetAt: reset.toISOString() };
  }
  function bridgeNoticeState(messages, generating) {
    const turns = Array.from(document.querySelectorAll(TURN_SELECTOR));
    const lastUser = turns.filter(node => node.matches(USER_TURN_SELECTOR)).at(-1);
    const lastAssistant = turns.filter(node => node.matches(ASSISTANT_TURN_SELECTOR)).at(-1);
    const follows = (before, after) => Boolean(before && after && (before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING));
    const currentAssistant = lastAssistant && (!lastUser || follows(lastUser, lastAssistant)) ? lastAssistant : null;
    const scopeKey = pageKey + ':' + (messages.filter(item => item.role === 'user').at(-1)?.id || 'no-user');
    const eligible = node => {
      if (node.closest(WELLBEING_SELECTOR) || node.querySelector(WELLBEING_SELECTOR)) return false;
      if (!visible(node) || node.closest(BRIDGE_NOTICE_BODY + ', nav, [role="navigation"], [role="menu"], [role="listbox"]') || node.querySelector(BRIDGE_NOTICE_BODY + ', ' + TURN_SELECTOR)) return false;
      const turn = node.closest(TURN_SELECTOR);
      if (turn) return turn === lastUser || turn === currentAssistant;
      const transcript = node.closest('article[aria-label="对话"], article[aria-label="Conversation"], [data-testid="vega-turn-list"], .conversation-container');
      return !transcript || !lastUser || follows(lastUser, node);
    };
    const observe = (node, text) => {
      let record = bridgeNoticeObservations.get(node);
      if (!record || record.text !== text) {
        record = { text, scopeKey, observedAt: Date.now() };
        bridgeNoticeObservations.set(node, record);
      }
      return { ...record, stale: !node.closest(TURN_SELECTOR) && record.scopeKey !== scopeKey };
    };
    const notices = Array.from(document.querySelectorAll(BRIDGE_NOTICE_SELECTOR)).filter(eligible).map(node => {
      const text = C.normalizeText(node.innerText || node.textContent || '');
      if (!text || text.length > 600) return null;
      const flags = bridgeNoticeFlags(text), observed = observe(node, text);
      const explicitError = node.matches(BRIDGE_ERROR_NOTICE);
      // Global quota/load failures can remain relevant; transient notices belong to their observed turn.
      if (observed.stale && !flags.rateLimited && !flags.loadError) return null;
      return { node, text, ...flags, explicitError, observedAt: observed.observedAt,
        isAlert: node.matches('[role="alert"], [role="alertdialog"]') };
    }).filter(Boolean);
    const retryButtons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(node => {
      if (!eligible(node) || node.matches(':disabled, [aria-disabled="true"]')) return false;
      const name = label(node);
      if (!/^(?:重试|重試|重新尝试|重新嘗試|再试一次|再試一次|retry|try again)$/i.test(name)) return false;
      if (node.matches('[data-testid="response-regenerate-button"], [data-test-id="response-regenerate-button"]')) return false;
      return !observe(node, name).stale;
    });
    const rate = notices.find(item => item.rateLimited);
    const reset = rate ? bridgeRateLimitReset(rate.text, rate.observedAt) : { resetTime: null, resetAt: null };
    const loadError = notices.some(item => item.loadError || (item.explicitError && !item.rateLimited && !item.interrupted && !item.timeout && !item.stopped && !item.lengthLimit));
    const interrupted = notices.some(item => item.interrupted);
    const timeoutNotice = notices.find(item => item.timeout)?.text || null;
    const stopped = notices.some(item => item.stopped);
    const stoppedWithoutReply = Boolean(lastUser && !generating && (!currentAssistant || !bridgeMessageText(currentAssistant).trim()) && stopped);
    const lengthLimit = notices.some(item => item.lengthLimit);
    const hasRetryButton = retryButtons.length > 0;
    const alertError = Boolean(rate || loadError || interrupted || timeoutNotice || stopped || lengthLimit || hasRetryButton);
    const alertText = [...new Set(notices.filter(item => item.isAlert || item.explicitError || Object.values(bridgeNoticeFlags(item.text)).some(Boolean)).map(item => item.text))].join(' | ').slice(0, 300) || null;
    return { rateLimited: Boolean(rate), rateLimitText: rate?.text.slice(0, 260) || null,
      rateLimitResetTime: reset.resetTime, rateLimitResetAt: reset.resetAt,
      loadError, interrupted, stoppedWithoutReply, timeoutNotice, hasRetryButton,
      retryLabel: hasRetryButton ? label(retryButtons[0]) : null, lengthLimit, alertError, alertText };
  }
  function bridgeRead(params = {}) {
    currentPage();
    const combined = bridgeMessages();
    const sinceMessageId = typeof params.sinceMessageId === 'string' && params.sinceMessageId.trim() ? params.sinceMessageId.trim() : null;
    const limit = Number.isInteger(params.last) && params.last >= 0 ? params.last : sinceMessageId ? 50 : 3;
    const cursorIndex = sinceMessageId ? combined.findIndex(item => item.id === sinceMessageId) : -1;
    const available = cursorIndex >= 0 ? combined.slice(cursorIndex + 1) : combined;
    const editor = bridgeComposer();
    const modelButton = bridgeModelButton();
    const modes = bridgeModeState();
    const challengeDetected = Array.from(document.querySelectorAll('iframe[src*="recaptcha"], iframe[title*="challenge" i], form[action*="challenge"]')).some(visible);
    const authRequired = Array.from(document.querySelectorAll('a[href*="accounts.google.com"], button, [role="button"]')).some(node =>
      visible(node) && !node.closest(TURN_SELECTOR) && /^(登录|登入|sign in|log in)$/i.test(label(node)));
    const generating = bridgeGenerating();
    const notices = bridgeNoticeState(combined, generating);
    const ui = bridgeUiSnapshot();
    const users = combined.filter(item => item.role === 'user');
    const assistants = combined.filter(item => item.role === 'assistant');
    return {
      ok: true, provider: 'gemini', url: location.href, conversationId: C.conversationId(location.href),
      composerReady: Boolean(editor) && !ui.uiBlocked, authRequired, challengeDetected, generating, stopControlAvailable: bridgeStopControls(false).length > 0,
      draftLength: editor?.innerText.trim().length || 0, draftPreview: editor?.innerText.trim().slice(0, 140) || null,
      model: bridgeModelLabel(modelButton), reasoningEffort: bridgeEffortFromModelLabel(bridgeModelLabel(modelButton)) || observedEffort?.effort || null,
      pageMode: modes.mode, modeControl: modes, ...notices, ...ui,
      needsAttention: authRequired || challengeDetected || notices.alertError || Boolean(notices.alertText) || ui.uiBlocked,
      helperStatus: lastStatus ? lastStatus.code + ':' + lastStatus.message : null,
      totalMessages: combined.length, userTurns: users.length, assistantTurns: assistants.length,
      lastAssistantLength: assistants.at(-1)?.text.length || 0,
      latestMessageId: combined.at(-1)?.id || null,
      latestUserMessageId: users.at(-1)?.id || null, latestAssistantMessageId: assistants.at(-1)?.id || null,
      contentDigest: C.hash(combined.map(item => item.role + ':' + item.text.slice(-400)).join('|')),
      sinceMessageId, cursorFound: sinceMessageId ? cursorIndex >= 0 : null, cursorMissed: Boolean(sinceMessageId && cursorIndex < 0),
      messages: limit ? available.slice(-limit) : []
    };
  }
  function bridgeModelMenu() {
    const control = bridgeModelButton();
    const controlled = control?.getAttribute('aria-controls');
    const menu = controlled ? document.getElementById(controlled) : null;
    return (menu && visible(menu) ? menu : null) ||
      Array.from(document.querySelectorAll('[data-test-id="gem-mode-menu"]')).find(visible) || null;
  }
  function bridgeOptionText(node) {
    if (!node) return '';
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"], [hidden]').forEach(item => item.remove());
    const texts = [];
    const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
    let text;
    while ((text = walker.nextNode())) if (text.textContent.trim()) texts.push(text.textContent);
    return C.normalizeText(texts.join(' '));
  }
  const GEMINI_EFFORT_MAP = {
    low: 'low', '低': 'low',
    medium: 'medium', med: 'medium', '中': 'medium',
    high: 'high', '高': 'high'
  };
  function normalizeGeminiEffort(value) {
    const raw = C.normalizeText(value).toLocaleLowerCase();
    return GEMINI_EFFORT_MAP[raw] || null;
  }
  function bridgeEffortFromModelLabel(modelText) {
    const match = C.normalizeText(modelText).match(/(?:^|\s)(低|中|高|low|medium|high)$/i);
    return match ? normalizeGeminiEffort(match[1]) : null;
  }
  function bridgeModelOptions() {
    return Array.from(bridgeModelMenu()?.querySelectorAll('[role="menuitemradio"]') || []).filter(node => {
      if (!visible(node)) return false;
      const itemLabel = C.normalizeText(node.querySelector('.label')?.textContent) || bridgeOptionText(node);
      if (!node.getAttribute('data-mode-id') && !node.getAttribute('data-test-id')?.startsWith('bard-mode-option-') && normalizeGeminiEffort(itemLabel)) return false;
      return true;
    }).map(node => ({
      node, id: node.getAttribute('data-mode-id') || node.getAttribute('data-test-id')?.replace(/^bard-mode-option-/, ''),
      label: C.normalizeText(node.querySelector('.label')?.textContent) || bridgeOptionText(node),
      model: C.normalizeText(node.querySelector('.sublabel')?.textContent),
      selected: node.getAttribute('aria-checked') === 'true',
      disabled: node.matches('[aria-disabled="true"], :disabled')
    }));
  }
  function bridgeThinkingMenuItem() {
    const menu = bridgeModelMenu();
    if (!menu) return null;
    return Array.from(menu.querySelectorAll('gem-menu-item[role="menuitem"], [role="menuitem"]')).find(node =>
      visible(node) && /^(思考等级|thinking(?:\s*level)?)(?:\s+(?:低|中|高|low|medium|high))?$/i.test(bridgeOptionText(node))) || null;
  }
  function bridgeEffortOptions() {
    const seen = new Map();
    const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane, [role="menu"]')).filter(visible);
    // Prefer standalone submenu panes (last ones) when the DOM mirrors items inside parent pane.
    for (const pane of panes.reverse()) {
      for (const node of pane.querySelectorAll('[role="menuitemradio"]')) {
        if (!visible(node) || node.getAttribute('data-mode-id') || node.getAttribute('data-test-id')?.startsWith('bard-mode-option-')) continue;
        const itemLabel = C.normalizeText(node.querySelector('.label')?.textContent) || bridgeOptionText(node);
        const effort = normalizeGeminiEffort(itemLabel.split(/\s+/)[0]);
        if (!effort || seen.has(effort)) continue;
        seen.set(effort, {
          node,
          effort,
          label: itemLabel,
          description: C.normalizeText(node.querySelector('.sublabel')?.textContent) || itemLabel.split(/\s+/).slice(1).join(' ') || null,
          selected: node.getAttribute('aria-checked') === 'true',
          disabled: node.matches('[aria-disabled="true"], :disabled')
        });
      }
    }
    const order = { low: 0, medium: 1, high: 2 };
    return Array.from(seen.values()).sort((a, b) => (order[a.effort] ?? 9) - (order[b.effort] ?? 9));
  }
  async function bridgeOpenModelMenu(key, epoch) {
    bridgeGuard(key, epoch);
    const existing = bridgeModelMenu();
    if (existing) { activeModelMenu = existing; return; }
    const control = bridgeModelButton();
    if (!control) throw bridgeError('MODEL_CONTROL_UNAVAILABLE', '当前 Gemini 页面没有模型选择器');
    control.click();
    activeModelMenu = await bridgeWait(() => bridgeModelMenu());
    if (!activeModelMenu) throw bridgeError('MODEL_MENU_UNAVAILABLE', 'Gemini 模型菜单未打开');
    bridgeGuard(key, epoch);
  }
  async function bridgeOpenThinkingMenu(key, epoch) {
    await bridgeOpenModelMenu(key, epoch);
    if (bridgeEffortOptions().length) return bridgeEffortOptions();
    const item = bridgeThinkingMenuItem();
    if (!item) return [];
    bridgeGuard(key, epoch);
    item.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    item.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    item.click();
    const ready = await bridgeWait(() => {
      bridgeGuard(key, epoch);
      const opts = bridgeEffortOptions();
      return opts.length ? opts : null;
    }, 2000);
    return ready || [];
  }
  async function bridgeCloseModelMenu(key, epoch) {
    const menu = bridgeModelMenu() || (activeModelMenu?.isConnected ? activeModelMenu : null);
    if (!menu) return;
    bridgeGuard(key, epoch);
    if (bridgeModelMenu()) {
      const control = bridgeModelButton();
      if (control) control.click();
    }
    // Opacity can reach zero before the popup unmounts and restores focus.
    // Keep the editor untouched until that menu has actually closed.
    const closed = () => {
      bridgeGuard(key, epoch);
      if (!menu.isConnected || menu.closest('[hidden], [inert], [aria-hidden="true"]')) return true;
      const style = getComputedStyle(menu);
      return style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse';
    };
    if (!await bridgeWait(closed, 1500)) {
      if (bridgeModelMenu()) {
        bridgeGuard(key, epoch);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        document.body?.click();
      }
      if (!await bridgeWait(closed, 600)) {
        throw bridgeError('MODEL_MENU_CLOSE_UNCONFIRMED', '模型菜单尚未关闭，已取消输入');
      }
    }
    await bridgeSleep(0);
    bridgeGuard(key, epoch);
    if (activeModelMenu === menu) activeModelMenu = null;
  }
  async function bridgeSetEffort(effortInput, key, epoch) {
    const desiredEffort = normalizeGeminiEffort(effortInput);
    if (!desiredEffort) {
      return { ok: false, provider: 'gemini', matched: false, code: 'UNSUPPORTED_EFFORT',
        requestedEffort: effortInput,
        error: 'Gemini 仅支持思考等级：low（低）、medium（中）、high（高）' };
    }
    if (bridgeGenerating()) throw bridgeError('BUSY_GENERATING', 'Gemini 正在回答，请先停止');
    try {
      const options = await bridgeOpenThinkingMenu(key, epoch);
      if (!options.length) {
        return { ok: false, provider: 'gemini', matched: false, code: 'EFFORT_CONTROL_UNAVAILABLE',
          requestedEffort: effortInput, error: '当前 Gemini 模型菜单未提供「思考等级」子菜单' };
      }
      const desired = options.find(item => item.effort === desiredEffort);
      if (!desired) {
        return { ok: false, provider: 'gemini', matched: false, code: 'EFFORT_NOT_FOUND',
          requestedEffort: effortInput,
          availableEfforts: options.map(({ node, ...item }) => item),
          error: '当前 Gemini 思考等级菜单没有该选项' };
      }
      if (desired.disabled) throw bridgeError('EFFORT_UNAVAILABLE', '该 Gemini 思考等级当前不可用');
      const snapshotOptions = options.map(({ node, ...item }) => item);
      const changed = !desired.selected;
      let selected = desired;
      let verifyOptions = snapshotOptions;
      if (changed) {
        bridgeGuard(key, epoch);
        desired.node.click();
        await bridgeWait(() => !bridgeModelMenu(), 1500);
        await bridgeCloseModelMenu(key, epoch);
        // Verify primarily via updated model button label (e.g. "Neon 中" / "Neon 高").
        const labelMatched = await bridgeWait(() => {
          bridgeGuard(key, epoch);
          const btn = bridgeModelButton();
          const btnEffort = bridgeEffortFromModelLabel(bridgeModelLabel(btn));
          return btnEffort === desiredEffort ? btnEffort : null;
        }, 1200);
        if (labelMatched) {
          selected = { effort: desired.effort, label: desired.label, description: desired.description, selected: true };
          verifyOptions = snapshotOptions.map(item => ({ ...item, selected: item.effort === desiredEffort }));
        } else {
          // Only re-open menu when button label has no effort suffix (e.g. "Neon" for low).
          await bridgeSleep(300);
          let reopened = false;
          for (let attempt = 0; attempt < 2 && !reopened; attempt++) {
            try {
              await bridgeOpenThinkingMenu(key, epoch);
              reopened = true;
            } catch (err) {
              if (attempt === 1) throw err;
              await bridgeCloseModelMenu(key, epoch);
              await bridgeSleep(350);
            }
          }
          const reopenedOptions = bridgeEffortOptions();
          selected = reopenedOptions.find(item => item.selected && item.effort === desiredEffort) || null;
          verifyOptions = reopenedOptions.map(({ node, ...item }) => item);
          if (!selected) {
            const actual = reopenedOptions.find(item => item.selected);
            return { ok: false, provider: 'gemini', matched: false, code: 'EFFORT_MISMATCH',
              requestedEffort: effortInput,
              reasoningEffort: actual?.effort || null,
              reasoningControl: actual ? { effort: actual.effort, label: actual.label, description: actual.description, selected: true } : null,
              error: '未确认 Gemini 已切换到指定思考等级' };
          }
        }
      }
      observedEffort = { effort: selected.effort, label: selected.label, description: selected.description };
      return {
        ok: true, provider: 'gemini', matched: true, changed,
        requestedEffort: effortInput,
        reasoningEffort: selected.effort,
        reasoningControl: { effort: selected.effort, label: selected.label, description: selected.description, selected: true },
        effortOptions: verifyOptions
      };
    } finally { await bridgeCloseModelMenu(key, epoch); }
  }
  async function bridgeInspect(params, key, epoch) {
    const result = bridgeRead(params);
    if (!params.openMenu) return result;
    try {
      await bridgeOpenModelMenu(key, epoch);
      result.modelOptions = bridgeModelOptions().map(({ node, ...item }) => item);
      const effortOptions = await bridgeOpenThinkingMenu(key, epoch);
      if (effortOptions.length) {
        result.effortOptions = effortOptions.map(({ node, ...item }) => item);
        const selected = effortOptions.find(item => item.selected);
        if (selected) {
          observedEffort = { effort: selected.effort, label: selected.label, description: selected.description };
          result.reasoningEffort = selected.effort;
          result.reasoningControl = { effort: selected.effort, label: selected.label, description: selected.description, selected: true };
        }
      }
      return result;
    } finally { await bridgeCloseModelMenu(key, epoch); }
  }
  async function bridgeSetModel(model, key, epoch) {
    const query = String(model || '').trim().toLocaleLowerCase();
    if (!query) throw bridgeError('MODEL_REQUIRED', '请提供 Gemini 模型名称');
    if (bridgeGenerating()) throw bridgeError('BUSY_GENERATING', 'Gemini 正在回答，请先停止');
    try {
      await bridgeOpenModelMenu(key, epoch);
      const options = bridgeModelOptions();
      const matches = options.filter(item => [item.id, item.label, item.model].filter(Boolean).some(value => {
        const text = value.toLocaleLowerCase();
        return text === query || text.endsWith(' ' + query);
      }));
      if (matches.length !== 1) {
        return { ok: false, provider: 'gemini', matched: false, code: matches.length ? 'MODEL_AMBIGUOUS' : 'MODEL_NOT_FOUND',
          error: matches.length ? '模型名称不明确，请使用菜单中的完整名称' : '当前 Gemini 菜单没有该模型',
          requestedModel: model, availableModels: options.map(({ node, ...item }) => item) };
      }
      const desired = matches[0];
      if (desired.disabled) throw bridgeError('MODEL_UNAVAILABLE', '该 Gemini 模型当前不可用');
      const changed = !desired.selected;
      if (changed) {
        bridgeGuard(key, epoch);
        desired.node.click();
        observedEffort = null;
        await bridgeWait(() => !bridgeModelMenu(), 1500);
        await bridgeOpenModelMenu(key, epoch);
      }
      const selected = bridgeModelOptions().find(item => item.selected &&
        (desired.id ? item.id === desired.id : item.label === desired.label && item.model === desired.model));
      if (!selected) throw bridgeError('MODEL_MISMATCH', '未确认 Gemini 已切换到指定模型');
      return { ok: true, provider: 'gemini', matched: true, changed, requestedModel: model,
        model: bridgeModelLabel(), selectedModel: selected.model || selected.label, modelId: selected.id };
    } finally { await bridgeCloseModelMenu(key, epoch); }
  }
  async function bridgeSetMode(mode, key, epoch) {
    let before = bridgeModeState();
    if (before.mode !== mode && !before.options.length) {
      await bridgeWait(() => {
        bridgeGuard(key, epoch);
        const st = bridgeModeState();
        if (st.mode === mode || st.options.length) { before = st; return true; }
        return null;
      }, 6000);
      before = bridgeModeState();
    }
    if (before.mode === mode) return { ok: true, provider: 'gemini', changed: false, mode, pageMode: mode };
    if (bridgeGenerating()) throw bridgeError('BUSY_GENERATING', 'Gemini 正在回答，请先停止');
    const option = before.options.find(item => item.mode === mode && !item.disabled);
    const node = option && Array.from(document.querySelectorAll('gem-segmented-button button, [role="tablist"] [role="tab"]')).find(node =>
      bridgeControl(node) && label(node) === option.label);
    if (!node) throw bridgeError('MODE_CONTROL_UNAVAILABLE', '当前 Gemini 对话没有模式切换入口，请在新对话中选择对话或任务');
    bridgeGuard(key, epoch);
    node.click();
    const confirmed = await bridgeWait(() => {
      bridgeGuard(key, epoch);
      return bridgeModeState().mode === mode;
    });
    if (!confirmed) throw bridgeError('MODE_MISMATCH', '未确认 Gemini 模式已切换');
    return { ok: true, provider: 'gemini', changed: true, mode, pageMode: mode };
  }
  const REQUIRED_MENTION_TITLE = 'Desktop Commander Remote Mcp';
  const REQUIRED_MENTION_FILTER = 'Desktop';
  function bridgeComposerCleanText(value) {
    return C.normalizeText(String(value || '').replace(/\uFEFF/g, ''));
  }
  function bridgeStripRequiredMention(value) {
    const cleaned = bridgeComposerCleanText(value);
    const escaped = REQUIRED_MENTION_TITLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return C.normalizeText(cleaned.replace(new RegExp('^@?' + escaped + '(?:\\s+|$)', 'i'), ''));
  }
  function bridgeHasMentionChip(editor, targetTitle = REQUIRED_MENTION_TITLE) {
    const norm = C.normalizeText(targetTitle).toLocaleLowerCase();
    return Array.from(editor?.querySelectorAll('[data-at-mention-chip="true"], .inline-chip') || []).some(node => {
      const chipLabel = C.normalizeText(
        node.querySelector('.inline-chip-label')?.textContent ||
        node.getAttribute('data-doc-chip-title') ||
        node.getAttribute('data-chip-raw-text') ||
        node.textContent
      ).replace(/\uFEFF/g, '').replace(/^@/, '').toLocaleLowerCase();
      return chipLabel === norm;
    });
  }
  function bridgeCaretToEnd(editor) {
    if (!editor) return;
    editor.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  function bridgeCaretToStart(editor) {
    if (!editor) return;
    editor.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  function bridgeFindMentionOption(targetTitle = REQUIRED_MENTION_TITLE) {
    const norm = C.normalizeText(targetTitle).toLocaleLowerCase();
    return Array.from(document.querySelectorAll('.at-mentions-v2-panel button.at-mentions-v2-item[role="menuitem"], button[id^="at-mentions-v2-item-"][role="menuitem"]')).find(node => {
      if (!visible(node)) return false;
      const title = C.normalizeText(node.getAttribute('aria-label') || node.querySelector('.at-mentions-v2-item-title')?.textContent || bridgeOptionText(node)).toLocaleLowerCase();
      return title === norm;
    }) || null;
  }
  async function bridgeEnsureMentionChip(editor, key, epoch, targetTitle = REQUIRED_MENTION_TITLE) {
    if (bridgeHasMentionChip(editor, targetTitle)) return { attached: true, inserted: false };
    bridgeGuard(key, epoch);
    bridgeCaretToStart(editor);
    const cleanupStrayMention = async () => {
      try {
        const ed = bridgeComposer();
        if (!ed || bridgeHasMentionChip(ed, targetTitle)) return;
        const txt = C.normalizeText(ed.innerText || '');
        if (/^@[\w\s-]{0,36}$/.test(txt)) await bridgeClearComposer(ed, key, epoch);
      } catch {}
    };
    const fallbackToPlainMention = async (reason) => {
      await cleanupStrayMention();
      const ed = bridgeComposer() || editor;
      if (ed) {
        bridgeCaretToStart(ed);
        document.execCommand('insertText', false, '@' + targetTitle + ' ');
        await bridgeSleep(120);
      }
      return { attached: true, inserted: true, fallback: 'plain_text', reason };
    };
    document.execCommand('insertText', false, '@');
    editor.dispatchEvent(new KeyboardEvent('keyup', { key: '@', code: 'Digit2', shiftKey: true, bubbles: true }));
    const panelReady = await bridgeWait(() => {
      bridgeGuard(key, epoch);
      return Array.from(document.querySelectorAll('.at-mentions-v2-panel, button[id^="at-mentions-v2-item-"][role="menuitem"]')).some(visible) ? true : null;
    }, 2500);
    if (!panelReady) {
      return await fallbackToPlainMention('MENTION_MENU_UNAVAILABLE');
    }
    if (!bridgeFindMentionOption(targetTitle)) {
      bridgeGuard(key, epoch);
      document.execCommand('insertText', false, REQUIRED_MENTION_FILTER);
    }
    const option = await bridgeWait(() => {
      bridgeGuard(key, epoch);
      return bridgeFindMentionOption(targetTitle);
    }, 3000);
    if (!option) {
      bridgeGuard(key, epoch);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return await fallbackToPlainMention('MENTION_NOT_FOUND');
    }
    bridgeGuard(key, epoch);
    option.click();
    const attached = await bridgeWait(() => {
      bridgeGuard(key, epoch);
      return bridgeHasMentionChip(bridgeComposer(), targetTitle);
    }, 2500);
    if (!attached) {
      return await fallbackToPlainMention('MENTION_CHIP_FAILED');
    }
    await bridgeSleep(120);
    return { attached: true, inserted: true };
  }
  async function bridgeInsertMessageText(editor, text, key, epoch) {
    bridgeGuard(key, epoch);
    const value = String(text || '');
    const expected = C.normalizeText(value);
    bridgeCaretToEnd(editor);
    const lines = value.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      bridgeGuard(key, epoch);
      if (i > 0) document.execCommand('insertLineBreak', false, null);
      if (lines[i]) document.execCommand('insertText', false, lines[i]);
    }
    // execCommand already emits the native input event consumed by Lexical.
    // Do not dispatch a second synthetic input event: that duplicates text.
    const synced = await bridgeWait(() => {
      bridgeGuard(key, epoch);
      const current = bridgeComposer();
      if (!current) return null;
      const body = bridgeStripRequiredMention(current.innerText);
      return (body === expected || C.normalizeText(current.innerText) === expected) ? current : null;
    }, 2500);
    if (!synced) {
      const current = bridgeComposer();
      throw bridgeError('DRAFT_WRITE_FAILED',
        'Agent 编辑器未同步（期望 ' + expected.length +
        '，实际正文 ' + String(bridgeStripRequiredMention(current?.innerText || '').length) +
        '，原始 ' + String(current?.innerText.trim().length || 0) + '），未触发发送');
    }
    return synced;
  }

  function bridgeAssertContinuation(guard, key, epoch) {
    bridgeGuard(key, epoch);
    if (C.isGeminiAgentUrl(key) && agentTimerStopped(key)) throw bridgeError('COMMAND_CANCELLED', '当前 Agent 页面的自动发送已停止');
    const messages = bridgeMessages();
    const latest = messages.at(-1);
    if (guard.pageKey !== key || latest?.role !== 'assistant' ||
        latest.id !== guard.sourceAssistantId || latest.id.includes(':session-') ||
        guard.token !== latest.id + ':' + C.hash(latest.text)) {
      throw bridgeError('CONTINUATION_STALE', '对话已变化，已取消自动继续');
    }
    const latestUserId = messages.filter(item => item.role === 'user').at(-1)?.id || 'no-user';
    if (autoStopUserId === latestUserId) throw bridgeError('COMMAND_CANCELLED', '自动继续已停止');
    const state = toolMentionState(latest.text);
    const needsTool = state === 'missing';
    if (state === 'blocked' || (!needsTool && !requestsContinuation(latest.text))) {
      throw bridgeError('CONTINUATION_STALE', '当前回复没有请求继续');
    }
    const toolTask = needsTool ? toolMentionTask(messages) : null;
    if (needsTool && (!toolTask || toolTask !== guard.toolTask)) {
      throw bridgeError('CONTINUATION_STALE', '当前任务已变化，已取消工具补发');
    }
    const storageKey = 'aih:continued:' + key;
    const toolKey = 'aih:tool-mention:' + key;
    const sharedKey = sharedContinuationKey(key, guard.sourceAssistantId);
    const sharedTaskKey = needsTool ? sharedToolKey(key, toolTask) : null;
    if (sessionStorage.getItem(storageKey) === guard.token ||
        localStorage.getItem(sharedKey) !== null ||
        (needsTool && (sessionStorage.getItem(toolKey) === toolTask || localStorage.getItem(sharedTaskKey) === toolTask))) {
      throw bridgeError('CONTINUATION_ALREADY_HANDLED', '本条回复已处理，未重复发送');
    }
    return { storageKey, token: guard.token, toolKey, toolTask, sharedKey, sharedTaskKey };
  }

  async function bridgeClearComposer(editor, key, epoch) {
    bridgeGuard(key, epoch);
    const initialText = bridgeComposerCleanText(editor.innerText);
    if (!initialText) return editor;
    editor.focus();
    const selection = window.getSelection();
    if (!selection) throw bridgeError('DRAFT_CLEAR_FAILED', '未能选择输入框内容');
    const range = document.createRange();
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    let textNode;
    while ((textNode = walker.nextNode())) textNodes.push(textNode);
    if (textNodes.length) {
      range.setStart(textNodes[0], 0);
      range.setEnd(textNodes.at(-1), textNodes.at(-1).length);
    } else {
      range.selectNodeContents(editor);
    }
    const selectionSynced = new Promise(resolve => {
      const settled = () => {
        document.removeEventListener('selectionchange', settled);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(settled, 120);
      document.addEventListener('selectionchange', settled, { once: true });
    });
    selection.removeAllRanges();
    selection.addRange(range);
    await selectionSynced;
    bridgeGuard(key, epoch);
    const selectionValid = () => bridgeComposer() === editor && document.activeElement === editor &&
      !selection.isCollapsed && bridgeComposerCleanText(editor.innerText) === initialText &&
      bridgeComposerCleanText(selection.toString()) === initialText &&
      selection.anchorNode && editor.contains(selection.anchorNode) &&
      selection.focusNode && editor.contains(selection.focusNode);
    if (!selectionValid()) throw bridgeError('DRAFT_CLEAR_FAILED', '输入框选区发生变化，已取消发送');
    // Let the editor update its own state. Native delete alone can be reverted
    // when the input event no longer identifies the removed text node.
    const beforeInput = new InputEvent('beforeinput', {
      inputType: 'deleteContentBackward', data: null, bubbles: true, cancelable: true, composed: true
    });
    const handled = !editor.dispatchEvent(beforeInput);
    if (!handled && bridgeComposerCleanText(editor.innerText)) {
      bridgeGuard(key, epoch);
      if (!selectionValid()) throw bridgeError('DRAFT_CLEAR_FAILED', '输入框选区发生变化，已取消发送');
      document.execCommand('delete', false, null);
    }
    const cleared = await bridgeWait(() => {
      bridgeGuard(key, epoch);
      const current = bridgeComposer();
      return current && !bridgeComposerCleanText(current.innerText) ? current : null;
    }, 2000);
    if (!cleared) throw bridgeError('DRAFT_CLEAR_FAILED', '输入框未确认清空，已取消发送');
    return cleared;
  }

  async function bridgeSend(params, key, epoch, useDraft = false, options = {}) {
    if (params.continuationGuard) bridgeAssertContinuation(params.continuationGuard, key, epoch);
    const timerRun = params.agentTimerGuard ? bridgeAssertAgentTimer(params.agentTimerGuard, key, epoch) : null;
    const automatic = Boolean(params.continuationGuard || timerRun || options.scheduled);
    const before = bridgeRead({ last: 0 });
    bridgeAssertUiReady();
    const agentPageAtStart = C.isGeminiAgentUrl(key) || C.isGeminiAgentUrl(location.href);
    const workModeAtStart = bridgeModeState().mode === 'work' || C.isGeminiAgentUrl(location.href);
    if (before.authRequired) throw bridgeError('AUTH_REQUIRED', '请先登录 Gemini');
    if (before.challengeDetected) throw bridgeError('CHALLENGE_DETECTED', '请先完成 Gemini 页面验证');
    if (before.generating) throw bridgeError('BUSY_GENERATING', 'Gemini 正在回答，请先停止');
    let editor = bridgeComposer();
    if (!editor) throw bridgeError('NO_COMPOSER', '当前 Gemini 页面没有可用的对话输入框');
    let text = useDraft ? bridgeStripRequiredMention(editor.innerText) : String(params.text || '');
    if (!text.trim()) throw bridgeError('EMPTY_TEXT', '发送内容不能为空');
    if (automatic && (editor.innerText.trim() || bridgeHasMentionChip(editor) || bridgeAutoDraftBlocked())) {
      throw bridgeError('DRAFT_NOT_EMPTY', '输入框已有草稿、附件或弹窗，自动发送已跳过');
    }
    if (params.appendRule && !text.includes(C.FIXED_COMPLETION_RULE)) text += '\n\n' + C.FIXED_COMPLETION_RULE;
    const expected = bridgeStripRequiredMention(text);
    let existingBody = bridgeStripRequiredMention(editor.innerText);
    if (!useDraft && existingBody && existingBody !== expected) {
      if (params.clearDraft !== false && !automatic) {
        try {
          for (const store of [localStorage, sessionStorage]) {
            for (let i = store.length - 1; i >= 0; i--) {
              const k = store.key(i);
              if (k && /gemini_chat_drafts|draft/i.test(k)) store.removeItem(k);
            }
          }
        } catch {}
        editor = await bridgeClearComposer(editor, key, epoch);
        existingBody = bridgeStripRequiredMention(editor.innerText);
      }
      /* clearGeminiDraftStorage */
      if (existingBody && existingBody !== expected) {
        throw bridgeError('DRAFT_NOT_EMPTY', '输入框已有未发送内容，请先处理草稿');
      }
    }
    bridgeGuard(key, epoch);
    let mentionResult = { attached: bridgeHasMentionChip(editor), inserted: false };
    if (!useDraft) {
      resetReply();
      if (options.includeMention === false) {
        if (editor.innerText.trim() || bridgeHasMentionChip(editor)) {
          if (params.clearDraft !== false && !automatic) {
            editor = await bridgeClearComposer(editor, key, epoch);
          } else {
            throw bridgeError('DRAFT_NOT_EMPTY', '输入框已有草稿，请先处理');
          }
        }
        await bridgeInsertMessageText(editor, expected, key, epoch);
      } else {
        const alreadyHasChip = bridgeHasMentionChip(editor, REQUIRED_MENTION_TITLE);
        if (alreadyHasChip && existingBody === expected) {
          mentionResult = { attached: true, inserted: false };
        } else {
          if (!alreadyHasChip) {
            editor = await bridgeClearComposer(editor, key, epoch);
            mentionResult = await bridgeEnsureMentionChip(editor, key, epoch, REQUIRED_MENTION_TITLE);
          } else {
            mentionResult = { attached: true, inserted: false };
          }
          if (bridgeStripRequiredMention(bridgeComposer()?.innerText) !== expected) {
            await bridgeInsertMessageText(bridgeComposer(), expected, key, epoch);
          }
          await bridgeSleep(150);
        }
      }
    } else if (options.includeMention !== false) {
      mentionResult = await bridgeEnsureMentionChip(editor, key, epoch, REQUIRED_MENTION_TITLE);
    }
    const hasChipOrPlainMention = (ed) => {
      if (bridgeHasMentionChip(ed, REQUIRED_MENTION_TITLE)) return true;
      return bridgeComposerCleanText(ed?.innerText || '').toLocaleLowerCase().startsWith('@' + REQUIRED_MENTION_TITLE.toLocaleLowerCase());
    };
    if (options.includeMention !== false && !hasChipOrPlainMention(bridgeComposer())) {
      throw bridgeError('MENTION_CHIP_FAILED', '未确认输入框包含 @' + REQUIRED_MENTION_TITLE + '（芯片或纯文本），已取消发送');
    }
    if (bridgeStripRequiredMention(bridgeComposer()?.innerText) !== expected) {
      if (!useDraft && !automatic) { try { await bridgeClearComposer(bridgeComposer(), key, epoch); } catch {} }
      throw bridgeError('DRAFT_WRITE_FAILED', '未确认 Gemini 输入内容，请检查页面');
    }
    if (Array.isArray(params.attachments) && params.attachments.length) {
      if (automatic) throw bridgeError('ATTACHMENT_UNSUPPORTED', '自动续发不支持附带图片附件');
      const files = C.decodeAttachmentsToFiles(params.attachments);
      if (!files.length) throw bridgeError('ATTACHMENT_INVALID', '图片附件解码失败');
      const previewCards = () => {
        const cards = Array.from(document.querySelectorAll('uploader-file-preview, [data-test-id="file-preview"]'))
          .filter(node => visible(node) && !node.closest(TURN_SELECTOR));
        if (cards.length) {
          return cards.filter(node => !cards.some(other => other !== node && other.contains(node)));
        }
        return Array.from(document.querySelectorAll('.file-preview-container img, .input-area-container img[src^="blob:"], .input-area-container img[src^="data:image"]'))
          .filter(node => visible(node) && !node.closest(TURN_SELECTOR));
      };
      const uploadingNodes = () => Array.from(document.querySelectorAll(
        'uploader-file-preview mat-progress-spinner, uploader-file-preview [role="progressbar"], .file-preview-container mat-progress-spinner, .file-preview-container [role="progressbar"], .file-preview-container .loading-indicator'
      )).filter(node => visible(node) && !node.closest(TURN_SELECTOR));
      const previewImagesLoaded = (cards) => {
        const imgs = cards.flatMap(card => card.tagName === 'IMG' ? [card] : Array.from(card.querySelectorAll('img')));
        return imgs.length > 0 && imgs.every(img => img.complete && img.naturalWidth > 0);
      };
      const isUploadReady = (target) => {
        const cards = previewCards();
        if (cards.length < target) return false;
        const spinners = uploadingNodes();
        if (spinners.length === 0) return true;
        // Fallback: if preview thumbnail image is fully decoded and Send button is enabled, upload is done
        return previewImagesLoaded(cards) && Boolean(bridgeSendButton());
      };
      const cleanupGeminiAttachments = async () => {
        for (let pass = 0; pass < 3; pass++) {
          const rmBtns = Array.from(document.querySelectorAll(
            'uploader-file-preview button, [data-test-id="file-preview"] button, .file-preview-container button'
          )).filter(node => !node.closest(TURN_SELECTOR));
          if (!rmBtns.length) break;
          for (const b of rmBtns) { try { b.click(); } catch {} }
          await bridgeSleep(250);
        }
      };
      const beforeCount = previewCards().length;
      const targetCount = beforeCount + files.length;
      const dt = C.buildFileDataTransfer(files);
      const ed = bridgeComposer();
      if (!ed) throw bridgeError('ATTACHMENT_INPUT_NOT_FOUND', '未找到 Gemini 输入框以粘贴图片');
      try {
        ed.focus();
        ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      } catch {}
      // First wait briefly to see if paste was accepted by Gemini
      let attachedReady = await bridgeWait(() => {
        bridgeGuard(key, epoch);
        bridgeAssertUiReady();
        return isUploadReady(targetCount) ? true : null;
      }, 3000);
      // Only fall back to input[type=file] if paste did NOT create any preview card
      if (!attachedReady && previewCards().length <= beforeCount) {
        const fileInput = Array.from(document.querySelectorAll('input[type="file"]')).find(node => !node.disabled);
        if (fileInput) {
          try {
            fileInput.files = dt.files;
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          } catch {}
        }
      }
      if (!attachedReady) {
        attachedReady = await bridgeWait(() => {
          bridgeGuard(key, epoch);
          bridgeAssertUiReady();
          return isUploadReady(targetCount) ? true : null;
        }, 24000);
      }
      if (!attachedReady) {
        const diagCards = previewCards().map(n => n.tagName.toLowerCase() + (n.className ? '.' + String(n.className).trim().split(/\s+/).slice(0, 2).join('.') : ''));
        const diagSpin = uploadingNodes().map(n => n.tagName.toLowerCase() + '[' + (n.getAttribute('role') || '') + ']');
        const sendBtnReady = Boolean(bridgeSendButton());
        await cleanupGeminiAttachments();
        if (!useDraft && !automatic) { try { await bridgeClearComposer(bridgeComposer(), key, epoch); } catch {} }
        throw bridgeError(
          'ATTACHMENT_UPLOAD_TIMEOUT',
          `Gemini 图片附件上传超时（期望 ${targetCount}，cards=${diagCards.length}[${diagCards.join(',')}]，spinners=${diagSpin.length}[${diagSpin.join(',')}]，sendBtn=${sendBtnReady}）`
        );
      }
      await bridgeSleep(300);
    }
    // Gemini Work/Agent creates or enables the send button asynchronously
    // after the editor input event. Wait one full second before locating it.
    if (agentPageAtStart || workModeAtStart) await bridgeSleep(1000);
    const button = await bridgeWait(() => {
      bridgeGuard(key, epoch);
      bridgeAssertUiReady();
      if (automatic && bridgeAutoDraftBlocked()) throw bridgeError('DRAFT_NOT_EMPTY', '新增了附件或弹窗，自动发送已取消');
      if (bridgeStripRequiredMention(bridgeComposer()?.innerText) !== expected) throw bridgeError('DRAFT_CHANGED', '输入内容发生变化，已取消发送');
      return bridgeSendButton();
    }, 10000);
    if (!button) {
      if (!useDraft && !automatic) { try { await bridgeClearComposer(bridgeComposer(), key, epoch); } catch {} }
      throw bridgeError('NO_SEND_BUTTON', 'Gemini 发送按钮未就绪，已自动清空未发草稿');
    }
    const priorUsers = new Set(bridgeMessages().filter(item => item.role === 'user').map(item => item.id));
    const agentPage = agentPageAtStart || C.isGeminiAgentUrl(location.href);
    const workMode = workModeAtStart || bridgeModeState().mode === 'work';
    bridgeGuard(key, epoch);
    bridgeAssertUiReady();
    if (automatic && bridgeAutoDraftBlocked()) throw bridgeError('DRAFT_NOT_EMPTY', '新增了附件或弹窗，自动发送已取消');
    autoStopUserId = null;
    if (params.continuationGuard) {
      const record = bridgeAssertContinuation(params.continuationGuard, key, epoch);
      // Persist immediately before the one click; an unknown receipt must not resend.
      localStorage.setItem(record.sharedKey, record.token);
      sessionStorage.setItem(record.storageKey, record.token);
      if (record.toolTask) {
        localStorage.setItem(record.sharedTaskKey, record.toolTask);
        sessionStorage.setItem(record.toolKey, record.toolTask);
      }
    }
    const submissionMarker = agentPage ? 'submission:' + (timerRun?.token || crypto.randomUUID()) : null;
    if (timerRun) {
      bridgeAssertAgentTimer(params.agentTimerGuard, key, epoch);
      timerRun.clicked = true;
    }
    if (agentPage) {
      if (!automatic) clearAgentTimerStop(key);
      const source = bridgeMessages().filter(item => item.role === 'assistant').at(-1);
      if (source && !source.id.includes(':session-')) {
        localStorage.setItem(sharedContinuationKey(key, source.id), params.continuationGuard?.token || submissionMarker);
      }
      // Manual sends, continuation and timer sends all advance this one feed.
      localStorage.setItem(agentTimerLastClickKey(key), String(Date.now()));
      localStorage.setItem(agentTimerStopKey(key), submissionMarker);
    }
    let receipt = null;
    let receiptError = null;
    try {
      button.click();
      receipt = await bridgeWait(() => {
        if (epoch !== commandEpoch) throw bridgeError('COMMAND_CANCELLED', '发送等待已停止，请读取页面核对结果');
        const path = C.pageKey(location.href);
        const newConversation = !before.conversationId && Boolean(C.conversationId(location.href));
        if (path !== key && !newConversation) throw bridgeError('PAGE_CHANGED', '对话已切换，请读取页面核对发送结果');
        if (!before.conversationId && !newConversation && !agentPage && !workMode) return null;
        return bridgeMessages().find(item => item.role === 'user' &&
          !item.id.includes(':session-') && !priorUsers.has(item.id) &&
          bridgeStripRequiredMention(item.text) === expected);
      }, Array.isArray(params.attachments) && params.attachments.length ? 25000 : 10000);
    } catch (error) { receiptError = error; }
    if (receipt && timerRun) timerRun.receiptId = receipt.id;
    if (agentPage && localStorage.getItem(agentTimerStopKey(key)) === submissionMarker) {
      if (receipt) clearAgentTimerStop(key);
      else suspendAgentTimer(key, submissionMarker);
    }
    if (receipt && agentPage && !automatic) report('gemini-sent', '消息已提交');
    currentPage();
    if (receipt && before.pageMode) rememberMode(pageKey, before.pageMode);
    const after = bridgeRead({ last: 0 });
    return { ...after, ok: Boolean(receipt), submitted: Boolean(receipt), messageId: receipt?.id || null, mentionChip: mentionResult,
      ...(receipt ? {} : { code: 'SUBMISSION_UNCONFIRMED', error: '已点击发送，但未确认新消息；请先读取对话，避免重复派发' + (receiptError ? '（' + receiptError.message + '）' : '') }) };
  }
  async function bridgeStop() {
    const key = currentPage();
    commandEpoch++;
    const epoch = commandEpoch;
    if (C.isGeminiAgentUrl(key)) {
      suspendAgentTimer(key);
      report('gemini-agent-timer-stopped', '当前 Agent 对话的自动发送已停止');
    }
    autoStopUserId = bridgeMessages().filter(item => item.role === 'user').at(-1)?.id || 'no-user';
    resetReply();
    const ui = bridgeUiSnapshot();
    if (ui.uiBlocked) return { ok: false, provider: 'gemini', stopped: false, generating: bridgeGenerating(),
      ...ui, needsAttention: true, code: 'UI_BLOCKED', error: '本地自动操作已停止；页面有弹窗或遮罩，尚未确认生成停止' };
    const button = bridgeStopButton();
    if (!button) {
      const generating = bridgeGenerating();
      return { ok: !generating, provider: 'gemini', stopped: false, generating,
        ...(generating ? { code: 'STOP_CONTROL_UNAVAILABLE', error: 'Gemini 仍在运行，当前没有可用的停止按钮' } : {}) };
    }
    button.click();
    const stopped = Boolean(await bridgeWait(() => {
      if (!alive() || epoch !== commandEpoch) throw bridgeError('COMMAND_CANCELLED', '停止请求已变化，尚未确认生成停止');
      if (C.pageKey(location.href) !== key) throw bridgeError('PAGE_CHANGED', '对话已切换，尚未确认生成停止');
      return !bridgeGenerating();
    }, 6000));
    const afterUi = bridgeUiSnapshot();
    return { ok: stopped, provider: 'gemini', stopped, generating: bridgeGenerating(),
      ...afterUi, needsAttention: afterUi.uiBlocked,
      ...(stopped ? {} : { code: 'STOP_UNCONFIRMED', error: '尚未确认 Gemini 已停止，请读取页面状态' }) };
  }
  async function bridgeCommand(cmd, params) {
    const key = currentPage();
    if (params.agentTimerGuard && cmd !== 'send') throw bridgeError('AGENT_TIMER_REQUEST_INVALID', 'Agent 定时请求仅支持发送文字');
    if (cmd === 'read') return bridgeRead(params);
    if (cmd === 'get_mode') return { ok: true, provider: 'gemini', ...bridgeModeState() };
    if (cmd === 'stop') return bridgeStop();
    if (cmd === 'inspect' && !params.openMenu) return bridgeRead(params);
    if (!['inspect', 'send', 'send_draft', 'set_model', 'set_effort', 'ensure_chat_mode', 'ensure_work_mode', 'dismiss_wellbeing'].includes(cmd)) {
      throw bridgeError('UNSUPPORTED_GEMINI_COMMAND', 'Gemini 不支持该操作：' + cmd);
    }
    if (cmd === 'dismiss_wellbeing' && params.expectedUrl !== undefined && C.pageKey(params.expectedUrl) !== key) {
      throw bridgeError('PAGE_CHANGED', '对话已切换，未关闭弹窗');
    }
    if (bridgeMutation) throw bridgeError('BRIDGE_BUSY', '当前 Gemini 页面有操作尚未完成');
    if (params.continuationGuard) bridgeAssertContinuation(params.continuationGuard, key, commandEpoch);
    if (params.agentTimerGuard) {
      const run = bridgeAssertAgentTimer(params.agentTimerGuard, key, commandEpoch);
      if (run.claimed) throw bridgeError('AGENT_TIMER_ALREADY_HANDLED', '本轮 Agent 定时请求已处理，未重复发送');
      if (params.text !== run.text || params.continuationGuard || params.appendRule || params.clearDraft) {
        throw bridgeError('AGENT_TIMER_REQUEST_INVALID', 'Agent 定时发送内容或方式已变化');
      }
      run.claimed = true;
    }
    bridgeMutation = true;
    commandAgentTimerGuard = params.agentTimerGuard || null;
    commandDeadline = Math.min(Date.now() + (Array.isArray(params.attachments) && params.attachments.length ? 85000 : 45000),
      typeof params.deadline === 'number' && Number.isFinite(params.deadline) ? params.deadline : Infinity);
    const epoch = commandEpoch;
    try {
      bridgeGuard(key, epoch);
      const dismissed = await bridgeDismissWellbeing(key, epoch, params);
      bridgeGuard(key, epoch);
      if (cmd === 'dismiss_wellbeing' || !dismissed.ok) return dismissed;
      if (cmd === 'inspect') return await bridgeInspect(params, key, epoch);
      if (cmd === 'set_model') return await bridgeSetModel(params.model, key, epoch);
      if (cmd === 'set_effort') return await bridgeSetEffort(params.effort, key, epoch);
      if (cmd === 'ensure_chat_mode' || cmd === 'ensure_work_mode') return await bridgeSetMode(cmd === 'ensure_chat_mode' ? 'chat' : 'work', key, epoch);
      return await bridgeSend(params, key, epoch, cmd === 'send_draft',
        C.isGeminiAgentUrl(key) ? { includeMention: false, scheduled: Boolean(params.agentTimerGuard) } : {});
    } finally {
      commandDeadline = null;
      commandAgentTimerGuard = null;
      bridgeMutation = false;
      schedule();
      if (C.isGeminiAgentUrl(key)) void syncAgentTimer();
    }
  }
  function stopAgentTimer() {
    if (agentTimerHandle !== null) clearTimeout(agentTimerHandle);
    agentTimerHandle = null;
    agentTimerSignature = null;
    agentTimerPending = null;
    agentTimerSyncEpoch++;
  }
  function scheduleAgentTimer(signature, seconds) {
    if (!alive() || !C.isGeminiAgentUrl(location.href) || agentTimerSignature !== signature ||
        agentTimerStopped(C.pageKey(location.href))) return;
    if (agentTimerHandle !== null) clearTimeout(agentTimerHandle);
    agentTimerHandle = setTimeout(() => {
      agentTimerHandle = null;
      void runAgentTimer(signature);
    }, seconds * 1000);
  }
  async function syncAgentTimer() {
    const key = C.pageKey(location.href);
    if (!alive() || !C.isGeminiAgentUrl(key)) { stopAgentTimer(); return; }
    if (agentTimerStopped(key)) {
      stopAgentTimer();
      const confirming = localStorage.getItem(agentTimerStopKey(key))?.startsWith('submission:');
      report(confirming ? 'gemini-waiting-confirmation' : 'gemini-agent-timer-stopped',
        confirming ? '正在确认本轮发送，暂不追加消息' : '当前 Agent 对话的自动发送已停止，请核对对话后重新开启');
      return;
    }
    const syncEpoch = ++agentTimerSyncEpoch;
    try {
      const state = await runtime.sendMessage({ type: 'AIH_STATE' });
      if (!alive() || syncEpoch !== agentTimerSyncEpoch || C.pageKey(location.href) !== key) return;
      const settings = state?.settings;
      if (!state?.ok || state.pageKey !== key || !settings?.geminiAgentTimerEnabled ||
          !String(settings.geminiAgentTimerText || '').trim() || agentTimerStopped(key)) {
        stopAgentTimer();
        return;
      }
      const seconds = settings.geminiAgentTimerSeconds;
      const signature = agentTimerSettingsSignature(settings);
      if (agentTimerSignature === signature && (agentTimerHandle !== null || agentTimerRunning)) return;
      stopAgentTimer();
      agentTimerSignature = signature;
      scheduleAgentTimer(signature, seconds);
      report('gemini-agent-timer-ready', 'Agent 定时发送已开启，每 ' + seconds + ' 秒检查一次');
    } catch (error) { failed(error); }
  }
  async function runAgentTimer(signature) {
    const key = currentPage();
    if (!alive() || !C.isGeminiAgentUrl(key) || agentTimerSignature !== signature || agentTimerRunning || agentTimerStopped(key)) return;
    agentTimerRunning = true;
    const sourceMessages = bridgeMessages();
    const run = { pageKey: key, signature, epoch: commandEpoch, token: crypto.randomUUID(), text: '', claimed: false, clicked: false, receiptId: null,
      sourceUserId: sourceMessages.filter(item => item.role === 'user').at(-1)?.id,
      sourceAssistantId: sourceMessages.filter(item => item.role === 'assistant').at(-1)?.id };
    agentTimerPending = run;
    let requested = false;
    try {
      const state = await runtime.sendMessage({ type: 'AIH_STATE' });
      if (!alive() || agentTimerPending !== run || C.pageKey(location.href) !== key ||
          commandEpoch !== run.epoch || agentTimerSignature !== signature || agentTimerStopped(key)) return;
      const settings = state?.settings;
      const text = String(settings?.geminiAgentTimerText || '');
      if (!state?.ok || state.pageKey !== key || !settings?.geminiAgentTimerEnabled ||
          !text.trim() || agentTimerSettingsSignature(settings) !== signature) {
        stopAgentTimer();
        return;
      }
      if (bridgeMutation || continuationPending !== null || bridgeGenerating()) {
        report('gemini-agent-timer-waiting', 'Agent 正在处理或有其他操作，定时发送顺延');
        return;
      }
      const editor = bridgeComposer();
      if (!editor || editor.innerText.trim() || bridgeHasMentionChip(editor) || bridgeAutoDraftBlocked()) {
        report('gemini-agent-timer-draft', '输入框已有内容或页面未就绪，定时发送已跳过');
        return;
      }
      run.text = text;
      requested = true;
      // The worker owns window focus. Do not hold the page mutation lock while
      // waiting for it to send this exact pending round back to this document.
      const result = await runtime.sendMessage({
        type: 'AIH_GEMINI_AGENT_TIMER',
        agentTimerGuard: { pageKey: key, signature, epoch: run.epoch, token: run.token },
        text
      });
      const confirmed = result?.ok === true && result.submitted === true &&
        Boolean(run.receiptId) && result.messageId === run.receiptId;
      if (!confirmed && (run.clicked || result?.code === 'SUBMISSION_UNCONFIRMED' || result?.ok !== false)) {
        if (agentTimerPending === run || localStorage.getItem(agentTimerStopKey(key)) === 'submission:' + run.token) {
          suspendAgentTimer(key, 'submission:' + run.token);
        }
        if (alive() && C.pageKey(location.href) === key) report('gemini-agent-timer-unconfirmed', '定时发送未确认，当前页定时发送已停止，请先核对对话');
        return;
      }
      if (agentTimerPending !== run || !alive() || C.pageKey(location.href) !== key) return;
      if (confirmed) report('gemini-agent-timer-sent', 'Agent 定时文字已发送');
      else report('gemini-agent-timer-waiting', result.error || 'Agent 本轮未发送，等待下次检查');
    } catch (error) {
      if (requested && !run.receiptId && agentTimerPending === run) suspendAgentTimer(key, 'submission:' + run.token);
      if (alive() && C.pageKey(location.href) === key) report('gemini-agent-timer-error', error.message || 'Agent 定时发送失败');
    } finally {
      if (agentTimerPending === run) agentTimerPending = null;
      agentTimerRunning = false;
      if (alive()) { schedule(); void syncAgentTimer(); }
    }
  }
  async function check(manual = false) {
    if (!alive() || !C.isGeminiUrl(location.href) || bridgeMutation) return;
    if (busy) { queued = true; return; }
    busy = true;
    const intendedPage = currentPage();
    const intendedEpoch = commandEpoch;
    try {
      const state = await runtime.sendMessage({ type: 'AIH_STATE' });
      if (!state?.ok) throw new Error(state?.error || '无法读取开关');
      if (!alive() || currentPage() !== intendedPage || state.pageKey !== intendedPage ||
          commandEpoch !== intendedEpoch || bridgeMutation) return;
      if (state.version !== C.VERSION) { report('reload-required', '请重新加载 AI 辅助'); return; }
      if (!state.enabled) { resetReply(); report('gemini-disabled', 'Gemini 自动允许与续发已关闭'); return; }
      const ui = bridgeUiBlockState();
      if (ui.uiBlocked) {
        resetReply();
        const latestUserId = bridgeMessages().filter(item => item.role === 'user').at(-1)?.id || 'no-user';
        if (ui.uiBlockReason !== 'wellbeing-nudge' || state.settings?.executionPaused ||
            autoStopUserId === latestUserId || (C.isGeminiAgentUrl(intendedPage) && agentTimerStopped(intendedPage))) {
          report('gemini-ui-blocked', ui.uiBlockText || '页面有弹窗或遮罩，自动操作正在等待');
          return;
        }
        bridgeMutation = true;
        try {
          const result = await bridgeDismissWellbeing(intendedPage, intendedEpoch, { automatic: true });
          bridgeGuard(intendedPage, intendedEpoch);
          if (!result.ok) report('gemini-ui-blocked', result.error);
          else schedule();
        } finally {
          bridgeMutation = false;
        }
        return;
      }
      let confirmedAction = null;
      for (const [card, pendingAction] of pendingActions) {
        const { node, checkbox } = pendingAction;
        const cardGone = !visible(card);
        const attached = !cardGone && card.contains(node);
        const accepted = checkbox ? attached && checked(node) : cardGone || (attached && node.matches(':disabled, [aria-disabled="true"]'));
        if (accepted || cardGone) pendingActions.delete(card);
        if (accepted) confirmedAction = pendingAction;
      }
      const action = candidates()[0];
      if (!action) {
        if (pendingActions.size) report('gemini-pending', '有 ' + pendingActions.size + ' 项授权等待页面确认');
        else if (confirmedAction) report('gemini-allowed', '已自动选择“' + confirmedAction.text + '”');
        else await continueReply(manual);
        return;
      }
      handled.set(action.node, action.card);
      const checkbox = action.node.matches('input[type="checkbox"], [role="checkbox"], [role="menuitemcheckbox"]');
      if (!checkbox) completedCards.add(action.card);
      pendingActions.set(action.card, { ...action, checkbox });
      action.node.click();
      report('gemini-pending', '已点击“' + action.text + '”，等待页面确认');
      schedule();
    } catch (error) {
      if (['COMMAND_CANCELLED', 'PAGE_CHANGED', 'EXTENSION_UPDATED'].includes(error.code)) return;
      failed(error);
      if (alive()) report('gemini-error', '自动允许暂未完成，请检查页面');
    } finally {
      busy = false;
      if (queued) { queued = false; schedule(); }
    }
  }
  function schedule() {
    if (!alive() || pending !== null) return;
    pending = setTimeout(() => { pending = null; void check(); }, 80);
  }
  function onMessage(message, sender, respond) {
    if (!alive()) return;
    if (message?.type === 'AIH_BRIDGE_PING') { respond({ ok: true, version: C.VERSION, provider: 'gemini', url: location.href }); return; }
    if (message?.type === 'AIH_BRIDGE_CMD') {
      void bridgeCommand(message.cmd, message.params || {}).then(respond, error => respond({
        ok: false, provider: 'gemini', ...bridgeUiSnapshot(),
        ...(message.cmd === 'dismiss_wellbeing' ? { dismissed: false } : {}),
        code: error.code || 'GEMINI_ACTION_FAILED', error: error.message
      }));
      return true;
    }
    if (message?.type === 'AIH_PAGE_STATUS') { respond({ pageKey: currentPage(), status: lastStatus }); return; }
    if (!['AIH_CONFIG', 'AIH_CHECK_NOW', 'AIH_TICK'].includes(message?.type)) return;
    void check(message.type === 'AIH_CHECK_NOW').then(() => respond({ ok: true }), error => respond({ ok: false, error: error.message }));
    return true;
  }
  function onStorage(changes, area) {
    const change = area === 'local' && changes[C.SETTINGS_KEY];
    if (!change) return;
    const before = C.normalizeSettings(change.oldValue || {});
    const after = C.normalizeSettings(change.newValue || {});
    if (wellbeingDismissal?.automatic && (!after.geminiEnabled || after.executionPaused)) wellbeingDismissal.cancelled = true;
    if (before.geminiAgentTimerEnabled !== after.geminiAgentTimerEnabled ||
        agentTimerSettingsSignature(before) !== agentTimerSettingsSignature(after)) {
      stopAgentTimer();
      if (!before.geminiAgentTimerEnabled && after.geminiAgentTimerEnabled) {
        clearAgentTimerStop(C.pageKey(location.href));
      }
    }
    schedule();
    void syncAgentTimer();
  }
  function onSharedStorage(event) {
    if (event.storageArea !== localStorage || !alive()) return;
    const key = C.pageKey(location.href);
    if (event.key === agentTimerStopKey(key) || event.key === agentTimerLastClickKey(key)) {
      stopAgentTimer();
      if (event.key === agentTimerStopKey(key) && event.newValue === null &&
          ['gemini-waiting-confirmation', 'gemini-agent-timer-stopped'].includes(lastStatus?.code)) {
        report('gemini-ready', 'Agent 自动辅助已就绪');
      }
      void syncAgentTimer();
      schedule();
    } else if (event.key?.startsWith('aih:continued-source:' + key + ':') || event.key?.startsWith('aih:tool-task:' + key + ':')) {
      resetReply();
      schedule();
    }
  }
  function dispose() {
    resetReply();
    stopAgentTimer();
    active = false;
    clearTimeout(pending);
    pending = null;
    observer.disconnect();
    pendingActions.clear();
    handled.clear();
    completedCards.clear();
    window.removeEventListener('storage', onSharedStorage);
    try { runtime.onMessage.removeListener(onMessage); chrome.storage.onChanged.removeListener(onStorage); }
    catch (error) { if (runtime.id) console.warn('AI 辅助 Gemini 清理失败：' + error.message); }
  }
  window.addEventListener('storage', onSharedStorage);
  const observer = new MutationObserver(() => {
    if (candidate || document.querySelector(ASSISTANT_TURN_SELECTOR + ', ' + WELLBEING_SELECTOR + ', ' + UI_DIALOG_SELECTOR + ', ' + UI_BACKDROP_SELECTOR) ||
        handled.size || Array.from(document.querySelectorAll(controls)).some(node => allowed(label(node)))) schedule();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'aria-disabled', 'aria-label', 'aria-checked', 'aria-hidden', 'aria-modal', 'data-turn-status', 'hidden', 'inert', 'open', 'style', 'class'] });
  runtime.onMessage.addListener(onMessage);
  chrome.storage.onChanged.addListener(onStorage);
  void check();
  void syncAgentTimer();
})();
