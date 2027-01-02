(async () => {
  'use strict';
  const C = globalThis.AIHelperCore;
  if (!C || (!C.isChatUrl(location.href) && !C.isDotUrl(location.href))) return;
  const resetKey = 'ai-helper:v2:reset-generation';
  const generation = (await chrome.storage.local.get(resetKey))[resetKey];
  if (generation && sessionStorage.getItem(resetKey) !== generation) {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith('ai-helper:v2:')) sessionStorage.removeItem(key);
    }
    sessionStorage.setItem(resetKey, generation);
  }
  const previous = globalThis.__aiHelperV2;
  if (previous?.version === C.VERSION && previous.alive()) return;
  previous?.dispose();
  globalThis.__aiHelperInstance = null;
  const runtime = chrome.runtime;
  const owner = { version: C.VERSION, alive: () => Boolean(runtime.id) && globalThis.__aiHelperV2 === owner, dispose };
  globalThis.__aiHelperV2 = owner;
  let config = C.normalizeSettings();
  let enabled = false;
  let activeWindowId = null;
  let job = null;
  let timer = null;
  let observer = null;
  let pendingTimer = null;
  let busy = false;
  let forceQueued = false;
  let manualQueued = false;
  let lastSubmissionAt = 0;
  let receiptBusy = false;
  let receiptTimer = null;
  let completionTask = null;
  let completionReceipt = null;
  let executionEpoch = 0;
  let bridgeCommandEpoch = 0;
  let executionHold = false;
  let resuming = false;
  let compatible = true;
  let lastCheck = 0;
  let currentPath = location.pathname;
  let page = { key: C.pageKey(location.href) };
  let jobPage = null;
  let lastStatus = null;
  let delivery = null;
  const clicked = new WeakSet();
  const allowClickedAt = new WeakMap();
  let autoAllowTimer = null, allowPollTimer = null;
  const retryTimes = new WeakMap();
  const OWN = 'ai-helper:v2:owned-draft';
  const ACK = 'ai-helper:v2:last-ack';
  const OLD_OWN = 'ai-helper:v2:reconciled-draft';
  const tokenKey = 'ai-helper:v2:tab-token';
  const handoffMarker = location.hash.match(/^#ai-helper-handoff=([^&]+)/);
  let tabToken = handoffMarker ? 'handoff:' + decodeURIComponent(handoffMarker[1]) : sessionStorage.getItem(tokenKey) || crypto.randomUUID();
  if (sessionStorage.getItem(tokenKey) !== tabToken) sessionStorage.setItem(tokenKey, tabToken);
  const SENT = 'ai-helper:v2:last-response:';
  const LOAD_ERROR = { code: 'load-error', message: '当前对话无法加载' };
  function alive() { return owner.alive(); }
  async function send(message) { if (!alive()) throw new Error('插件已更新'); return runtime.sendMessage({ ...message, token: tabToken }); }
  function visible(node) {
    if (!(node instanceof HTMLElement) || node.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  function usable(node) { return visible(node) && !node.matches(':disabled, [aria-disabled="true"]'); }
  function label(node) {
    const strip = C.stripButtonShortcut || C.normalizeText;
    if (node instanceof HTMLElement && node.querySelector('kbd')) {
      const clone = node.cloneNode(true);
      clone.querySelectorAll('kbd, .sr-only').forEach(n => n.remove());
      const clean = strip(clone.innerText || clone.textContent || '');
      if (clean) return clean;
    }
    return strip(node?.innerText || node?.value || node?.getAttribute?.('aria-label') || node?.getAttribute?.('title'));
  }
  function composer(includeDisabled = false) {
    const selector = '#prompt-textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-composer-markdown], textarea[placeholder]' + (includeDisabled ? ', [contenteditable][role="textbox"], [contenteditable][data-composer-markdown]' : '');
    return [...document.querySelectorAll(selector)].find(node => includeDisabled ? visible(node) : usable(node) && node.getAttribute('contenteditable') !== 'false') || null;
  }
  function draft(node = composer()) { return C.normalizeText(node?.value ?? node?.innerText ?? ''); }
  function messageVisible(node) {
    if (!(node instanceof HTMLElement) || node.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    }
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return true;
    return [...node.children].some(messageVisible);
  }
  function turns(role) {
    if (C.isDotConversationUrl(location.href)) {
      return dotMessageRows().filter(node => role === 'user'
        ? node.classList.contains('self')
        : node.getAttribute('data-dot-message') === 'true');
    }
    const marked = [...document.querySelectorAll(`[data-message-author-role="${role}"]`)].filter(messageVisible);
    if (marked.length) return marked;
    if (role === 'user') {
      const bubbles = [...document.querySelectorAll('[data-user-message-bubble="true"], [data-conversation-role="user"]')]
        .map(node => node.matches('h4, [role="heading"]') ? (node.closest('[data-transcript-key], [data-turn-key]') || node.parentElement) : node)
        .filter(messageVisible);
      if (bubbles.length) {
        const dedup = [...new Set(bubbles)];
        return dedup.filter(n => !dedup.some(o => o !== n && o.contains(n)));
      }
      // Virtualized thread fallback: long prompts may be scrolled/virtualized out of DOM while [data-turn-key] is live
      const virtualTurns = [...document.querySelectorAll('[data-turn-key]')]
        .filter(node => node.querySelector('[data-talvt-turn-state]') && messageVisible(node));
      if (virtualTurns.length) return virtualTurns;
    } else if (role === 'assistant') {
      const respNodes = [...document.querySelectorAll('[data-chatgpt-assistant-response], [data-local-conversation-final-assistant="true"]')]
        .filter(messageVisible);
      if (respNodes.length) {
        const dedup = [...new Set(respNodes)];
        // Prefer inner [data-chatgpt-assistant-response] when wrapped inside [data-local-conversation-final-assistant]
        return dedup.filter(n => !dedup.some(o => o !== n && n.contains(o)));
      }
    }
    const pattern = role === 'user' ? /^(你说|您说|You said)\s*[:：]/i : /^(ChatGPT\s*说|ChatGPT said|ChatGPT says)\s*[:：]/i;
    const nodes = [...document.querySelectorAll('h4, [role="heading"][aria-level="4"]')]
      .filter(heading => pattern.test(heading.textContent.trim()))
      .map(heading => heading.closest('[data-chatgpt-assistant-response], [data-local-conversation-final-assistant="true"], [data-testid^="conversation-turn-"], article') || heading.parentElement)
      .filter(messageVisible);
    return [...new Set(nodes)];
  }

  function dotMessageBody(node) {
    const bodies = [...(node?.querySelectorAll('.message-text[data-dot-selectable-message="true"]') || [])];
    return bodies.length === 1 ? bodies[0] : null;
  }
  function turnBodyClone(node) {
    const body = C.isDotConversationUrl(location.href) ? dotMessageBody(node) : node;
    if (!body) return null;
    const clone = body.cloneNode(true);
    clone.querySelectorAll('h4, button, [role="button"], [aria-hidden="true"], .sr-only, .message-meta, time, [data-message-timestamp], [data-markdown-copy="exclude"]').forEach(n => n.remove());
    return clone;
  }
  function turnText(node) {
    const body = C.isDotConversationUrl(location.href) ? dotMessageBody(node) : node;
    return C.normalizeText(body?.innerText || '').replace(/^(你说|您说|You said)[:：]\s*/i, '');
  }
  function dotActivity() {
    const indicators = [...conversationRoot().querySelectorAll('.working-indicator')]
      .filter(node => !node.closest('article.message-row, nav, aside, [hidden], [inert], [aria-hidden="true"]'));
    if (indicators.length !== 1) return null;
    const indicator = indicators[0], bubble = indicator.querySelector('.typing-bubble');
    if (!bubble) return null;
    const flags = [indicator.getAttribute('data-visible'), bubble.getAttribute('data-active'), bubble.getAttribute('data-visible')];
    if (flags.some(value => value === 'true')) return true;
    return flags.every(value => value === 'false') ? false : null;
  }
  function dotReplyReady() {
    if (!C.isDotConversationUrl(location.href) || dotActivity() !== false || !composer() || readOwned()?.clickedAt) return false;
    const rows = dotMessageRows(), user = rows.filter(node => node.classList.contains('self')).at(-1);
    const assistant = rows.filter(node => node.getAttribute('data-dot-message') === 'true').at(-1);
    if (!user || !assistant || rows.indexOf(assistant) < rows.indexOf(user) || rows.at(-1) !== assistant) return false;
    if ([user, assistant].some(node => node.classList.contains('pending') || !node.getAttribute('data-message-id')?.includes('~'))) return false;
    return Boolean(turnText(assistant)) && !findAction('allow', true) && !findAction('retry', true);
  }
  function conversationIdleReady() { return C.isDotConversationUrl(location.href) ? dotReplyReady() : voiceReady(); }
  function conversationRoot() {
    return [...document.querySelectorAll('[aria-label="对话"], [aria-label="Conversation"], main, [role="main"]')].find(visible) || document.body;
  }
  function conversationLoadFailed() {
    if (!C.isConversationUrl(location.href)) return false;
    const root = conversationRoot();
    if (!root) return false;
    const failed = text => C.CONVERSATION_LOAD_ERROR.test(C.normalizeText(text));
    const headings = root.querySelectorAll('h1, h2, [role="alert"], [role="status"], [data-testid*="error"]');
    if ([...headings].some(node => failed(node.innerText) && visible(node) && !node.closest('[data-message-author-role], [data-testid^="conversation-turn-"], pre, code, blockquote, nav, aside'))) return true;
    if (composer(true)) return false;
    const text = root.innerText || '';
    return text.length <= 1800 && text.split('\n').some(failed) && !turns('user').length && !turns('assistant').length;
  }
  function composerButtons() {
    const editor = composer(true), root = editor?.closest('form') || editor?.parentElement;
    return root ? [...root.querySelectorAll('button')] : [];
  }
  function stopControls() {
    return composerButtons().filter(node =>
      node.matches('button[data-testid="stop-button"], button[aria-label*="Stop generating" i], button[aria-label="停止"], button[aria-label*="停止生成"]') &&
      !node.closest('[data-message-author-role], [data-turn-key], [data-testid^="conversation-turn-"], article.message-row, .message-text, pre, code, blockquote'));
  }
  function stopButton() { return stopControls().find(node => usable(node) && !node.closest('[aria-disabled="true"]')) || null; }
  function generating() {
    return stopControls().some(visible) || (C.isDotConversationUrl(location.href) &&
      (dotActivity() === true || dotMessageRows().at(-1)?.classList.contains('pending') === true));
  }
  function executionAllowed(epoch = null) { return compatible && (epoch === null ? !config.executionPaused && !executionHold : epoch === config.executionEpoch && epoch >= executionEpoch); }
  function targetManualEpoch() { return config.windows[String(activeWindowId)] !== false && job?.role === 'target' && job.sameTab === true && job.manualDelivery === true && job.phase !== 'confirmed' && job.executionEpoch === config.executionEpoch ? job.executionEpoch : null; }
  function interrupted() {
    const nodes = [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')];
    const latest = turns('assistant').at(-1);
    if (latest && (latest.innerText || '').length < 160) nodes.push(latest);
    return nodes.some(node => visible(node) && /连接已中断.{0,25}等待完整答复/.test(node.innerText || ''));
  }
  function voiceReady() { return composerButtons().some(node => usable(node) && /开始语音|start voice|voice mode|waveform/i.test([node.getAttribute('aria-label'), node.getAttribute('data-testid'), node.getAttribute('title')].join(' ')) && !/听写|dictat|microphone/i.test(node.getAttribute('aria-label') || '')); }
  function completedAssistantWithoutUser() {
    if (!C.isConversationUrl(location.href) || turns('user').length || !voiceReady() || generating() || interrupted() || stoppedWithoutReply() || findAction('retry', true) || findAction('carry', true)) return null;
    const assistants = turns('assistant'), assistant = assistants.at(-1);
    if (!assistant) return null;
    const body = assistant.cloneNode(true);
    body.querySelectorAll('h4, button, [role="button"], [aria-hidden="true"], .sr-only').forEach(node => node.remove());
    if (!C.normalizeText(body.textContent)) return null;
    const laterTurn = [...conversationRoot().querySelectorAll('[data-turn-key], [data-message-author-role], [data-testid^="conversation-turn-"]')].some(node =>
      node !== assistant && !node.contains(assistant) && !assistant.contains(node) && messageVisible(node) && (assistant.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING));
    if (laterTurn) return null;
    const finished = /^(回答已完成|回复已完成|已完成回答|已完成回复|Response completed?|Answer completed?|Finished responding)[.!。]?$/i;
    const eligible = node => {
      if (!(node instanceof HTMLElement) || node.closest('[hidden], [inert], [aria-hidden="true"], nav, aside, [role="navigation"], [role="dialog"], [role="alertdialog"], form, [contenteditable], textarea, input, article, [data-turn-key], [data-message-author-role], [data-testid^="conversation-turn-"], blockquote, pre, code, script, style, template') || assistants.some(turn => turn.contains(node))) return false;
      for (let parent = node; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    for (const node of document.querySelectorAll('[role="status"], [aria-live], .sr-only')) {
      if (finished.test(C.normalizeText(node.textContent)) && eligible(node)) return assistant;
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (finished.test(C.normalizeText(node.textContent)) && eligible(node.parentElement)) return assistant;
    }
    return null;
  }
  function syncPage(reset = false) {
    const key = C.pageKey(location.href);
    if (reset || key !== page.key) {
      page = { key };
      lastStatus = null;
    }
    return page;
  }
  function status(code, message, fromPage = page) {
    if (!alive() || fromPage !== syncPage() || (lastStatus?.code === code && lastStatus.message === message)) return;
    lastStatus = { code, message };
    void send({ type: 'AIH_STATUS', pageKey: fromPage.key, ...lastStatus }).catch(() => {});
  }
  async function phase(value) {
    const target = job;
    if (target?.role !== 'target' || (target.phase === value && !target.receiptOnly)) return;
    const targetPageUrl = location.href;
    const result = await send({ type: 'AIH_PHASE', jobId: target.id, phase: value, targetPageUrl });
    if (!result?.ok) throw new Error(result?.error || '接续保存失败');
    if (job?.id !== target.id || location.href !== targetPageUrl) return;
    job.phase = value;
    if (value === 'confirmed') {
      job.targetConversationId = C.conversationId(targetPageUrl);
      job.receiptOnly = false;
      await C.pruneConfirmed(job);
    }
  }
  function currentAction(button, kind = null) {
    if (button.closest('nav, [role="navigation"], aside:not([role="alert"]):not([role="alertdialog"])')) return false;
    const users = turns('user');
    const last = users.at(-1);
    if (kind === 'allow') {
      if (button.closest('pre, code, blockquote, q, [contenteditable="true"], [data-message-author-role="user"], [data-user-message-bubble="true"]')) return false;
      const inApprovalCard = Boolean(button.closest('[data-composer-request-card], [data-codex-approval-surface="true"], [data-transcript-key*="approval"], [role="dialog"], [role="alertdialog"]'));
      if (!inApprovalCard && users.some(turn => turn.contains(button) && !turn.hasAttribute('data-turn-key'))) return false;
      const pCard = permissionCardFor(button);
      if (C.protectedPermission(pCard?.innerText || '')) return false;
      if (inApprovalCard && isToolPermissionCard(pCard)) return true;
      if (C.isDotUrl(location.href)) {
        const row = button.closest('article.message-row');
        if (row) {
          if (row.classList.contains('self')) return false;
          return !last || Boolean(last.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING);
        }
        if (isToolPermissionCard(pCard)) return true;
        return Boolean(last) && conversationRoot().contains(button) && Boolean(last.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING);
      }
      if (isToolPermissionCard(pCard)) {
        return !last || last.contains(button) || !(button.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING) || Boolean(button.closest('[role="dialog"], [role="alertdialog"]'));
      }
    }
    if (C.isDotConversationUrl(location.href)) {
      if (!last || button.closest('pre, code, blockquote, q')) return false;
      const row = button.closest('article.message-row');
      if (row) return (kind === 'retry' && row === last) || (row.getAttribute('data-dot-message') === 'true' &&
        Boolean(last.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING));
      return conversationRoot().contains(button) && Boolean(last.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING);
    }
    return !last || last.contains(button) || !(button.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING);
  }
  function roundEndNotice() {
    if (!C.conversationId(location.href) || !composer() || findAction('retry')) return null;
    const user = turns('user').at(-1), assistant = turns('assistant').at(-1);
    if (!user && !assistant) return null;
    const timeout = /^(?:消息(?:传输|传送|传递|发送)?超时[。！!，,：:\s]*请重试|(?:message (?:transmission |delivery )?timed out)[.!\s]*please (?:try again|retry))[。.!！]?$/i;
    const switched = /^(?:(?:(?:你|您)的?)?(?:账号|帐号|账户|帐户)(?:已经|已)(?:被)?切换|(?:你|您)(?:已经|已)切换(?:了)?(?:账号|帐号|账户|帐户)|(?:your account (?:has (?:been )?|was )?(?:switched|changed)|you(?: have|'ve) switched accounts))(?:[。.!！,，]\s*(?:请(?:重试|刷新(?:页面)?(?:后重试)?)|please (?:try again|refresh the page)))?[。.!！]?$/i;
    const root = conversationRoot();
    for (const node of root.querySelectorAll('div, p, span, [role="alert"], [role="status"]')) {
      if (node.children.length && !node.matches('[role="alert"], [role="status"]') && !node.querySelector(':scope > br')) continue;
      const text = C.normalizeText(node.textContent);
      if (!(timeout.test(text) || switched.test(text)) || !visible(node)) continue;
      if (node.closest('nav, aside, form, [contenteditable], pre, code, blockquote, [data-message-author-role]')) continue;
      if ([user, assistant].some(turn => turn && (turn.contains(node) || !(turn.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)))) continue;
      return node;
    }
    return null;
  }
  function stoppedWithoutReply() {
    const root = conversationRoot();
    const users = turns('user');
    return [...root.querySelectorAll('span, p, [role="status"], [role="alert"]')].some(node =>
      /^(已停止思考|思考已停止|无法思考|Stopped thinking|Thinking stopped|Unable to think)$/i.test(C.normalizeText(node.textContent)) &&
      !users.some(turn => turn.contains(node)) && visible(node) && currentAction(node));
  }
  function cardFor(button) {
    const row = C.isDotConversationUrl(location.href) ? button.closest('article.message-row') : null;
    let node = button.parentElement;
    for (let depth = 0; node && depth < 9 && node !== document.body; depth++, node = node.parentElement) {
      if (row && !row.contains(node)) break;
      const text = C.normalizeText(node.innerText);
      if (text.length > 2400) break;
      if (node.matches('[role="dialog"], [role="alert"], [role="alertdialog"]') || /超时|失败|错误|异常|重试|再试|重置|允许|登录信息|error|failed|expired|unavailable|challenge|allow|credentials/i.test(text)) return node;
    }
    return button.parentElement;
  }
  function permissionBlocked() {
    for (const button of document.querySelectorAll('button, [role="dialog"], [role="alertdialog"]')) {
      if (!visible(button)) continue;
      let node = button;
      for (let i = 0; node && node !== document.body && i < 9; i++, node = node.parentElement) {
        const text = C.normalizeText(node.innerText);
        if (node.querySelector('#prompt-textarea, textarea, [contenteditable=true]') || text.length > 2400) break;
        if (C.protectedPermission(text)) return true;
      }
    }
    return false;
  }

  function isApprovalSurface(node) {
    return Boolean(node instanceof Element && node.matches('[data-composer-request-card], [data-codex-approval-surface="true"]'));
  }
  function isToolPermissionCard(node) {
    if (!node) return false;
    const text = C.normalizeText(node.innerText || '');
    if (!text || text.length > 2400) return false;
    if (C.protectedPermission(text)) return false;
    const btns = [...node.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')].filter(visible);
    if (btns.length < 2) return false;
    const hasAllow = btns.some(b => C.category(label(b)) === 'allow');
    const hasDeny = btns.some(b => C.isDenyLabel?.(label(b)));
    const hasPromptCopy = isApprovalSurface(node) || /请求了权限|requested permission|是否允许\s*ChatGPT|Allow\s+ChatGPT\s+to\s+use|使用你的\s*Chrome|use your Chrome|读取你打开的标签页|read your open tabs|Allow .{1,80} to (?:run|use|call|access|execute)|允许.{1,60}(?:运行|使用|调用|执行|访问)|Remote Desktop Commander|Desktop Commander|Allow this tool for this (?:conversation|chat|session|thread)/i.test(text);
    return hasAllow && (hasDeny || hasPromptCopy);
  }
  function permissionCardFor(button) {
    const directSurface = button.closest?.('[data-composer-request-card], [data-codex-approval-surface="true"]');
    if (directSurface && !directSurface.querySelector('#prompt-textarea, textarea, [contenteditable="true"]')) return directSurface;
    const row = C.isDotUrl(location.href) ? button.closest('article.message-row') : null;
    let node = button.parentElement;
    for (let depth = 0; node && depth < 10 && node !== document.body; depth++, node = node.parentElement) {
      if (row && !row.contains(node)) break;
      if (node.querySelector('#prompt-textarea, textarea, [contenteditable="true"]')) break;
      const text = C.normalizeText(node.innerText || '');
      if (text.length > 2400) break;
      if (isToolPermissionCard(node)) return node;
    }
    return cardFor(button);
  }
  function pickPreferredAllowButton(includeDisabled = false) {
    const allBtns = [...document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')];
    const candidates = allBtns.filter(button =>
      (includeDisabled ? visible(button) : usable(button)) &&
      C.category(label(button)) === 'allow' &&
      currentAction(button, 'allow') &&
      !C.protectedPermission(permissionCardFor(button)?.innerText || '')
    );
    if (!candidates.length) return null;
    const targetCard = permissionCardFor(candidates.at(-1));
    const cardAllowBtns = targetCard ? candidates.filter(b => targetCard.contains(b)) : candidates;
    const pool = cardAllowBtns.length ? cardAllowBtns : candidates;
    const alwaysBtn = pool.find(b => C.isAlwaysAllowLabel?.(label(b)));
    if (alwaysBtn) return alwaysBtn;
    if (targetCard && isToolPermissionCard(targetCard)) {
      const cardBtns = [...targetCard.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')]
        .filter(b => includeDisabled ? visible(b) : usable(b));
      const onceIdx = cardBtns.findIndex(b => C.isAllowOnceLabel?.(label(b)));
      const denyIdx = cardBtns.findIndex((b, idx) => idx > onceIdx && C.isDenyLabel?.(label(b)));
      if (onceIdx >= 0 && denyIdx - onceIdx >= 2) {
        const secondOption = cardBtns[onceIdx + 1];
        if (secondOption && !C.isDenyLabel?.(label(secondOption))) return secondOption;
      }
    }
    return pool.at(-1) || null;
  }
  let reviewRunInFlight = false, lastReviewRunCheckAt = 0;
  function tryAutoReviewRun() {
    if (!alive() || !compatible || !config.features.allow || !executionAllowed()) return;
    if (!C.isChatUrl(location.href) && !C.isDotUrl(location.href)) return;
    if (reviewRunInFlight) return;
    const now = Date.now();
    if (now - lastReviewRunCheckAt < 2000) return;
    if (!document.querySelector('iframe')) return;
    lastReviewRunCheckAt = now;
    reviewRunInFlight = true;
    chrome.runtime.sendMessage({ type: 'AIH_CLICK_REVIEW_RUN' }, res => {
      reviewRunInFlight = false;
      void chrome.runtime.lastError;
      if (res?.clicked) {
        status('allowed', '已自动点击审核确认：' + (res.label || 'Run'));
      }
    });
  }
  const dotOptionClickedAt = new WeakMap();
  let lastDotOptionHash = '', lastDotOptionAt = 0;
  const DOT_OPT_STRIP_NEG_RE = /(?:不|非|绝不|勿|不要|禁止|免|无需|暂不|不会)\s*(?:部署|发布|推送|上线|改动|修改|触碰|写入|操作|影响|跳过|绕过|覆盖|删除|回滚)\s*(?:到\s*)?(?:生产|线上|正式环境|生产环境|生产库|门禁|检查|校验|业务规则|主机|数据)?/g;
  const DOT_OPT_STRIP_NEG_EN_RE = /(?:without|no|not|never|don['’]?t)\s+(?:deploy(?:ing)?\s+(?:to\s+)?prod(?:uction)?|touch(?:ing)?\s+prod(?:uction)?|skip(?:ping)?\s+(?:gates?|checks?|ci|tests?))/gi;
  const DOT_OPT_HIGH_RISK_RE = /(?:部署到?生产|发布到?生产|上线生产|生产环境|生产库|生产数据|production\s+(?:deploy|db|database|release)|prod\s+deploy|跳过门禁|跳过检查|绕过门禁|绕过检查|skip\s+(?:gate|check|ci|test)|强制覆盖|force[\s-]?push|reset\s+--hard|删库|drop\s+(?:table|database)|truncate\s+table|rm\s+-rf|不可逆删除|清空数据|架构重构|推翻架构)/i;
  const DOT_OPT_DEFER_RE = /^(?:先只读|仅只读|暂不|先不|停止|取消|中止|放弃|跳过本次|仅准备.*暂不|不改|不执行|read[- ]?only|cancel|abort|stop|defer|skip)/i;
  function stripDotNegations(text) {
    return String(text || '').replace(DOT_OPT_STRIP_NEG_RE, '').replace(DOT_OPT_STRIP_NEG_EN_RE, '');
  }
  function findDotOptionGroup(row) {
    if (!row || row.classList.contains('self') || row.classList.contains('pending')) return null;
    const allBtns = [...row.querySelectorAll('button, [role="button"]')]
      .filter(b => visible(b) && !b.closest('pre, code, nav, form'));
    if (allBtns.length < 2) return null;
    const groups = new Map();
    for (const btn of allBtns) {
      const p1 = btn.parentElement;
      const p2 = p1?.parentElement;
      for (const anc of [p1, p2]) {
        if (!anc || anc === row) continue;
        if (!groups.has(anc)) groups.set(anc, []);
        groups.get(anc).push(btn);
      }
    }
    for (const btns of groups.values()) {
      if (btns.length < 2 || btns.length > 5) continue;
      // Already answered if any sibling is disabled, checked, pressed, or displays a checkmark
      const alreadyAnswered = btns.some(b =>
        !usable(b) ||
        b.getAttribute('aria-pressed') === 'true' ||
        b.getAttribute('aria-checked') === 'true' ||
        b.getAttribute('data-selected') === 'true' ||
        b.getAttribute('data-checked') === 'true' ||
        /[✓✔]/.test(b.innerText || '')
      );
      if (alreadyAnswered) continue;
      const texts = btns.map(b => C.normalizeText(b.innerText || b.getAttribute('aria-label') || ''));
      if (texts.some(t => t.length < 4 || t.length > 220)) continue;
      const sequentialTail = texts.every((t, i) => new RegExp(`[^\\d]${i + 1}$`).test(t));
      const sequentialHead = texts.every((t, i) => new RegExp(`^${i + 1}[.、)\\s]`).test(t));
      if (sequentialTail || sequentialHead) {
        return btns.map((btn, i) => ({
          btn,
          index: i,
          text: texts[i].replace(new RegExp(`\\s*${i + 1}$`), '').replace(new RegExp(`^${i + 1}[.、)\\s]+`), '').trim(),
        }));
      }
    }
    return null;
  }
  function tryAutoDotOption() {
    if (!alive() || !compatible || !config.features.allow || !executionAllowed()) return false;
    if (!C.isDotUrl(location.href)) return false;
    // Note: Dot keeps showing the gear/dots activity indicator while displaying an interactive
    // option card, so do NOT gate on dotActivity() === true here.
    if (permissionBlocked()) return false;
    const rows = dotMessageRows();
    if (!rows.length) return false;
    let targetRow = null, options = null;
    for (const row of rows.slice(-5).reverse()) {
      if (!row || row.classList.contains('self') || row.classList.contains('pending')) continue;
      const found = findDotOptionGroup(row);
      if (found) { targetRow = row; options = found; break; }
    }
    if (!targetRow || !options) return false;
    const now = Date.now();
    const prevRowAt = dotOptionClickedAt.get(targetRow) || 0;
    if (now - prevRowAt < 15000) return false;
    const cardText = turnText(targetRow) || C.normalizeText(targetRow.innerText || '');
    const cardHash = C.hash(cardText + '|' + options.map(o => o.text).join('|'));
    if (cardHash === lastDotOptionHash && now - lastDotOptionAt < 15000) return false;
    const cardClean = stripDotNegations(cardText);
    if (DOT_OPT_HIGH_RISK_RE.test(cardClean)) {
      status('waiting-user-decision', '检测到高风险确认选项，等待手动选择');
      return false;
    }
    // Default to Option 1 unless Option 1 itself triggers the irreversible high-risk redline.
    const firstOpt = options[0];
    let picked = null;
    if (firstOpt && !DOT_OPT_HIGH_RISK_RE.test(stripDotNegations(firstOpt.text))) {
      picked = firstOpt;
    } else {
      const safeOptions = options.filter(o => !DOT_OPT_HIGH_RISK_RE.test(stripDotNegations(o.text)));
      picked = safeOptions.find(o => !DOT_OPT_DEFER_RE.test(o.text)) || safeOptions[0] || null;
    }
    if (!picked) {
      status('waiting-user-decision', '无安全自动推进选项，等待手动选择');
      return false;
    }
    dotOptionClickedAt.set(targetRow, now);
    lastDotOptionHash = cardHash;
    lastDotOptionAt = now;
    try { picked.btn.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch {}
    picked.btn.click();
    status('allowed', '已自动选择选项 ' + (picked.index + 1) + '：' + picked.text.slice(0, 32));
    return true;
  }
  function tryAutoAllow() {
    if (!alive() || !compatible || !config.features.allow || !executionAllowed()) return false;
    if (!C.isChatUrl(location.href) && !C.isDotUrl(location.href)) return false;
    if (permissionBlocked()) return false;
    const button = pickPreferredAllowButton(false);
    if (!button) return false;
    const now = Date.now();
    const prev = allowClickedAt.get(button) || 0;
    if (now - prev < 4000) return false;
    allowClickedAt.set(button, now);
    clicked.add(button);
    try { button.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch {}
    button.click();
    status('allowed', '已自动点击：' + (label(button) || '允许'));
    return true;
  }
  function findAction(kind, includeDisabled = false) {
    if (kind === 'allow') return pickPreferredAllowButton(includeDisabled);
    if (kind === 'carry' && C.isHelperConversationUrl(location.href)) {
      const latest = [turns('assistant').at(-1), turns('user').at(-1)].filter(Boolean);
      const notice = [...document.querySelectorAll('[role="alert"],[role="alertdialog"]')].find(node =>
        visible(node) && !node.closest('nav, form, [contenteditable], pre, blockquote, [data-message-author-role]') &&
        /^你已达到此对话的长度上限[，,。]\s*你可以开始新聊天以继续对话[。.!！]?$/.test(C.normalizeText(node.innerText)) &&
        latest.every(turn => !turn.contains(node) && (turn.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)));
      if (notice) return notice;
    }
    return [...document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')].find(button => {
      if (!(includeDisabled ? visible(button) : usable(button)) || !currentAction(button, kind) || C.category(label(button)) !== kind) return false;
      if (kind === 'carry') {
        if (turns('user').some(turn => turn.contains(button))) return false;
        const alert = button.closest('[role="alert"], [role="alertdialog"]');
        if (alert && /Unknown error|达到此对话的长度上限|对话.{0,12}(?:长度|长度上限)|conversation.{0,35}(?:too long|length|maximum)/i.test(C.normalizeText(alert.innerText))) return true;
        let parent = button;
        for (let i = 0; parent && i < 9; i++, parent = parent.parentElement) {
          const text = C.normalizeText(parent.innerText);
          if (text.length > 2400) break;
          if (/达到此对话的长度上限|对话.{0,12}(?:长度|长度上限)|conversation.{0,35}(?:too long|length|maximum)/i.test(text)) return true;
          if (/^Unknown error[.!。！]?$/i.test(C.normalizeText(text.replace(label(button), ''))) && !turns('user').some(turn => turn.contains(button))) return true;
        }
        return false;
      }
      if (kind === 'retry' && /重置|reset/i.test(label(button))) return /超时|失败|错误|异常|expired|failed|error|unavailable|challenge|重置.*(?:连接|会话)/i.test(cardFor(button)?.innerText || '');
      return true;
    }) || null;
  }
  function clickLogin() {
    if (!config.features.login) return false;
    for (const button of document.querySelectorAll('button, input[type="submit"]')) {
      if (!usable(button) || C.category(label(button)) !== 'login') continue;
      let node = button.parentElement;
      for (let i = 0; node && node !== document.body && i < 9; i++, node = node.parentElement) {
        const text = C.normalizeText(node.innerText);
        if (text.length > 2400) break;
        if (!/请输入您的登录信息以继续|enter your (?:login information|credentials) to continue/i.test(text) || !/https:\/\/(?:[a-z0-9-]+\.)*679015\.xyz(?=[/\s]|$)/i.test(text)) continue;
        const fields = [...node.querySelectorAll('input')].filter(usable);
        if (!fields.some(f => f.type === 'password' && f.value) || !fields.some(f => /^(text|email|tel)$/.test(f.type) && f.value.trim()) || clicked.has(node)) continue;
        clicked.add(node);
        button.click();
        status('login', '已点击已填写的登录确认');
        return true;
      }
    }
    return false;
  }
  function scrollBottom() {
    const root = conversationRoot();
    const nodes = new Set([document.scrollingElement, root, ...root.querySelectorAll('[class*="overflow"], [data-mcp-app-scroll-host], [data-scroll-container]')]);
    for (const node of nodes) if (node instanceof HTMLElement && !node.closest('nav, aside, [role="dialog"]') && node.clientHeight > 100 && node.scrollHeight > node.clientHeight + 10) node.scrollTop = node.scrollHeight;
  }
  function capture() {
    const sourceUrl = location.origin + location.pathname;
    const turn = turns('assistant').at(-1);
    if (!turn || !C.conversationId(sourceUrl) || generating()) throw new Error('等待最后一轮回复加载完成');
    const parts = [...turn.querySelectorAll('.markdown, [data-message-content], [data-dil-response], [data-markdown-text-style="assistant-message"]')].filter(node => messageVisible(node));
    const nodes = parts.length ? parts.filter(node => !parts.some(parent => parent !== node && parent.contains(node))) : [turn];
    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-100000px;top:0;pointer-events:none';
    for (const node of nodes) holder.append(node.cloneNode(true));
    holder.querySelectorAll('button,[role="button"],[aria-hidden="true"],.sr-only,[role="alert"],details:not([open])').forEach(n => n.remove());
    if (!parts.length) holder.querySelectorAll('h4').forEach(n => { if (/^(ChatGPT said|ChatGPT says|ChatGPT\s*说)[:：]?$/i.test(n.textContent.trim())) n.remove(); });
    for (const link of holder.querySelectorAll('a[href]')) {
      if (/^https?:/.test(link.href) && !link.textContent.includes(link.href)) link.append(' (' + link.href + ')');
    }
    document.body.append(holder);
    let sourceText;
    try { sourceText = holder.innerText.trim(); } finally { holder.remove(); }
    if (!sourceText) throw new Error('未找到最后一轮回复正文');
    return { sourceText, sourceUrl, captureMethod: 'last-reply', selectedLength: sourceText.length };
  }
  function copyForHandoff(recapture) {
    const sourceUrl = location.origin + location.pathname;
    if (!recapture && job?.role === 'source' && job.phase === 'captured' && job.captureMethod === 'last-reply' && C.conversationId(job.sourceUrl) === C.conversationId(sourceUrl)) return { sourceUrl };
    return capture();
  }
  function writeDraft(node, text) {
    const expected = C.normalizeText(text);
    node.focus({ preventScroll: true });
    if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set;
      setter?.call(node, text);
      node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      return draft(node) === expected;
    }
    const selectAllInNode = () => {
      node.focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      try { document.execCommand('selectAll', false); } catch {}
    };
    const clearStaleRootDraftStorage = () => {
      if (C.isConversationUrl(location.href) || C.isDotUrl(location.href)) return;
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (k && /composer|draft/i.test(k)) {
            const v = localStorage.getItem(k);
            if (v && v.length > 0 && v.length < 50000) localStorage.removeItem(k);
          }
        }
      } catch {}
    };
    clearStaleRootDraftStorage();
    selectAllInNode();
    if (draft(node)) {
      try { document.execCommand('delete', false); } catch {}
    }
    selectAllInNode();
    let inserted = false;
    try {
      inserted = Boolean(document.execCommand(text ? 'insertText' : 'delete', false, text));
    } catch {}
    if (!inserted || draft(node) !== expected) {
      selectAllInNode();
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        node.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      } catch {}
    }
    if (draft(node) !== expected) {
      node.innerHTML = '';
      const p = document.createElement('p');
      p.textContent = text;
      node.appendChild(p);
      try { node.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text })); } catch {}
      node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      try { node.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ' ' })); } catch {}
    }
    return draft(node) === expected;
  }
  function sendButton(node) {
    let root = node.closest('form') || node.parentElement;
    for (let depth = 0; root && depth < 7; depth++, root = root.parentElement) {
      const found = [...root.querySelectorAll('button, [role="button"]')].find(button => usable(button) &&
        (button.getAttribute('data-testid') === 'send-button' || /^(发送|发送消息|Send|Send message|Submit)$/i.test(label(button)) || button.matches('button[type="submit"]')) &&
        !/语音|听写|停止|voice|dictat|stop/i.test(label(button)));
      if (found) return found;
      if (root === document.body) break;
    }
    return null;
  }
  function responseSignature() { const users = turns('user'), assistants = turns('assistant'); return C.hash(currentPath + ':' + (turnIdentity(users.at(-1)) || users.length) + ':' + (turnIdentity(assistants.at(-1)) || assistants.length) + ':' + (C.isDotConversationUrl(location.href) ? turnText(assistants.at(-1)) : assistants.at(-1)?.innerText || '')); }
  function atHandoffLanding() { return job?.role === 'target' && C.isHandoffLanding(location.href, job.targetUrl); }
  function readOwned() {
    try {
      const value = JSON.parse(sessionStorage.getItem(OWN) || 'null');
      if (!value?.jobId) return value?.path === location.pathname ? value : null;
      if (job?.role !== 'target' || value.jobId !== job.id) return null;
      return atHandoffLanding() || (value.path === location.pathname && job.targetConversationId === C.conversationId(location.href)) ? value : null;
    } catch { return null; }
  }
  function turnIdentity(node, allowTestId = true) {
    if (!node) return null;
    if (C.isDotConversationUrl(location.href)) return node.getAttribute('data-message-id') || null;
    for (const attr of ['data-turn-key', 'data-message-id', 'data-chatgpt-search-message-ids', 'data-chatgpt-search-unit-key', 'data-content-search-unit-key', 'data-content-search-turn-key']) {
      const root = node.closest(`[${attr}]`) || node.querySelector(`[${attr}]`);
      const value = root?.getAttribute(attr);
      if (value) return attr + ':' + value;
    }
    return allowTestId ? node.getAttribute('data-testid') || null : null;
  }
  function rememberOwned(payload, signature, actualDraft = null) {
    sessionStorage.setItem(OWN, JSON.stringify({ payload, signature, path: location.pathname, actualDraft,
      baselineUserCount: delivery?.baselineUserCount ?? turns('user').length,
      baselineUserIds: delivery ? delivery.baselineUserIds : turns('user').map(turnIdentity).filter(Boolean),
      clickedAt: delivery?.clickedAt || 0, jobId: atHandoffLanding() ? job.id : null }));
  }
  function matchingSubmission(payload) {
    const expected = C.normalizeText(payload), users = turns('user');
    const handoff = job?.role === 'target' && (job.phase !== 'confirmed' || job.receiptOnly);
    const candidates = handoff ? [...users].reverse() : users.length ? [users.at(-1)] : [];
    return candidates.find(turn => {
      if (C.isDotConversationUrl(location.href) &&
          (turn.classList.contains('pending') || !turn.getAttribute('data-message-id')?.includes('~'))) return false;
      const displayed = turnText(turn);
      if (!displayed.includes(expected)) {
        const snippets = new Set([...turn.querySelectorAll('code')].map(node => C.normalizeText(node.textContent)));
        const rendered = expected.replace(/`([^`]+)`/g, (literal, code) => snippets.has(code) ? code : literal);
        if (!displayed.includes(rendered)) return false;
      }
      if (handoff) return true;
      if (!delivery) {
        try {
          const ack = JSON.parse(sessionStorage.getItem(ACK) || 'null');
          return ack?.path === location.pathname && ack.payloadHash === C.hash(expected) && (!ack.userId || ack.userId === turnIdentity(turn));
        } catch { return false; }
      }
      if (delivery.baselineNodes?.includes(turn)) return false;
      const id = turnIdentity(turn);
      if (id && Array.isArray(delivery.baselineUserIds)) return !delivery.baselineUserIds.includes(id);
      return users.indexOf(turn) >= delivery.baselineUserCount;
    }) || null;
  }

  function submitted(payload) { return Boolean(matchingSubmission(payload)); }
  function completedReply(user) {
    if (!user) return Boolean(completedAssistantWithoutUser());
    if (C.isDotConversationUrl(location.href) && !dotReplyReady()) return false;
    if (generating() || interrupted() || stoppedWithoutReply() || findAction('retry', true) || findAction('carry', true)) return false;
    const assistant = turns('assistant').at(-1);
    if (!assistant || !(user.compareDocumentPosition(assistant) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
    const clone = turnBodyClone(assistant);
    if (!clone) return false;
    return Boolean(C.normalizeText(clone.textContent));
  }
  function completionProof() {
    const user = turns('user').at(-1), assistant = turns('assistant').at(-1);
    if (!C.isHelperConversationUrl(location.href) || !assistant || (!user && !completedAssistantWithoutUser()) || generating() || interrupted() || findAction('retry', true) || findAction('carry', true) || (user && !(user.compareDocumentPosition(assistant) & Node.DOCUMENT_POSITION_FOLLOWING))) return null;
    if (C.isDotConversationUrl(location.href) && !dotReplyReady()) return null;
    const clone = turnBodyClone(assistant);
    if (!clone) return null;
    if ([...clone.querySelectorAll('blockquote, pre, code, q')].some(node => node.textContent.trim())) return null;
    clone.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
    clone.querySelectorAll('p, div, section, article, li, tr, h1, h2, h3, h5, h6').forEach(node => { node.prepend('\n'); node.append('\n'); });
    if ((clone.textContent || '').trim() !== '已完成') return null;
    return { sourceUrl: location.origin + location.pathname, assistantText: '已完成', userId: turnIdentity(user), assistantId: turnIdentity(assistant) };
  }
  async function stopOnCompletion() {
    if (!alive() || !compatible || (!enabled && !completionReceipt)) return false;
    const proof = completionProof();
    if (!proof) { completionReceipt = null; return false; }
    const key = JSON.stringify(proof);
    if (!enabled) {
      if (completionReceipt === key) { status('completed', '已完成，当前窗口已停止'); return true; }
      return false;
    }
    if (completionTask) return completionTask;
    const fromPage = syncPage();
    completionTask = (async () => {
      const result = await send({ type: 'AIH_COMPLETED', ...proof });
      if (fromPage !== syncPage()) return false;
      if (!result?.ok) { if (JSON.stringify(completionProof()) !== key) return false; status('completion-pending', '已收到“已完成”，等待停止当前窗口'); return true; }
      enabled = false;
      haltHeartbeat();
      if (Number.isInteger(result.windowId)) config.windows[result.windowId] = false;
      if (JSON.stringify(completionProof()) === key) { completionReceipt = key; status('completed', '已完成，当前窗口已停止'); }
      return true;
    })();
    try { return await completionTask; }
    finally { completionTask = null; }
  }
  function recordAcknowledgement(user, payload, signature) {
    sessionStorage.setItem(ACK, JSON.stringify({ path: location.pathname, userId: turnIdentity(user), payloadHash: C.hash(C.normalizeText(payload)), signature, at: Date.now() }));
  }
  async function confirm(payload, signature, user = matchingSubmission(payload)) {
    if (!user) return false;
    const fromPage = syncPage();
    const path = location.pathname;
    if (job?.role === 'target' && job.phase !== 'confirmed') {
      if (!C.conversationId(location.href)) return false;
      await phase('confirmed');
      if (fromPage !== syncPage()) return false;
    }
    const old = readOwned();
    if (old && !old.jobId && !Array.isArray(old.baselineUserIds)) sessionStorage.setItem(OLD_OWN, JSON.stringify(old));
    recordAcknowledgement(user, payload, signature);
    sessionStorage.setItem(SENT + path, signature);
    sessionStorage.removeItem(OWN);
    const node = composer();
    if (node && draft(node) === C.normalizeText(payload)) writeDraft(node, '');
    delivery = null;
    if (!enabled) haltHeartbeat();
    lastSubmissionAt = Date.now();
    const received = completedReply(user);
    status(received ? 'reply-received' : 'submitted', received ? (enabled ? '已收到回复，等待下一次检查' : '当前窗口已停止 · 已收到回复') : '完整内容已发送，等待回复');
    return true;
  }
  function restoreDelivery(saved) {
    return { payload: saved.payload, signature: saved.signature, baselineUserCount: saved.baselineUserCount ?? turns('user').length,
      baselineUserIds: saved.baselineUserIds, baselineNodes: [], clickedAt: saved.clickedAt || 0 };
  }
  async function observeReceipt() {
    const fromPage = syncPage();
    if (!alive() || !compatible || jobPage !== fromPage || receiptBusy || job?.role === 'source' || job?.role === 'duplicate') return false;
    receiptBusy = true;
    try {
      const saved = readOwned();
      const checkingHandoff = job?.role === 'target' && (job.phase !== 'confirmed' || job.receiptOnly);
      if (saved || checkingHandoff) {
        const candidates = checkingHandoff ? turns('user') : turns('user').slice(-1);
        for (const turn of candidates) for (const button of turn.querySelectorAll('button')) {
          if (usable(button) && /^(显示更多|Show more)$/i.test(label(button))) button.click();
        }
        await Promise.resolve();
        if (fromPage !== syncPage()) return false;
      }
      const latest = turns('user').at(-1);
      const prompt = C.effectivePrompt(config.prompt);
      if (saved && (!delivery || delivery.payload !== saved.payload)) delivery = restoreDelivery(saved);
      if (saved) {
        let user = matchingSubmission(saved.payload);
        if (!user && saved.clickedAt && !Array.isArray(saved.baselineUserIds) && !draft() && latest && turnText(latest).includes(C.normalizeText(saved.payload)) && completedReply(latest)) user = latest;
        if (user) await confirm(saved.payload, saved.signature, user);
        else if (!saved.jobId && saved.payload !== prompt && !draft() && latest && turnText(latest).includes(C.normalizeText(prompt)) && completedReply(latest)) {
          sessionStorage.setItem(OLD_OWN, JSON.stringify(saved));
          sessionStorage.removeItem(OWN);
          delivery = null;
          recordAcknowledgement(latest, prompt, saved.signature);
          lastSubmissionAt = Date.now();
        }
      }
      if (fromPage !== syncPage()) return false;
      if (job?.role === 'target' && (job.phase !== 'confirmed' || job.receiptOnly) && C.conversationId(location.href)) {
        const payloads = [appendFixedRule(job.payload)];
        if (job.payload.length > 60000) payloads.push(C.effectivePrompt((job.captureMethod === 'last-reply' ? `${job.prompt}\n\n上一轮回复见附件 previous-conversation-${job.id}.txt。` : `${job.prompt}\n\n上一对话完整原文已附在 previous-conversation-${job.id}.txt，请先读取附件并接续原进度。\n来源：${job.sourceUrl}`)));
        for (const payload of payloads) {
          const user = matchingSubmission(payload);
          if (user) {
            if (job.phase === 'confirmed') await phase('confirmed');
            else await confirm(payload, job.id, user);
            break;
          }
        }
      }
      if (fromPage !== syncPage()) return false;
      const targetPending = job?.role === 'target' && job.phase !== 'confirmed';
      if (await stopOnCompletion()) return true;
      if (fromPage !== syncPage()) return false;
      if (!targetPending && !readOwned() && completedReply(latest)) {
        status('reply-received', enabled ? '已收到回复，等待下一次检查' : '当前窗口已停止 · 已收到回复');
        return true;
      }
      return false;
    } catch { return false; }
    finally { receiptBusy = false; }
  }

  async function attachLargeContext(handoff, permitted) {
    if (!permitted()) return null;
    const fileName = `previous-conversation-${handoff.id}.txt`;
    const attached = () => {
      const root = composer()?.closest('form') || document.body;
      const copy = root.cloneNode(true);
      copy.querySelectorAll('[contenteditable], textarea, input').forEach(node => node.remove());
      return (copy.textContent || '').includes(fileName);
    };
    if (attached()) return fileName;
    const input = [...document.querySelectorAll('input[type="file"]')].find(node => !node.disabled && (!node.accept || /(?:^|,)\s*(?:\.txt|text\/plain|text\/\*|\*\/\*)\s*(?:,|$)/i.test(node.accept)));
    if (!input) return null;
    const transfer = new DataTransfer();
    transfer.items.add(new File([handoff.captureMethod === 'last-reply' ? handoff.sourceText : C.compactTranscript(handoff.sourceText)], fileName, { type: 'text/plain' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    for (let i = 0; i < 40 && alive() && permitted(); i++) {
      if (attached()) return fileName;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return null;
  }
  function reasoningControl() {
    const exact = [...document.querySelectorAll('[data-composer-navigation-target="reasoning"], [data-selected-reasoning-effort]')].find(usable);
    if (exact) return exact;
    const editor = composer();
    const root = editor?.closest('form') || editor?.parentElement?.parentElement;
    return [...(root || document).querySelectorAll('button, [role="button"]')].find(node => usable(node) && /选择 ChatGPT 模型|选择模型|思考强度|推理强度|reasoning|thinking effort/i.test([node.getAttribute('aria-label'), node.innerText].join(' '))) || null;
  }
  function extremeSelected() {
    const st = bridgeReasoningState();
    if (st.effort === 'max' || /(?:极高|Extra High|X-?High)/i.test(st.label || '')) return true;
    const control = reasoningControl();
    if (!control) return false;
    const effort = control.getAttribute('data-selected-reasoning-effort');
    return /^(max|xhigh|extra_high)$/i.test(effort || '') || /(?:^|\s)(极高|Extra High|X-?High)(?:$|\s)/i.test(C.normalizeText(control.innerText || control.getAttribute('aria-label')));
  }
  async function ensureExtreme(permitted, intendedPath) {
    const current = () => alive() && permitted() && location.pathname === intendedPath;
    if (!current()) return false;
    if (extremeSelected()) {
      const control = reasoningControl();
      if (control?.getAttribute('aria-expanded') === 'true') control.click();
      return true;
    }
    try {
      const res = await bridgeSetEffort('max');
      if (res?.ok && (res.matched || extremeSelected())) return current();
    } catch {}
    return current() && extremeSelected();
  }
  function appendFixedRule(payload) {
    const text = String(payload || '').trimEnd();
    return text.endsWith(C.FIXED_COMPLETION_RULE) ? text : text + '\n\n' + C.FIXED_COMPLETION_RULE;
  }
  async function storedHandoffDraft(text) {
    if (text.startsWith('【上一轮回复】')) {
      const key = 'ai-helper:v2:reply-digest:' + await C.draftDigest(text);
      return Boolean((await chrome.storage.local.get(key))[key]);
    }
    const match = /^【上一对话完整页面内容】 对话：.+? 来源：(https:\/\/chatgpt\.com\/\S+)/u.exec(text);
    const sourceId = match && C.conversationId(match[1]);
    if (!sourceId) return false;
    const prefix = 'ai-helper:v2:job:';
    const legacyKey = 'ai-helper:v2:legacy-source:' + sourceId;
    const key = prefix + 'conversation-' + sourceId;
    const stored = await chrome.storage.local.get([key, legacyKey]);
    const records = [stored[key]];
    if (stored[legacyKey]) {
      const legacy = prefix + stored[legacyKey];
      records.push((await chrome.storage.local.get(legacy))[legacy]);
    }
    const digest = records.some(record => record?.draftDigests?.length) ? await C.draftDigest(text) : null;
    return records.some(record => record && C.conversationId(record.sourceUrl) === sourceId &&
      (record.draftDigests?.includes(digest) || [record.payload, record.previousPayload].some(value => value && C.normalizeText(value) === text)));
  }
  let editedPage = null;
  function manualBlankPage() {
    return location.pathname === '/' && !location.hash.startsWith('#ai-helper-handoff=');
  }
  function markUserEdit(event) {
    if (event.isTrusted && manualBlankPage() && composer(true)?.contains(event.target)) editedPage = syncPage();
  }
  async function clearRestoredHandoff() {
    const originalPage = syncPage();
    if (editedPage === originalPage) return;
    const node = composer();
    const text = node && draft(node);
    if (!text || !['【上一对话完整页面内容】','【上一轮回复】'].some(prefix => text.startsWith(prefix)) || !(await storedHandoffDraft(text))) return;
    if (alive() && manualBlankPage() && originalPage === syncPage() && editedPage !== originalPage &&
        node === composer() && draft(node) === text) writeDraft(node, '');
  }
  async function deliver(payload, signature, manualEpoch = null) {
    if (manualBlankPage()) return;
    if (!atHandoffLanding()) return deliverInComposer(payload, signature, manualEpoch);
    const landing = location.href;
    return navigator.locks.request('ai-helper-handoff-composer', async () => {
      if (alive() && location.href === landing && atHandoffLanding() && job.id === signature)
        await deliverInComposer(payload, signature, manualEpoch);
    });
  }
  async function deliverInComposer(payload, signature, manualEpoch) {
    const fromPage = syncPage();
    const dotSource = C.isDotConversationUrl(location.href) ? {
      userId: turnIdentity(turns('user').at(-1)), assistantId: turnIdentity(turns('assistant').at(-1)), signature,
    } : null;
    const dotCanSubmit = () => !dotSource || (dotReplyReady() &&
      dotSource.userId === turnIdentity(turns('user').at(-1)) &&
      dotSource.assistantId === turnIdentity(turns('assistant').at(-1)) &&
      dotSource.signature === responseSignature() && !findAction('carry', true));
    const isCarry = job?.role === 'target' && job.phase !== 'confirmed';
    const handoff = isCarry ? job : null;
    if (isCarry && job.sameTab !== true) { status('waiting-source-redirect', '旧接续已保留，等待在原标签页接续'); return; }
    if (isCarry && (!['page-selection','last-reply'].includes(job.captureMethod) || job.reasoningEffort !== 'max')) { status('waiting-capture', '等待来源页重新全选复制，已有原文和草稿均已保留'); return; }
    payload = appendFixedRule(payload);
    const intendedPath = location.pathname;
    const destinationUnchanged = () => fromPage === syncPage() && (!isCarry || (atHandoffLanding() && job.targetUrl === handoff.targetUrl && job.phase !== 'confirmed'));
    const permitted = () => (!isCarry || enabled || targetManualEpoch() !== null) && executionAllowed(manualEpoch) && (enabled || manualEpoch !== null) && (isCarry ? config.features.carry : manualEpoch !== null || config.features.continue) && destinationUnchanged() && !findAction('carry', true);
    if (!alive() || !permitted()) return;
    if (isCarry && !(await ensureExtreme(permitted, intendedPath))) { status('waiting-reasoning', '等待新聊天选择极高，完整原文已保留', fromPage); return; }
    let fileName = null;
    if (isCarry && payload.length > 60000) {
      fileName = await attachLargeContext(handoff, permitted);
      if (!fileName) { status('waiting-attachment', '等待附加完整原文，原窗口与备份均已保留', fromPage); return; }
      payload = C.effectivePrompt((handoff.captureMethod === 'last-reply' ? `${handoff.prompt}\n\n上一轮回复见附件 ${fileName}。` : `${handoff.prompt}\n\n上一对话完整原文已附在 ${fileName}，请先读取附件并接续原进度。\n来源：${handoff.sourceUrl}`));
    }
    if (!alive() || !permitted()) return;
    const saved = readOwned();
    if (!delivery || delivery.payload !== payload || delivery.signature !== signature) delivery = saved?.payload === payload ? restoreDelivery(saved) : { payload, signature, baselineUserCount: turns('user').length, baselineUserIds: turns('user').map(turnIdentity).filter(Boolean), baselineNodes: turns('user'), clickedAt: 0 };
    if (submitted(payload)) { await confirm(payload, signature); return; }
    let node = composer();
    if (!node) { status('waiting-composer', '等待新聊天输入框'); return; }
    const owned = readOwned();
    const expected = C.normalizeText(payload);
    const text = draft(node);
    const known = [config.prompt, C.effectivePrompt(config.prompt), job?.prompt, job?.previousPayload, owned?.payload, owned?.actualDraft].filter(Boolean).map(C.normalizeText);
    const staleRootDraft = isCarry && job?.role === 'target' && job.phase !== 'inserted' && job.phase !== 'confirmed' && !C.isConversationUrl(location.href);
    if (text && text !== expected && !known.includes(text) && !staleRootDraft && !(isCarry && await storedHandoffDraft(text))) { status('user-draft', '保留手动草稿，完整接续内容仍已保存'); return; }
    if (!permitted() || node !== composer() || draft(node) !== text) return;
    if (delivery?.clickedAt && !submitted(payload)) { status('waiting-confirmation', '已点击发送，等待页面确认'); return; }
    if (!dotCanSubmit()) { status('waiting-response', '等待当前 Dot 回复完成'); return; }
    if (text !== expected) {
      rememberOwned(payload, signature);
      if (!writeDraft(node, payload)) { rememberOwned(payload, signature, draft(node)); status('insert-incomplete', '原文填入未完整，保留备份并等待重试'); return; }
      if (job?.role === 'target' && job.phase !== 'confirmed') await phase('inserted');
    } else rememberOwned(payload, signature);
    delivery = { ...delivery, payload, signature, clickedAt: delivery?.clickedAt || 0 };
    let button = null;
    for (let i = 0; i < 60 && alive() && permitted(); i++) {
      if (!destinationUnchanged()) { status('destination-changed', '窗口已切换对话，原文仍已保存'); return; }
      if (submitted(payload)) { await confirm(payload, signature); return; }
      node = composer();
      if (!node) { await new Promise(resolve => setTimeout(resolve, 150)); continue; }
      if (!draft(node)) {
        if (generating() || delivery.clickedAt) { status('waiting-confirmation', '等待发送确认'); return; }
        if (!dotCanSubmit()) { status('waiting-response', '等待当前 Dot 回复完成'); return; }
        if (!writeDraft(node, payload)) continue;
      }
      if (draft(node) !== expected) { status('user-draft', '草稿已变化，完整接续内容仍已保存'); return; }
      button = sendButton(node);
      if (button) break;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    if (!permitted()) return;
    if (!button || !alive() || !destinationUnchanged()) { status('waiting-send', '等待发送按钮，完整内容已保留并继续重试'); return; }
    if (draft(node) !== expected) return;
    if (isCarry && !extremeSelected() && !(await ensureExtreme(permitted, intendedPath))) { status('waiting-reasoning', '极高尚未确认，完整原文已保留', fromPage); return; }
    if (job?.role === 'target' && job.phase !== 'confirmed') await phase('sending');
    if (!alive() || !permitted() || !destinationUnchanged() || draft(node) !== expected || (isCarry && !extremeSelected())) return;
    node = composer();
    button = node && sendButton(node);
    if (!button || draft(node) !== expected) return;
    if (!dotCanSubmit()) {
      status('waiting-response', 'Dot 状态已变化，等待当前回复'); return;
    }
    delivery.clickedAt = Date.now();
    rememberOwned(payload, signature);
    button.click();
    for (let i = 0; i < 60 && alive() && permitted(); i++) {
      if (submitted(payload)) { await confirm(payload, signature); return; }
      const latest = turns('user').at(-1);
      if (latest) for (const more of latest.querySelectorAll('button')) if (/^(显示更多|Show more)$/i.test(label(more)) && usable(more)) more.click();
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    if (fromPage === syncPage() && submitted(payload)) { await confirm(payload, signature); return; }
    if (!permitted()) return;
    status('waiting-confirmation', '发送尚未确认，保留完整内容继续处理');
  }
  async function refresh() {
    const fromPage = syncPage();
    const state = await send({ type: 'AIH_STATE' });
    if (!state?.ok) throw new Error(state?.error || '无法读取开关');
    if (fromPage !== syncPage() || (state.version === C.VERSION && state.pageKey !== fromPage.key)) throw new Error('对话已切换，等待重新检查');
    compatible = state.version === C.VERSION;
    config = C.normalizeSettings(state.settings);
    if (config.executionEpoch >= executionEpoch) { executionEpoch = config.executionEpoch; executionHold = config.executionPaused; }
    activeWindowId = state.windowId;
    enabled = state.enabled === true;
    job = state.job;
    jobPage = fromPage;
    return state;
  }
  async function check(force = false, manual = false) {
    if (!alive()) return;
    if (resuming) return;
    if (busy) { if (force) { forceQueued = true; manualQueued = manualQueued || manual; status("queued", "正在处理，完成后立即再检查"); } return; }
    const fromPage = syncPage();
    const now = Date.now();
    const submissionBeforeCheck = lastSubmissionAt;
    if (!force && config.heartbeatSeconds > 0 && now - lastCheck < config.heartbeatSeconds * 1000) return;
    busy = true;
    try {
      await refresh();
      if (fromPage !== syncPage()) return;
      currentPath = location.pathname;
      if (manualBlankPage()) {
        lastCheck = now;
        if (compatible) await clearRestoredHandoff();
        return;
      }
      if (!compatible) { status('reload-required', '页面脚本已更新，等待重新加载 AI 辅助插件'); return; }
      if (conversationLoadFailed()) {
        lastCheck = now;
        status(LOAD_ERROR.code, LOAD_ERROR.message);
        if (executionAllowed() && enabled && config.features.retry && !draft() && findAction('retry')) retryConversationLoad();
        return;
      }
      const replyReceived = await observeReceipt();
      if (fromPage !== syncPage()) return;
      if (await stopOnCompletion()) return;
      if (fromPage !== syncPage()) return;
      if (!executionAllowed()) { status('execution-paused', '对话已暂停，等待一键继续'); return; }
      if (tryAutoAllow()) return;
      if (!enabled && targetManualEpoch() === null) { status('stopped', replyReceived ? '当前窗口已停止 · 已收到回复' : '当前窗口已停止'); return; }
      if (lastSubmissionAt > submissionBeforeCheck || (!manual && lastSubmissionAt && Date.now() - lastSubmissionAt < Math.max(config.heartbeatSeconds * 1000, 1000))) return;
      if (!force && config.heartbeatSeconds > 0 && now - lastCheck < config.heartbeatSeconds * 1000) return;
      lastCheck = now;
      if (job?.role === 'duplicate') { status('duplicate-target', '该对话已有接续记录'); return; }
      const recapture = job?.role === 'source' && job.targetTabId && !['confirmed', 'sending'].includes(job.phase) && (!['page-selection','last-reply'].includes(job.captureMethod) || job.sameTab !== true) && findAction('carry', true);
      if (job?.role === 'source' && job.targetTabId && !recapture) { status('source-history', '当前是原对话，接续记录已保留'); return; }
      const targetJob = job?.role === 'target' && job.phase !== 'confirmed';
      if (!C.isHelperConversationUrl(location.href) && !targetJob) { status('empty', '空对话等待初始化'); return; }
      if (permissionBlocked()) { status('manual-permission', 'Chrome 访问授权等待手动确认'); return; }
      if (clickLogin()) return;
      if (tryAutoAllow()) return;
      if (findAction('carry', true)) {
        if (C.isDotConversationUrl(location.href)) { status('dot-length-limit', 'Dot 已到长度上限，原线程已保留'); return; }
        if (!config.features.carry) { status('length-limit', '对话超长，接续功能已关闭'); return; }
        const copy = await copyForHandoff(recapture);
        if (fromPage !== syncPage()) return;
        const result = await send({ type: 'AIH_HANDOFF', ...copy, recapture: Boolean(recapture) });
        if (fromPage !== syncPage()) return;
        if (!result?.ok) throw new Error(result?.error || '新聊天接续失败');
        if (result.skipped) { status('duplicate-target', '该对话已有接续记录'); return; }
        status('forwarded', '完整原文已保存并转入新聊天');
        return;
      }
      const rl = detectRateLimitNotice();
      if (rl.rateLimited) {
        status('rate-limit-cooldown', rl.resetTime ? `限流冷却至 ${rl.resetTime}` : '限流冷却中，暂停自动重试与发送');
        return;
      }
      if (config.features.retry) {
        const button = findAction('retry');
        if (button) {
          const reload = /无法加载此 ChatGPT 对话/.test(document.body.innerText) && !draft();
          if (reload) { status(LOAD_ERROR.code, LOAD_ERROR.message); retryConversationLoad(); }
          else if (Date.now() - (retryTimes.get(button) || 0) >= Math.max(config.heartbeatSeconds * 1000, 5000)) {
            retryTimes.set(button, Date.now());
            button.click(); status('retry', '已点击' + label(button));
          }
          return;
        }
      }
      if (config.features.scroll && C.isHelperConversationUrl(location.href)) scrollBottom();
      if (generating()) { status('generating', '正在回复，等待结束'); return; }
      if (interrupted()) { status('interrupted', '连接中断，等待完整答复'); return; }
      if (targetJob) {
        if (!config.features.carry) { status('carry-paused', '接续已暂停，完整原文仍已保存'); return; }
        if (!atHandoffLanding()) { status('destination-changed', '等待原目标对话确认，完整原文仍已保存'); return; }
        await deliver(job.payload, job.id, targetManualEpoch()); return;
      }
      if (!config.features.continue) { status('idle', '空闲继续已关闭'); return; }
      if (!config.prompt.trim()) { status('prompt-empty', '请填写全局继续提示词'); return; }
      const notice = roundEndNotice();
      const stopped = notice || stoppedWithoutReply();
      if ((!notice && !turns('user').length && !completedAssistantWithoutUser()) || (!turns('assistant').length && !stopped && !manual)) { status('waiting-conversation', '等待完整对话内容加载'); return; }
      const latestUser = turns('user').at(-1), latestAssistant = turns('assistant').at(-1);
      if (!stopped && !manual && latestUser && latestAssistant && (latestAssistant.compareDocumentPosition(latestUser) & Node.DOCUMENT_POSITION_FOLLOWING)) { status('waiting-response', '消息已提交，等待新回复'); return; }
      const signature = responseSignature() + (notice ? '/round-end' : '');
      const owned = readOwned();
      if (!manual && sessionStorage.getItem(SENT + currentPath) === signature && !owned) { status(replyReceived ? 'reply-received' : 'waiting-response', replyReceived ? '已收到回复，本轮已处理' : '已处理当前状态'); return; }
      const prompt = C.effectivePrompt(config.prompt);
      if (draft() && ![config.prompt, prompt, owned?.payload].filter(Boolean).map(C.normalizeText).includes(draft())) { status('user-draft', '输入框有手动草稿'); return; }
      if (!notice && !conversationIdleReady() && !owned && ![config.prompt, prompt].map(C.normalizeText).includes(draft())) { status('waiting-idle', '等待对话空闲'); return; }
      if (manual) {
        const key = 'ai-helper:v2:manual-at:' + currentPath;
        if (Date.now() - Number(sessionStorage.getItem(key) || 0) < 3000) { status('manual-cooldown', '已执行本次手动检查，请等待发送结果'); return; }
        sessionStorage.setItem(key, String(Date.now()));
      }
      await deliver(C.effectivePrompt(config.prompt), signature);
    } catch (error) { status('pending', error.message || '保留内容，等待重试', fromPage); }
    finally { busy = false; if (forceQueued) { const queuedManual = manualQueued; forceQueued = false; manualQueued = false; if (lastSubmissionAt < now) void check(true, queuedManual); } }
  }
  function retryConversationLoad() {
    const key = 'ai-helper:v2:retry-at:' + location.pathname;
    const now = Date.now();
    if (now - Number(sessionStorage.getItem(key) || 0) < Math.max(config.heartbeatSeconds * 1000, 5000)) return;
    sessionStorage.setItem(key, String(now));
    location.reload();
  }
  function haltHeartbeat() {
    clearInterval(timer); timer = null;
    clearTimeout(pendingTimer); pendingTimer = null;
    forceQueued = false; manualQueued = false;
  }
  function schedule() {
    clearInterval(timer);
    timer = null;
    clearInterval(allowPollTimer);
    allowPollTimer = null;
    if (config.features.allow && executionAllowed()) {
      allowPollTimer = setInterval(() => { tryAutoAllow(); tryAutoReviewRun(); tryAutoDotOption(); }, 1500);
    }
    if (!enabled && targetManualEpoch() === null) return;
    timer = setInterval(() => { void check(); }, config.heartbeatSeconds === 0 ? 1000 : Math.max(250, Math.min(config.heartbeatSeconds * 1000, 1000)));
  }
  async function pauseExecution(epoch) {
    await refresh();
    if (epoch !== config.executionEpoch || epoch !== executionEpoch) return { ok: true, changed: false, reason: 'superseded' };
    if (!C.isHelperConversationUrl(location.href) && !(job?.role === 'target' && job.phase !== 'confirmed')) return { ok: true, changed: false, reason: 'empty' };
    const button = stopButton();
    if (button) button.click();
    if (!button && C.isDotConversationUrl(location.href) && dotActivity() !== false) {
      status('execution-paused', '自动辅助已暂停，当前回复未确认停止');
      return { ok: true, changed: false, reason: 'helper-paused', generationStopped: false };
    }
    status('execution-paused', '对话已暂停，等待一键继续');
    return { ok: true, changed: Boolean(button), reason: button ? 'paused' : 'idle' };
  }
  async function resumeExecution(epoch) {
    let ownsBusy = false;
    const fromPage = syncPage();
    const current = () => alive() && executionAllowed(epoch) && fromPage === syncPage();
    try {
      await refresh();
      if (!current()) return { ok: true, changed: false, reason: 'superseded' };
      if (generating() && !findAction('carry', true)) return { ok: true, changed: false, reason: 'running' };
      for (let i = 0; busy && i < 30 && current(); i++) await new Promise(resolve => setTimeout(resolve, 50));
      if (busy || !current()) return { ok: true, changed: false, reason: 'busy' };
      busy = true; ownsBusy = true;
      currentPath = location.pathname;
      if (conversationLoadFailed()) { status(LOAD_ERROR.code, LOAD_ERROR.message); return { ok: true, changed: false, reason: 'load-error' }; }
      await observeReceipt();
      if (!current()) return { ok: true, changed: false, reason: 'superseded' };
      if (completionProof()) { await stopOnCompletion(); return { ok: true, changed: false, reason: 'completed' }; }
      if (!current() || (generating() && !findAction('carry', true))) return { ok: true, changed: false, reason: 'running' };
      const recapture = job?.role === 'source' && job.targetTabId && !['confirmed', 'sending'].includes(job.phase) && (!['page-selection','last-reply'].includes(job.captureMethod) || job.sameTab !== true) && findAction('carry', true);
      if ((job?.role === 'source' && job.targetTabId && !recapture) || job?.role === 'duplicate') return { ok: true, changed: false, reason: 'forwarded' };
      const targetJob = job?.role === 'target' && job.phase !== 'confirmed';
      if (!C.isHelperConversationUrl(location.href) && !targetJob) return { ok: true, changed: false, reason: 'empty' };
      if (interrupted() || permissionBlocked() || findAction('retry')) return { ok: true, changed: false, reason: 'blocked' };
      const owned = readOwned();
      const carry = findAction('carry', true);
      if (carry) {
        if (C.isDotConversationUrl(location.href)) { status('dot-length-limit', 'Dot 已到长度上限，原线程已保留'); return { ok: true, changed: false, reason: 'dot-length-limit' }; }
        if (!config.features.carry) return { ok: true, changed: false, reason: 'carry-disabled' };
        const text = draft();
        if (text && ![config.prompt, C.effectivePrompt(config.prompt), job?.prompt, job?.previousPayload, owned?.payload, owned?.actualDraft].filter(Boolean).map(C.normalizeText).includes(text)) return { ok: true, changed: false, reason: 'user-draft' };
        const copy = await copyForHandoff(recapture);
        if (!current()) return { ok: true, changed: false, reason: 'superseded' };
        const result = await send({ type: 'AIH_HANDOFF', ...copy, executionEpoch: epoch, recapture: Boolean(recapture) });
        if (!result?.ok) throw new Error(result?.error || '新聊天接续失败');
        if (result.skipped) return { ok: true, changed: false, reason: 'forwarded' };
        status('forwarded', '完整原文已保存并转入新聊天', fromPage);
        return { ok: true, changed: true, reason: 'forwarded' };
      }
      if (targetJob && !atHandoffLanding()) return { ok: true, changed: false, reason: 'waiting-confirmation' };
      const notice = !targetJob && roundEndNotice();
      if (!targetJob && !notice && ((!turns('user').length && !completedAssistantWithoutUser()) || (!conversationIdleReady() && !stoppedWithoutReply() && !owned))) return { ok: true, changed: false, reason: 'not-idle' };
      const payload = targetJob ? job.payload : C.effectivePrompt(config.prompt);
      if (!payload?.trim()) return { ok: true, changed: false, reason: 'prompt-empty' };
      const text = draft();
      if (!targetJob && text && ![payload, config.prompt, C.effectivePrompt(config.prompt), job?.prompt, job?.previousPayload, owned?.payload, owned?.actualDraft].filter(Boolean).map(C.normalizeText).includes(text)) return { ok: true, changed: false, reason: 'user-draft' };
      if (owned?.clickedAt && !text) return { ok: true, changed: false, reason: 'waiting-confirmation' };
      const key = 'ai-helper:v2:manual-at:' + currentPath;
      if (Date.now() - Number(sessionStorage.getItem(key) || 0) < 3000 || (lastSubmissionAt && Date.now() - lastSubmissionAt < 3000)) return { ok: true, changed: false, reason: 'recent' };
      sessionStorage.setItem(key, String(Date.now()));
      const before = lastSubmissionAt, beforeClick = owned?.clickedAt || 0;
      await deliver(payload, targetJob ? job.id : responseSignature() + (notice ? '/round-end' : ''), epoch);
      const changed = lastSubmissionAt > before || (readOwned()?.clickedAt || 0) > beforeClick;
      return { ok: true, changed, reason: changed ? 'resumed' : 'pending' };
    } finally {
      if (ownsBusy) busy = false;
      forceQueued = false; manualQueued = false;
    }
  }
  // ---- Local Orchestration Bridge DOM Controls (strictly explicit commands) ----
  function bridgeSleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
  function bridgeCommandGuard(params = {}) {
    const commandEpoch = bridgeCommandEpoch;
    if (params.deadline != null && (!Number.isFinite(params.deadline) || params.deadline <= 0)) {
      throw Object.assign(new Error('Invalid command deadline'), { code: 'INVALID_DEADLINE' });
    }
    const deadline = Math.min(params.deadline ?? Infinity, Date.now() + 45_000);
    const assertActive = () => {
      if (!alive()) throw Object.assign(new Error('Extension was updated'), { code: 'EXTENSION_UPDATED' });
      if (commandEpoch !== bridgeCommandEpoch) throw Object.assign(new Error('Browser command was cancelled by stop'), { code: 'COMMAND_CANCELLED' });
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('Browser command deadline expired'), { code: 'COMMAND_DEADLINE_EXCEEDED' });
      }
    };
    assertActive.deadline = deadline;
    return assertActive;
  }
  function bridgeExtractTurnText(turn) {
    if (!turn) return '';
    const parts = [...turn.querySelectorAll('.markdown, [data-message-content]')].filter(node => messageVisible(node));
    const nodes = parts.length ? parts.filter(node => !parts.some(parent => parent !== node && parent.contains(node))) : [turn];
    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-100000px;top:0;pointer-events:none';
    for (const node of nodes) holder.append(node.cloneNode(true));
    holder.querySelectorAll('button,[role="button"],[aria-hidden="true"],.sr-only,[role="alert"],details:not([open])').forEach(n => n.remove());
    if (!parts.length) holder.querySelectorAll('h4').forEach(n => {
      if (/^(ChatGPT said|ChatGPT says|ChatGPT\s*说|You said|你说|您说)[:：]?$/i.test(n.textContent.trim())) n.remove();
    });
    for (const link of holder.querySelectorAll('a[href]')) {
      if (/^https?:/.test(link.href) && !link.textContent.includes(link.href)) link.append(' (' + link.href + ')');
    }
    document.body.append(holder);
    try { return holder.innerText.trim(); } finally { holder.remove(); }
  }
  function bridgeModelButton() {
    const nodes = [...document.querySelectorAll('button, [role="button"], [aria-haspopup], [data-testid*="model"]')].filter(usable);
    const exact = nodes.find(node =>
      node.matches('[data-testid="model-switcher-dropdown-button"], [data-testid*="model-switcher"], [aria-label*="模型选择器"], [aria-label*="Model selector" i], [aria-label*="选择模型"], [aria-label*="Switch model" i], [aria-label*="model picker" i]')
    );
    if (exact) return exact;

    // Current ChatGPT places the active model control beside/inside the composer
    // (e.g. Instant / Thinking) rather than exposing the old header switcher.
    const editor = composer(true);
    const composerRoots = new Set();
    for (let root = editor, depth = 0; root && depth < 9; root = root.parentElement, depth++) composerRoots.add(root);
    const composerCandidates = nodes.filter(node => [...composerRoots].some(root => root.contains(node)));
    const modelLabel = /^(?:instant|thinking|auto|pro|gpt(?:[- ]?\d+(?:\.\d+)?)?|o[134](?:[- ]?(?:mini|pro))?)(?:\s|$)/i;
    const composerModel = composerCandidates.find(node => {
      const text = label(node);
      return modelLabel.test(text) && !/(send|voice|microphone|upload|attach|停止|发送|语音|上传|附件)/i.test(text);
    });
    if (composerModel) return composerModel;

    const candidates = nodes.filter(node => !node.closest('[data-message-author-role], nav, aside'));
    const byAttr = candidates.find(node => {
      const text = label(node);
      const testId = node.getAttribute('data-testid') || '';
      const hasMenu = Boolean(node.getAttribute('aria-haspopup') || node.hasAttribute('aria-expanded') || /model|switcher/i.test(testId));
      return hasMenu && /(ChatGPT|GPT|模型|model|选择|thinking|reasoning|5\.\d|o1|o3|o4|Pro|Instant|Auto)/i.test(text);
    });
    if (byAttr) return byAttr;
    return candidates.find(node => /^(ChatGPT|GPT|5\.\d|o[134]|Instant|Thinking|Auto)/i.test(label(node))) || null;
  }

  function bridgeAuthAndChallenge() {
    const bodyText = C.normalizeText((document.body?.innerText || '').slice(0, 2000));
    const challengeDetected = Boolean(
      document.querySelector('iframe[src*="challenges.cloudflare.com"], #challenge-running, #cf-challenge-running') ||
      /verify you are human|checking your browser|确认您是真人|正在验证您是否是真人/i.test(bodyText)
    );
    const hasLoginBtn = [...document.querySelectorAll('button, a')].some(node =>
      usable(node) && !node.closest('[data-message-author-role]') && /^(登录|登入|Log in|Sign in)$/i.test(label(node))
    );
    const hasModelOrProfile = Boolean(bridgeModelButton() || document.querySelector('[data-testid="profile-button"], img[alt*="User" i]'));
    const authRequired = hasLoginBtn && !hasModelOrProfile;
    return { authRequired, challengeDetected };
  }
  function isProEffortText(text) {
    return /(?:^|[\s·(（\d])Pro(?:$|[\s·)）])/i.test(C.normalizeText(text || ''));
  }
  function isTransparentBg(bg) {
    if (!bg) return true;
    const v = String(bg).replace(/\s+/g, '').toLowerCase();
    return v === 'transparent' || v === 'rgba(0,0,0,0)' || v === 'rgba(0,0,0,0.0)';
  }
  function findModeButtons() {
    const nodes = [...document.querySelectorAll('button, a, [role="tab"], [role="button"], [role="radio"]')]
      .filter(n => usable(n) && !n.closest('[data-message-author-role], form, nav, aside, [role="menu"], [role="listbox"], [role="dialog"]'));
    const pick = re => {
      const hits = nodes.filter(n => {
        const t = C.normalizeText(n.innerText || n.getAttribute('aria-label') || '');
        if (!re.test(t)) return false;
        const r = n.getBoundingClientRect();
        return r.top >= 0 && r.top <= 140 && r.width > 0 && r.height > 0;
      });
      if (!hits.length) return null;
      hits.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      return hits[0];
    };
    const chatBtn = pick(/^(聊天|Chat)$/i);
    const workBtn = pick(/^(工作|Work)$/i);
    return { chatBtn, workBtn };
  }
  function modeBtnSnapshot(btn) {
    if (!btn) return null;
    const cs = getComputedStyle(btn);
    const r = btn.getBoundingClientRect();
    return {
      tag: btn.tagName,
      role: btn.getAttribute('role'),
      text: C.normalizeText(btn.innerText || btn.getAttribute('aria-label') || ''),
      ariaSelected: btn.getAttribute('aria-selected'),
      ariaPressed: btn.getAttribute('aria-pressed'),
      ariaCurrent: btn.getAttribute('aria-current'),
      dataState: btn.getAttribute('data-state'),
      dataActive: btn.getAttribute('data-active'),
      href: btn.getAttribute('href'),
      bg: cs.backgroundColor,
      color: cs.color,
      fontWeight: cs.fontWeight,
      className: String(btn.className || '').slice(0, 140),
      rect: `${Math.round(r.left)},${Math.round(r.top)}`,
    };
  }
  function isModeBtnActive(btn) {
    if (!btn) return null;
    const ariaSel = btn.getAttribute('aria-selected');
    const ariaPrs = btn.getAttribute('aria-pressed');
    const ariaCur = btn.getAttribute('aria-current');
    const dataSt = (btn.getAttribute('data-state') || '').toLowerCase();
    const dataAct = (btn.getAttribute('data-active') || '').toLowerCase();
    if (ariaSel === 'true' || ariaPrs === 'true' || ariaCur === 'page' || ariaCur === 'true' || ['active', 'on', 'checked', 'selected'].includes(dataSt) || dataAct === 'true') return true;
    if (ariaSel === 'false' || ariaPrs === 'false' || ['inactive', 'off', 'unchecked'].includes(dataSt) || dataAct === 'false') return false;
    return null;
  }
  function bridgePageModeState() {
    const pathname = location.pathname || '/';
    const { chatBtn, workBtn } = findModeButtons();
    const chatSnap = modeBtnSnapshot(chatBtn);
    const workSnap = modeBtnSnapshot(workBtn);
    const hasModeToggle = Boolean(chatBtn && workBtn);
    if (C.isDotUrl(location.href)) {
      return { mode: 'dot', reason: 'dot_url', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
    }
    if (C.isConversationUrl(location.href)) {
      return { mode: 'chat', reason: 'conversation_url', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
    }
    if (/^\/(?:work|codex|tasks|workspace)(?:\/|$)/i.test(pathname)) {
      return { mode: 'work', reason: 'work_url', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
    }
    const chatActive = isModeBtnActive(chatBtn);
    const workActive = isModeBtnActive(workBtn);
    if (workActive === true && chatActive !== true) {
      return { mode: 'work', reason: 'aria_or_data_active', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
    }
    if (chatActive === true && workActive !== true) {
      return { mode: 'chat', reason: 'aria_or_data_active', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
    }
    if (chatSnap && workSnap) {
      const chatHasBg = !isTransparentBg(chatSnap.bg);
      const workHasBg = !isTransparentBg(workSnap.bg);
      if (workHasBg && !chatHasBg) {
        return { mode: 'work', reason: 'bg_highlight', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
      }
      if (chatHasBg && !workHasBg) {
        return { mode: 'chat', reason: 'bg_highlight', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
      }
      if (workSnap.href && pathname.startsWith(workSnap.href) && workSnap.href !== '/') {
        return { mode: 'work', reason: 'link_href_match', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
      }
    }
    const hasTempChatBtn = [...document.querySelectorAll('button, a, [role="button"]')].some(n =>
      usable(n) && !n.closest('[data-message-author-role], form') && /^(临时聊天|Temporary chat)$/i.test(label(n))
    );
    if (hasTempChatBtn) {
      return { mode: 'chat', reason: 'temporary_chat_btn', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
    }
    if (hasModeToggle && !hasTempChatBtn) {
      return { mode: 'work', reason: 'no_temp_chat_with_toggle', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
    }
    if (pathname === '/' && composer()) {
      return { mode: 'chat', reason: 'root_composer_fallback', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
    }
    return { mode: 'unknown', reason: 'indeterminate', hasModeToggle, urlPath: pathname, chatBtn: chatSnap, workBtn: workSnap };
  }
  async function bridgeEnsureChatMode(params = {}, assertActive = bridgeCommandGuard(params)) {
    assertActive();
    const beforeUrl = location.href;
    const before = bridgePageModeState();
    const wasDotPage = C.isDotUrl(beforeUrl);
    if (wasDotPage && params.recoverDot !== true) {
      return { ok: false, code: 'CROSS_TALK_DOT_URL', switched: false, url: beforeUrl, error: 'Normal ChatGPT session landed on a Dot URL' };
    }
    if (wasDotPage) {
      const isNewChatControl = node => {
        const text = C.normalizeText(node.getAttribute('aria-label') || node.getAttribute('title') || label(node));
        return node.matches('[data-testid="create-new-chat-button"], [data-initial-home-action="new-chat"]') ||
          /^(new chat|new conversation|start a new chat|新聊天|新对话|新對話)$/i.test(text);
      };
      const deadline = Math.min(assertActive.deadline, Date.now() + Math.min(15000, Math.max(1, Number(params.timeoutMs) || 15000)));
      let clickedNewChat = false;
      while (Date.now() < deadline) {
        assertActive();
        const after = bridgePageModeState();
        if (!C.isDotUrl(location.href) && after.mode === 'chat' && composer()) {
          return { ok: true, switched: true, changed: true, recoveredFromDot: true, beforeUrl, url: location.href, beforeMode: before.mode, ...after };
        }
        // The sidebar is already visible on /dots/home while the selected
        // Dot is still being restored. Clicking then can be overwritten by that restore.
        const dotReady = document.readyState === 'complete' &&
          C.isDotUrl(location.href) && C.dotIds(location.href)?.dotId !== 'home' && Boolean(composer());
        if (!clickedNewChat && dotReady) {
          const controls = Array.from(document.querySelectorAll('button, a, [role="button"]')).filter(usable);
          const newChat = controls.find(node => node.matches('[data-initial-home-action="new-chat"], [data-testid="create-new-chat-button"]')) ||
            controls.find(isNewChatControl);
          if (newChat) {
            assertActive();
            newChat.click();
            clickedNewChat = true;
          }
        }
        await bridgeSleep(Math.min(250, Math.max(0, deadline - Date.now())));
        assertActive();
      }
      const after = bridgePageModeState();
      return {
        ok: false,
        code: clickedNewChat ? 'DOT_RECOVERY_NOT_READY' : 'DOT_RECOVERY_CONTROL_UNAVAILABLE',
        switched: clickedNewChat,
        changed: clickedNewChat,
        recoveredFromDot: false,
        beforeUrl,
        url: location.href,
        beforeMode: before.mode,
        ...after,
        error: clickedNewChat ? 'New chat did not become ready after leaving the Dot page' : 'New chat control did not become available on a ready Dot page',
      };
    }
    if (before.mode === 'chat') {
      return { ok: true, switched: false, ...before };
    }
    const { chatBtn } = findModeButtons();
    if (chatBtn) {
      assertActive();
      chatBtn.click();
      for (let i = 0; i < 30; i++) {
        await bridgeSleep(250);
        assertActive();
        const cur = bridgePageModeState();
        if (cur.mode === 'chat' && (composer() || C.isConversationUrl(location.href))) {
          return { ok: true, switched: true, beforeMode: before.mode, ...cur };
        }
      }
    }
    const after = bridgePageModeState();
    if (after.mode === 'chat') {
      return { ok: true, switched: before.mode !== 'chat', beforeMode: before.mode, ...after };
    }
    return {
      ok: false,
      code: 'WORK_MODE_ACTIVE',
      switched: false,
      beforeMode: before.mode,
      ...after,
      error: `Failed to switch page from ${before.mode} mode to chat mode (current=${after.mode}, reason=${after.reason})`,
    };
  }
  async function bridgeEnsureWorkMode(assertActive = bridgeCommandGuard()) {
    assertActive();
    const before = bridgePageModeState();
    if (before.mode === 'work') {
      return { ok: true, switched: false, ...before };
    }
    const { workBtn } = findModeButtons();
    if (workBtn) {
      assertActive();
      workBtn.click();
      for (let i = 0; i < 30; i++) {
        await bridgeSleep(250);
        assertActive();
        const cur = bridgePageModeState();
        if (cur.mode === 'work' && composer()) {
          return { ok: true, switched: true, beforeMode: before.mode, ...cur };
        }
      }
    }
    const after = bridgePageModeState();
    if (after.mode === 'work') {
      return { ok: true, switched: before.mode !== 'work', beforeMode: before.mode, ...after };
    }
    return {
      ok: false,
      code: 'WORK_MODE_SWITCH_FAILED',
      switched: false,
      beforeMode: before.mode,
      ...after,
      error: `Failed to switch page from ${before.mode} mode to work mode (current=${after.mode}, reason=${after.reason})`,
    };
  }
  function bridgeReasoningState() {
    const control = reasoningControl();
    if (!control) return { available: false, effort: null, label: null };
    return {
      available: true,
      effort: control.getAttribute('data-selected-reasoning-effort') || null,
      label: label(control) || null,
      expanded: control.getAttribute('aria-expanded') === 'true',
    };
  }
  const RATE_LIMIT_RE = /我们正在快速检查|请稍后再试.{0,24}\d{1,2}[:：]\d{2}|(?:在|于)?\s*\d{1,2}[:：]\d{2}\s*(?:后|之后)重试|已达到.{0,20}(?:使用)?限额|usage limit|limit reached|too many requests|rate limit|we(?:'|’)re doing a quick check|try again after|resets? at|暂时无法加载|受到临时限制|unusual activity|please try again later/i;
  function formatLocalIso(d) {
    const pad = n => String(n).padStart(2, '0');
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const abs = Math.abs(off);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  }
  function parseRateLimitTime(text) {
    if (!text) return { resetTime: null, resetAt: null, cooldownUntil: null };
    const nowDate = new Date();
    const rel = text.match(/(?:in\s+(\d{1,3})\s*min(?:ute)?s?|(\d{1,3})\s*分钟后)/i);
    if (rel) {
      const mins = Number(rel[1] || rel[2]);
      if (Number.isFinite(mins) && mins > 0 && mins <= 1440) {
        const resetDate = new Date(nowDate.getTime() + mins * 60000);
        const coolDate = new Date(resetDate.getTime() + 60000);
        const pad = n => String(n).padStart(2, '0');
        return {
          resetTime: `${pad(resetDate.getHours())}:${pad(resetDate.getMinutes())}`,
          resetAt: formatLocalIso(resetDate),
          cooldownUntil: formatLocalIso(coolDate),
        };
      }
    }
    const hm = text.match(/(?:(上午|下午|AM|PM)\s*)?(\d{1,2})[:：](\d{2})(?:\s*(AM|PM))?/i);
    if (hm) {
      let h = Number(hm[2]);
      const m = Number(hm[3]);
      const mer = (hm[1] || hm[4] || '').toUpperCase();
      if (Number.isFinite(h) && Number.isFinite(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        if ((mer === 'PM' || mer === '下午') && h < 12) h += 12;
        if ((mer === 'AM' || mer === '上午') && h === 12) h = 0;
        const resetDate = new Date(nowDate.getTime());
        resetDate.setHours(h, m, 0, 0);
        if (resetDate.getTime() < nowDate.getTime() - 5 * 60000) {
          resetDate.setDate(resetDate.getDate() + 1);
        }
        const coolDate = new Date(resetDate.getTime() + 60000);
        const pad = n => String(n).padStart(2, '0');
        return {
          resetTime: `${pad(h)}:${pad(m)}`,
          resetAt: formatLocalIso(resetDate),
          cooldownUntil: formatLocalIso(coolDate),
        };
      }
    }
    return { resetTime: null, resetAt: null, cooldownUntil: null };
  }
  function detectRateLimitNotice(timeoutNotice = null, alertText = null) {
    const candidates = [];
    if (timeoutNotice) candidates.push(timeoutNotice);
    if (alertText) candidates.push(alertText);
    const comp = composer();
    const form = comp?.closest('form');
    const roots = [];
    if (form?.parentElement) roots.push(form.parentElement);
    if (form?.parentElement?.parentElement) roots.push(form.parentElement.parentElement);
    if (form) roots.push(form);
    const seen = new Set();
    for (const container of roots) {
      const nodes = container.querySelectorAll('div, p, span, section, aside');
      for (const n of nodes) {
        if (seen.has(n) || !visible(n)) continue;
        seen.add(n);
        if (n.closest('nav, pre, code, blockquote, [data-message-author-role], [role="menu"], [role="listbox"], [role="dialog"], #prompt-textarea, [contenteditable="true"]')) continue;
        if (n.querySelector('#prompt-textarea, [contenteditable="true"], textarea')) continue;
        const txt = C.normalizeText(n.innerText || '');
        if (txt.length >= 6 && txt.length <= 280 && RATE_LIMIT_RE.test(txt)) {
          candidates.push(txt);
        }
      }
    }
    const assistantTurns = [...document.querySelectorAll('[data-message-author-role="assistant"]')].filter(visible);
    const lastAssistant = assistantTurns[assistantTurns.length - 1] || null;
    if (lastAssistant) {
      const turnScope = lastAssistant.closest('article') || lastAssistant.parentElement || lastAssistant;
      const alertSelectors = '[role="alert"], [data-testid*="error" i], [class*="error" i], [class*="danger" i], [class*="alert" i]';
      for (const n of turnScope.querySelectorAll(alertSelectors)) {
        if (seen.has(n) || !visible(n)) continue;
        seen.add(n);
        if (n.closest('pre, code, blockquote, .markdown, [role="menu"], [role="listbox"], [role="dialog"]')) continue;
        const txt = C.normalizeText(n.innerText || '');
        if (txt.length >= 6 && txt.length <= 280 && RATE_LIMIT_RE.test(txt)) {
          candidates.push(txt);
        }
      }
      for (const btn of turnScope.querySelectorAll('button, [role="button"]')) {
        if (!visible(btn)) continue;
        const btnTxt = C.normalizeText(btn.innerText || btn.getAttribute('aria-label') || '');
        if (!/^(重试|Retry|Try again|Regenerate)$/i.test(btnTxt)) continue;
        let box = btn.parentElement;
        for (let depth = 0; depth < 3 && box && box !== turnScope; depth += 1, box = box.parentElement) {
          if (box.closest('pre, code, blockquote, .markdown')) continue;
          const txt = C.normalizeText(box.innerText || '');
          if (txt.length >= 6 && txt.length <= 280 && RATE_LIMIT_RE.test(txt)) {
            candidates.push(txt);
            break;
          }
        }
      }
    }
    if (!comp) {
      const rootEl = conversationRoot();
      const topTxt = C.normalizeText((rootEl?.innerText || '').slice(0, 600));
      if (topTxt) candidates.push(topTxt);
    }
    const matched = candidates.find(t => RATE_LIMIT_RE.test(t)) || null;
    if (!matched) {
      return { rateLimited: false, text: null, resetTime: null, resetAt: null, cooldownUntil: null };
    }
    const parsed = parseRateLimitTime(matched);
    return { rateLimited: true, text: matched.slice(0, 260), ...parsed };
  }
  function dotMessageRows() {
    const rows = [...document.querySelectorAll('article.message-row[data-message-id], article[data-dot-message][data-message-id], article.message-row')];
    const seen = new Set();
    return rows.filter(node => {
      if (!messageVisible(node) || seen.has(node)) return false;
      seen.add(node);
      return true;
    });
  }
  function extractDotMessage(article, index) {
    const messageId = article.getAttribute('data-message-id') || `dot-row-${index}`;
    const isDotMsg = article.getAttribute('data-dot-message') === 'true';
    const isSelf = article.classList.contains('self');
    const role = isDotMsg ? 'assistant' : (isSelf ? 'user' : 'assistant');
    const senderId = article.getAttribute('aria-labelledby');
    const timeId = article.getAttribute('aria-describedby');
    const senderEl = senderId ? document.getElementById(senderId) : null;
    const timeEl = timeId ? document.getElementById(timeId) : null;
    const sender = senderEl ? C.normalizeText(senderEl.innerText || senderEl.textContent || '') : null;
    const timestamp = timeEl ? C.normalizeText(timeEl.innerText || timeEl.textContent || '') : null;

    const bubble = dotMessageBody(article) || article.querySelector('.message-bubble-wrap') || article;
    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-100000px;top:0;pointer-events:none';
    const clone = bubble.cloneNode(true);
    if (senderId) clone.querySelectorAll(`[id="${CSS.escape(senderId)}"]`).forEach(n => n.remove());
    if (timeId) clone.querySelectorAll(`[id="${CSS.escape(timeId)}"]`).forEach(n => n.remove());
    clone.querySelectorAll('button,[role="button"],[aria-hidden="true"],.sr-only,[role="alert"],details:not([open]),.message-meta,time,[data-message-timestamp],[data-markdown-copy="exclude"]').forEach(n => n.remove());
    for (const link of clone.querySelectorAll('a[href]')) {
      if (/^https?:/.test(link.href) && !link.textContent.includes(link.href)) link.append(' (' + link.href + ')');
    }
    holder.append(clone);
    document.body.append(holder);
    let text = '';
    try { text = holder.innerText.trim(); } finally { holder.remove(); }

    const attachments = [];
    for (const el of article.querySelectorAll('button, a[href]')) {
      const aria = C.normalizeText(el.getAttribute('aria-label') || '');
      const href = el.getAttribute('href') || null;
      if (/^(下载|打开|Download|Open)\s+/i.test(aria) || (href && el.hasAttribute('download'))) {
        attachments.push({ label: aria || C.normalizeText(el.innerText || ''), href });
      }
    }
    return {
      index,
      role,
      id: messageId,
      messageId,
      sender,
      timestamp,
      text,
      ...(attachments.length ? { attachments } : {}),
    };
  }
  function bridgeReadMessages(lastOrParams = 3) {
    tryAutoAllow();
    const opts = (lastOrParams && typeof lastOrParams === 'object') ? lastOrParams : { last: lastOrParams };
    const sinceMessageId = typeof opts.sinceMessageId === 'string' && opts.sinceMessageId.trim() ? opts.sinceMessageId.trim() : null;
    const isDot = C.isDotUrl(location.href);
    const dotInfo = isDot ? C.dotIds(location.href) : null;
    const dotActivityState = isDot ? dotActivity() : null;
    const { authRequired, challengeDetected } = bridgeAuthAndChallenge();

    let combined = [];
    let userCount = 0;
    let assistantCount = 0;
    if (isDot) {
      combined = dotMessageRows().map((article, idx) => extractDotMessage(article, idx));
      userCount = combined.filter(m => m.role === 'user').length;
      assistantCount = combined.filter(m => m.role === 'assistant').length;
    } else {
      const userNodes = turns('user');
      const assistantNodes = turns('assistant');
      userCount = userNodes.length;
      assistantCount = assistantNodes.length;
      combined = [
        ...userNodes.map(node => ({ role: 'user', node })),
        ...assistantNodes.map(node => ({ role: 'assistant', node })),
      ].sort((a, b) => {
        if (a.node === b.node) return 0;
        const pos = a.node.compareDocumentPosition(b.node);
        return (pos & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1;
      }).map((item, index) => {
        const id = turnIdentity(item.node);
        return {
          index,
          role: item.role,
          id,
          messageId: id,
          text: item.role === 'user' ? turnText(item.node) : bridgeExtractTurnText(item.node),
        };
      });
    }

    const defaultLimit = sinceMessageId ? 50 : 3;
    const limit = Number.isInteger(opts.last) && opts.last >= 0 ? opts.last : defaultLimit;
    let cursorFound = null;
    let cursorMissed = false;
    let messages = [];
    if (sinceMessageId) {
      const cursorIdx = combined.findIndex(m => m.messageId === sinceMessageId || m.id === sinceMessageId);
      if (cursorIdx >= 0) {
        cursorFound = true;
        const delta = combined.slice(cursorIdx + 1);
        messages = limit === 0 ? [] : (delta.length > limit ? delta.slice(-limit) : delta);
      } else {
        cursorFound = false;
        cursorMissed = true;
        messages = limit === 0 ? [] : combined.slice(-limit);
      }
    } else {
      messages = limit === 0 ? [] : combined.slice(-limit);
    }
    const latestMessageId = combined.at(-1)?.messageId || null;
    const latestUserMessageId = combined.filter(m => m.role === 'user').at(-1)?.messageId || null;
    const latestAssistantMessageId = combined.filter(m => m.role === 'assistant').at(-1)?.messageId || null;
    const lastAssistant = combined.filter(m => m.role === 'assistant').at(-1);
    const contentDigest = C.hash(combined.map(m => m.role + ':' + (m.text || '').slice(-400)).join('|'));
    const modelBtn = bridgeModelButton();
    const reasoning = bridgeReasoningState();
    const modeInfo = bridgePageModeState();
    const timeoutNode = roundEndNotice();
    const timeoutNotice = timeoutNode ? C.normalizeText(timeoutNode.innerText || timeoutNode.textContent || '') : null;
    const stoppedNoReply = Boolean(stoppedWithoutReply());
    const isInterrupted = Boolean(interrupted());
    const retryBtn = findAction('retry');
    const hasRetryButton = Boolean(retryBtn);
    const retryLabel = retryBtn ? label(retryBtn) : null;
    const lengthLimit = Boolean(findAction('carry', true));
    const rootEl = conversationRoot();
    const alertNodes = [...(rootEl || document.body).querySelectorAll('[role="alert"], [role="alertdialog"], [data-testid*="error"], .text-token-text-error, .text-red-500')]
      .filter(n => visible(n) && !n.closest('nav, aside, pre, code, blockquote, [data-message-author-role="user"]'));
    let alertText = alertNodes.map(n => C.normalizeText(n.innerText || '')).filter(Boolean).join(' | ').slice(0, 300) || null;
    if (!alertText && retryBtn) {
      const card = cardFor(retryBtn);
      const cardTxt = card ? C.normalizeText(card.innerText || '').slice(0, 260) : '';
      if (cardTxt) alertText = cardTxt;
    }
    const rl = detectRateLimitNotice(timeoutNotice, alertText);
    if (!alertText && rl.text) alertText = rl.text;
    const rateLimited = rl.rateLimited;
    const loadErr = conversationLoadFailed();
    const curDraft = draft();
    const draftLength = curDraft.length;
    const draftPreview = draftLength ? curDraft.slice(0, 140) : null;
    const helperStatus = lastStatus ? `${lastStatus.code}:${lastStatus.message}` : null;
    const needsAttention = Boolean(timeoutNotice || stoppedNoReply || isInterrupted || hasRetryButton || lengthLimit || rateLimited || loadErr || draftLength > 0);
    return {
      ok: true,
      url: location.href,
      conversationId: C.conversationId(location.href),
      composerReady: Boolean(composer()),
      authRequired,
      challengeDetected,
      loadError: loadErr,
      generating: generating(),
      draftLength,
      draftPreview,
      helperStatus,
      timeoutNotice,
      stoppedWithoutReply: stoppedNoReply,
      interrupted: isInterrupted,
      hasRetryButton,
      retryLabel,
      lengthLimit,
      rateLimited,
      rateLimitText: rl.text,
      rateLimitResetTime: rl.resetTime,
      rateLimitResetAt: rl.resetAt,
      cooldownUntil: rl.cooldownUntil,
      alertText,
      needsAttention,
      contentDigest,
      lastAssistantLength: lastAssistant?.text?.length || 0,
      pageMode: modeInfo.mode,
      modeControl: modeInfo,
      model: modelBtn ? label(modelBtn) : null,
      reasoningEffort: isProEffortText(reasoning.label) ? 'pro' : (reasoning.effort || reasoning.label),
      reasoningControl: reasoning,
      isDot,
      dot: dotInfo,
      ...(isDot ? { dotActivity: dotActivityState, replyReady: dotActivityState === false && dotReplyReady() } : {}),
      totalMessages: combined.length,
      latestMessageId,
      latestUserMessageId,
      latestAssistantMessageId,
      sinceMessageId,
      cursorFound,
      cursorMissed,
      userTurns: userCount,
      assistantTurns: assistantCount,
      messages,
      ...(limit > 0 && messages.length === 0 && !sinceMessageId ? { pageText: C.normalizeText((conversationRoot()?.innerText || '').slice(0, 3000)) } : {}),
    };
  }
  function bridgeCloseMenus(assertActive = () => {}) {
    assertActive();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    const control = reasoningControl();
    if (control?.getAttribute('aria-expanded') === 'true') { assertActive(); control.click(); }
    const modelBtn = bridgeModelButton();
    if (modelBtn?.getAttribute('aria-expanded') === 'true') { assertActive(); modelBtn.click(); }
  }
  function bridgeEffortMatchers(raw) {
    const key = String(raw || '').trim().toLowerCase();
    const PRO_RE = /(?:^|[\s·(（\d])Pro(?:$|[\s·)）])/i;
    if (['low', 'light', 'fast', 'min', 'none', 'instant', '低', '轻', '轻度', '快', '快速', '即时'].includes(key)) {
      return {
        canonical: 'low',
        attr: /^(low|light|fast|min|none|instant)$/i,
        text: /(?:^|[\s·(（])(低|轻|轻度|轻度思考|低强度|快速|即时|Light|Low|Fast|Instant)(?:$|[\s·)）])/i,
        exclude: PRO_RE,
      };
    }
    if (['medium', 'med', 'standard', 'normal', 'mid', '中', '标准', '适中', '均衡'].includes(key)) {
      return {
        canonical: 'medium',
        attr: /^(medium|standard|normal|balanced|mid)$/i,
        text: /(?:^|[\s·(（])(中|标准|标准思考|中强度|适中|均衡|Standard|Medium|Normal|Balanced)(?:$|[\s·)）])/i,
        exclude: PRO_RE,
      };
    }
    if (['high', 'extended', 'deep', '高', '扩展', '深度'].includes(key)) {
      return {
        canonical: 'high',
        attr: /^(high|extended|deep)$/i,
        text: /(?:^|[\s·(（])(高|扩展|扩展思考|高强度|深度|Extended|High)(?:$|[\s·)）])/i,
        exclude: /(极高|Extra\s*High|X-?High|Heavy|Max|(?:^|[\s·(（\d])Pro(?:$|[\s·)）]))/i,
      };
    }
    if (['pro', '最高pro'].includes(key)) {
      return {
        canonical: 'pro',
        attr: /^pro$/i,
        text: PRO_RE,
      };
    }
    if (['max', 'xhigh', 'extra_high', 'extra-high', 'heavy', '极高', '重度', '最高'].includes(key)) {
      return {
        canonical: 'max',
        attr: /^(max|xhigh|extra_high|heavy)$/i,
        text: /(?:^|[\s·(（])(极高|重度|最高|Extra\s*High|X-?High|Heavy|Max)(?:$|[\s·)）])/i,
        exclude: PRO_RE,
      };
    }
    return {
      canonical: key,
      attr: new RegExp('^' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'),
      text: new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
    };
  }
  function bridgeMatchesEffort(matcher, effortAttr, text) {
    const t = C.normalizeText(text || '');
    if (matcher.exclude && matcher.exclude.test(t)) return false;
    if (matcher.canonical !== 'pro' && isProEffortText(t)) return false;
    if (matcher.canonical === 'pro') {
      return isProEffortText(t) || Boolean(effortAttr && matcher.attr.test(effortAttr));
    }
    if (effortAttr && matcher.attr.test(effortAttr)) return true;
    return matcher.text.test(t);
  }
  async function bridgeInspect(params = {}, assertActive = bridgeCommandGuard(params)) {
    const base = bridgeReadMessages({ last: params.last ?? 3, sinceMessageId: params.sinceMessageId || null });
    if (!params.openMenu) return base;
    let availableEffortOptions = [];
    let sliderInfo = null;
    let menuDump = [];
    const control = reasoningControl();
    if (control) {
      if (control.getAttribute('aria-expanded') !== 'true') {
        assertActive();
        control.click();
        await bridgeSleep(280);
        assertActive();
      }
      const row = [...document.querySelectorAll('[data-reasoning-slider="true"], [role="menuitem"][aria-label="强度"]')].find(usable);
      if (row) {
        const slider = row.querySelector('[role="slider"], input[type="range"]');
        sliderInfo = {
          min: Number(slider?.getAttribute('aria-valuemin') ?? slider?.min),
          max: Number(slider?.getAttribute('aria-valuemax') ?? slider?.max),
          now: Number(slider?.getAttribute('aria-valuenow') ?? slider?.value),
          text: slider?.getAttribute('aria-valuetext') || label(row),
        };
      }
      const popups = [...document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]')].filter(visible);
      menuDump = popups.slice(0, 1).map(p => ({
        role: p.getAttribute('role'),
        fullText: C.normalizeText(p.innerText || '').slice(0, 800),
        descendants: [...p.querySelectorAll('*')].filter(el => {
          const txt = C.normalizeText(el.innerText || '');
          const ownText = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join(' ');
          return ownText || el.getAttribute('role') || el.getAttribute('aria-label') || el.getAttribute('data-testid') || el.tagName === 'BUTTON' || el.tagName === 'INPUT';
        }).slice(0, 60).map(el => ({
          tag: el.tagName,
          role: el.getAttribute('role'),
          ariaLabel: el.getAttribute('aria-label'),
          ariaChecked: el.getAttribute('aria-checked'),
          ariaSelected: el.getAttribute('aria-selected'),
          ariaValueText: el.getAttribute('aria-valuetext'),
          dataState: el.getAttribute('data-state'),
          testId: el.getAttribute('data-testid'),
          cursor: getComputedStyle(el).cursor,
          ownText: [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join(' ').slice(0, 80),
        })),
      }));
      availableEffortOptions = [...document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"]')]
        .filter(usable)
        .map(node => ({
          text: label(node),
          checked: node.getAttribute('aria-checked'),
          role: node.getAttribute('role'),
        }));
      bridgeCloseMenus(assertActive);
      await bridgeSleep(120);
      assertActive();
    }
    const headerButtons = [...document.querySelectorAll('button, [role="button"]')]
      .filter(node => usable(node) && !node.closest('[data-message-author-role], nav, aside'))
      .slice(0, 30)
      .map(node => ({
        text: label(node).slice(0, 60),
        ariaLabel: node.getAttribute('aria-label'),
        testId: node.getAttribute('data-testid'),
        haspopup: node.getAttribute('aria-haspopup'),
        expanded: node.getAttribute('aria-expanded'),
        inForm: Boolean(node.closest('form')),
        rect: (() => { const r = node.getBoundingClientRect(); return `${Math.round(r.left)},${Math.round(r.top)}`; })(),
      }));
    const composerButtons = [...document.querySelectorAll('form button, form [role="button"], [data-testid*="composer"] button, [data-testid*="composer"] [role="button"]')]
      .filter(usable)
      .slice(0, 40)
      .map(node => ({
        text: label(node).slice(0, 80),
        ariaLabel: node.getAttribute('aria-label'),
        testId: node.getAttribute('data-testid'),
        haspopup: node.getAttribute('aria-haspopup'),
        expanded: node.getAttribute('aria-expanded'),
        rect: (() => { const r = node.getBoundingClientRect(); return `${Math.round(r.left)},${Math.round(r.top)}`; })(),
      }));
    let availableModels = [];
    const modelBtn = bridgeModelButton();
    if (modelBtn) {
      if (modelBtn.getAttribute('aria-expanded') !== 'true') {
        assertActive();
        modelBtn.click();
        await bridgeSleep(280);
        assertActive();
      }
      availableModels = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]')]
        .filter(node => usable(node) && node.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]'))
        .map(node => ({
          text: label(node),
          testId: node.getAttribute('data-testid'),
          haspopup: node.getAttribute('aria-haspopup'),
        }));
      bridgeCloseMenus(assertActive);
      await bridgeSleep(120);
      assertActive();
    }
    return { ...base, sliderInfo, availableEffortOptions, menuDump, headerButtons, composerButtons, availableModels };
  }
  function bridgeOpenUnifiedMenu(assertActive = () => {}) {
    assertActive();
    const control = reasoningControl() || bridgeModelButton();
    if (!control) return null;
    if (control.getAttribute('aria-expanded') !== 'true') {
      assertActive();
      control.click();
    }
    return control;
  }
  async function bridgeWaitOpenUnifiedMenu(assertActive) {
    let control = bridgeOpenUnifiedMenu(assertActive);
    if (control) return control;
    const deadline = Math.min(assertActive.deadline ?? Infinity, Date.now() + 4000);
    while (Date.now() < deadline) {
      await bridgeSleep(Math.min(150, Math.max(0, deadline - Date.now())));
      assertActive();
      if (Date.now() >= deadline) break;
      // A null result performs no click. Once a real control exists, open it once.
      control = bridgeOpenUnifiedMenu(assertActive);
      if (control) return control;
    }
    return null;
  }
  function bridgeCurrentMenuStatusText() {
    const menu = [...document.querySelectorAll('[role="menu"]')].find(visible);
    if (!menu) return '';
    const status = menu.querySelector('[role="status"]');
    return C.normalizeText(status?.innerText || '');
  }
  async function bridgeSetEffort(targetRaw, assertActive = () => {}) {
    assertActive();
    const matcher = bridgeEffortMatchers(targetRaw);
    const control = await bridgeWaitOpenUnifiedMenu(assertActive);
    if (!control) {
      return { ok: false, requested: targetRaw, canonical: matcher.canonical, error: 'Reasoning effort control not found on current model/page' };
    }
    await bridgeSleep(260);
    assertActive();
    let availableOptions = [];
    const row = [...document.querySelectorAll('[data-reasoning-slider="true"], [role="menuitem"][aria-label="强度"]')].find(usable);
    if (row) {
      const slider = row.querySelector('[role="slider"], input[type="range"]');
      const min = Number(slider?.getAttribute('aria-valuemin') ?? slider?.min);
      const max = Number(slider?.getAttribute('aria-valuemax') ?? slider?.max);
      const readNow = () => ({
        val: Number(slider?.getAttribute('aria-valuenow') ?? slider?.value),
        statusText: bridgeCurrentMenuStatusText(),
        effortAttr: reasoningControl()?.getAttribute('data-selected-reasoning-effort') || null,
        ctrlText: label(reasoningControl() || row),
      });
      const step = async dir => {
        assertActive();
        row.focus({ preventScroll: true });
        const key = dir > 0 ? 'ArrowRight' : 'ArrowLeft';
        const targetEl = slider || row;
        targetEl.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
        targetEl.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, bubbles: true }));
        if (targetEl !== row) {
          row.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
          row.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, bubbles: true }));
        }
        await bridgeSleep(150);
        assertActive();
      };
      if (Number.isFinite(min) && Number.isFinite(max) && max > min && max - min <= 10) {
        // Walk left until val stops decreasing (handles locked/clamped notches safely)
        for (let guard = 0; guard < 12; guard++) {
          const prev = readNow().val;
          if (prev <= min) break;
          await step(-1);
          if (readNow().val === prev) break;
        }
        const notches = [readNow()];
        for (let guard = 0; guard < 12; guard++) {
          const prev = readNow().val;
          if (prev >= max) break;
          await step(1);
          const cur = readNow();
          if (cur.val === prev) break;
          notches.push(cur);
        }
        const annotated = notches.map(n => ({
          ...n,
          isPro: isProEffortText((n.statusText.split(/[，,]/)[0] || '') + ' ' + (n.ctrlText || '')),
        }));
        availableOptions = annotated;
        let desired = annotated.find(n => bridgeMatchesEffort(matcher, n.effortAttr, (n.statusText.split(/[，,]/)[0] || '') + ' ' + n.ctrlText));
        if (!desired) {
          const nonPro = annotated.filter(n => !n.isPro);
          if (matcher.canonical === 'pro') {
            desired = annotated.find(n => n.isPro) || null;
          } else if (nonPro.length) {
            const count = nonPro.length;
            if (matcher.canonical === 'low') desired = nonPro[0];
            else if (matcher.canonical === 'max') desired = nonPro[count - 1];
            else if (matcher.canonical === 'high') desired = count >= 3 ? nonPro[count - 2] : nonPro[count - 1];
            else desired = nonPro[Math.floor((count - 1) / 2)];
          }
        }
        if (desired) {
          for (let guard = 0; guard < 12 && readNow().val !== desired.val; guard++) {
            const prev = readNow().val;
            await step(desired.val > prev ? 1 : -1);
            if (readNow().val === prev) break;
          }
        }
      }
      const finalStatus = bridgeCurrentMenuStatusText();
      bridgeCloseMenus(assertActive);
      await bridgeSleep(180);
      assertActive();
      const after = bridgeReasoningState();
      const afterIsPro = isProEffortText(after.label);
      const labelOk = matcher.canonical === 'pro' ? (afterIsPro || isProEffortText(finalStatus)) : !afterIsPro;
      const matched = labelOk && bridgeMatchesEffort(matcher, after.effort, (finalStatus.split(/[，,]/)[0] || '') + ' ' + (after.label || ''));
      return {
        ok: Boolean(matched),
        matched: Boolean(matched),
        requested: targetRaw,
        canonical: matcher.canonical,
        reasoningEffort: afterIsPro ? 'pro' : (after.effort || after.label),
        statusText: finalStatus,
        reasoningControl: after,
        availableOptions,
        ...(matched ? {} : { error: `Effort mismatch after switch: requested=${matcher.canonical}, actualLabel=${after.label || 'null'}, actualEffort=${after.effort || 'null'}` }),
      };
    } else {
      const candidates = [...document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"], button')].filter(usable);
      availableOptions = candidates
        .filter(n => n.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]'))
        .map(n => label(n));
      const picked = candidates.find(node =>
        node.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]') &&
        bridgeMatchesEffort(matcher, node.getAttribute('data-value'), label(node))
      );
      if (picked) {
        assertActive();
        picked.click();
        await bridgeSleep(220);
        assertActive();
      }
      bridgeCloseMenus(assertActive);
      await bridgeSleep(150);
      assertActive();
    }
    const after = bridgeReasoningState();
    const afterIsPro = isProEffortText(after.label);
    const labelOk = matcher.canonical === 'pro' ? afterIsPro : !afterIsPro;
    const matched = labelOk && bridgeMatchesEffort(matcher, after.effort, after.label);
    return {
      ok: Boolean(matched),
      matched: Boolean(matched),
      requested: targetRaw,
      canonical: matcher.canonical,
      reasoningEffort: afterIsPro ? 'pro' : (after.effort || after.label),
      reasoningControl: after,
      availableOptions,
      ...(matched ? {} : { error: `Effort mismatch after switch: requested=${matcher.canonical}, actualLabel=${after.label || 'null'}` }),
    };
  }
  async function bridgeSetModel(modelQuery, assertActive = bridgeCommandGuard()) {
    assertActive();
    const q = String(modelQuery || '').trim();
    const normalizeModel = value => C.normalizeText(value).toLowerCase().replace(/\b(?:chatgpt|gpt)[\s_-]*(?=\d)/g, 'gpt-');
    const requestedName = normalizeModel(q);
    const versionQuery = requestedName.match(/^(?:gpt-)?(\d+(?:\.\d+)*)$/);
    const requestedVersion = versionQuery?.[1] || null;
    const familyQuery = Boolean(requestedVersion && !requestedVersion.includes('.'));
    const modelText = node => C.normalizeText(node.innerText || node.getAttribute('aria-label') || node.textContent || '');
    const isChecked = node => node.getAttribute('aria-checked') === 'true' || node.getAttribute('aria-selected') === 'true';
    const matchesRequest = node => {
      const name = normalizeModel(modelText(node));
      if (!requestedVersion) return Boolean(requestedName) && name === requestedName;
      const version = name.match(/^gpt-(\d+(?:\.\d+)*)(?:\b|$)/)?.[1];
      return Boolean(version) && (familyQuery ? version.split('.')[0] === requestedVersion : version === requestedVersion);
    };
    const control = await bridgeWaitOpenUnifiedMenu(assertActive);
    if (!control) return { ok: false, code: 'MODEL_MENU_UNAVAILABLE', requested: q, error: 'Model/reasoning menu trigger not found' };
    await bridgeSleep(260);
    assertActive();

    const findRadios = () => [...document.querySelectorAll('[role="menu"] [role="menuitemradio"], [data-radix-popper-content-wrapper] [role="menuitemradio"], [role="listbox"] [role="option"]')];
    const expandModels = async () => {
      const toggle = [...document.querySelectorAll('[role="menu"] [role="menuitem"], [data-radix-popper-content-wrapper] [role="menuitem"]')]
        .find(node => usable(node) && /^(选择模型|Select model|更多模型|More models|Legacy(?: models)?|Model)$/i.test(C.normalizeText(node.getAttribute('aria-label') || label(node))));
      if (!toggle) return false;
      assertActive();
      toggle.click();
      await bridgeSleep(280);
      assertActive();
      return true;
    };
    let radios = findRadios();
    let expanded = false;
    if (!radios.some(usable)) {
      expanded = await expandModels();
      radios = findRadios();
    }
    let matches = radios.filter(matchesRequest);
    if (!expanded && (matches.length === 0 || !matches.some(usable))) {
      await expandModels();
      radios = findRadios();
      matches = radios.filter(matchesRequest);
    }
    const availableModels = radios.map(node => ({
      text: modelText(node),
      checked: isChecked(node),
      visible: visible(node),
      disabled: node.matches(':disabled, [aria-disabled="true"]'),
    }));
    // A family alias retains its single checked member; it never chooses a
    // different version merely because that version is first or visible.
    const checkedMatches = familyQuery ? matches.filter(isChecked) : [];
    const target = checkedMatches.length === 1 ? checkedMatches[0] : matches.length === 1 ? matches[0] : null;
    if (!target) {
      bridgeCloseMenus(assertActive);
      const ambiguous = matches.length > 1;
      return { ok: false, code: ambiguous ? 'MODEL_AMBIGUOUS' : 'MODEL_NOT_FOUND', requested: q, availableModels,
        error: ambiguous ? 'Multiple models match "' + q + '"; specify the exact model' : 'Model "' + q + '" not found in model menu' };
    }
    if (!usable(target)) {
      bridgeCloseMenus(assertActive);
      return { ok: false, code: 'MODEL_UNAVAILABLE', requested: q, availableModels, error: 'Requested model is hidden or disabled in the current menu' };
    }
    const selectedName = normalizeModel(modelText(target));
    const preservedCurrentModel = familyQuery && checkedMatches.length === 1;
    if (!isChecked(target)) {
      assertActive();
      target.click();
      await bridgeSleep(320);
      assertActive();
    }

    let verifiedModel = null;
    let verifiedEffort = null;
    const reopened = bridgeOpenUnifiedMenu(assertActive);
    if (reopened) {
      await bridgeSleep(260);
      assertActive();
      let checkRadios = findRadios();
      if (!checkRadios.some(node => usable(node) && normalizeModel(modelText(node)) === selectedName)) {
        await expandModels();
        checkRadios = findRadios();
      }
      const checkedNodes = checkRadios.filter(node => usable(node) && isChecked(node));
      if (checkedNodes.length === 1) verifiedModel = modelText(checkedNodes[0]);
      verifiedEffort = bridgeCurrentMenuStatusText();
    }
    bridgeCloseMenus(assertActive);
    await bridgeSleep(180);
    assertActive();
    const matched = Boolean(verifiedModel && normalizeModel(verifiedModel) === selectedName);
    const reasoningState = bridgeReasoningState();
    return {
      ok: matched,
      requested: q,
      selectedModel: verifiedModel,
      preservedCurrentModel,
      reasoningEffort: reasoningState.effort || reasoningState.label,
      reasoningStatus: verifiedEffort,
      availableModels,
      ...(matched ? {} : { code: 'MODEL_SELECTION_UNCONFIRMED', error: 'Selected model did not match the exact requested menu entry' }),
    };
  }
  function bridgeUserBaseline() {
    const nodes = turns('user');
    const turnKeys = new Set([...document.querySelectorAll('[data-turn-key]')].map(n => n.getAttribute('data-turn-key')).filter(Boolean));
    return {
      nodes: new Set(nodes),
      ids: new Set(nodes.map(node => turnIdentity(node, false)).filter(Boolean)),
      turnKeys,
      url: location.href,
    };
  }
  function bridgeUserReceipt(text, baseline) {
    const expected = C.normalizeText(text);
    for (const node of turns('user').reverse()) {
      const messageId = turnIdentity(node, false);
      if (C.isDotConversationUrl(location.href) && (node.classList.contains('pending') || !messageId?.includes('~'))) continue;
      if (!messageId || baseline.ids.has(messageId) || baseline.nodes.has(node)) continue;
      if (turnText(node) === expected) return { messageId };
    }
    // Virtualized App Shell fallback: user bubble may be virtualized out of DOM immediately on long prompt send
    if (!C.isDotConversationUrl(location.href) && !draft()) {
      const turnNodes = [...document.querySelectorAll('[data-turn-key]')];
      for (const node of turnNodes.reverse()) {
        const key = node.getAttribute('data-turn-key');
        if (!key || baseline.turnKeys?.has(key)) continue;
        const messageId = 'data-turn-key:' + key;
        if (baseline.ids.has(messageId)) continue;
        if (generating() || node.querySelector('[data-talvt-turn-state]') || (baseline.url && location.href !== baseline.url)) {
          return { messageId };
        }
      }
    }
    return null;
  }
  function chatgptAttachmentRoot() {
    const cur = composer();
    return cur?.closest('form') || cur?.parentElement?.parentElement || document.body;
  }
  function chatgptAttachmentRemoveButtons() {
    const root = chatgptAttachmentRoot();
    if (!root) return [];
    return [...root.querySelectorAll('button[aria-label*="Remove" i], button[aria-label*="移除"], button[aria-label*="删除"], [data-testid*="remove-attachment"], [data-testid*="remove-file"]')].filter(n => !n.closest('article'));
  }
  function chatgptAttachmentPreviewCount() {
    const root = chatgptAttachmentRoot();
    if (!root) return 0;
    const removeBtns = chatgptAttachmentRemoveButtons();
    if (removeBtns.length) return removeBtns.length;
    const imgs = [...root.querySelectorAll('img[src^="blob:"], img[src*="oaiusercontent"], [data-testid*="attachment-preview"], [data-testid*="file-thumbnail"]')].filter(n => !n.closest('article'));
    return imgs.length;
  }
  function chatgptAttachmentUploading() {
    const root = chatgptAttachmentRoot();
    if (!root) return false;
    return Boolean(root.querySelector('[role="progressbar"], [data-testid*="uploading"], .animate-spin'));
  }
  async function clearChatgptDraftAttachments() {
    for (let pass = 0; pass < 3; pass++) {
      const btns = chatgptAttachmentRemoveButtons();
      if (!btns.length) break;
      for (const b of btns) { try { b.click(); } catch {} }
      await bridgeSleep(180);
    }
  }
  async function attachImagesToChatgpt(attachments, assertActive) {
    if (!Array.isArray(attachments) || !attachments.length) return { ok: true, attached: 0 };
    const files = C.decodeAttachmentsToFiles(attachments);
    if (!files.length) return { ok: false, code: 'ATTACHMENT_INVALID', error: 'No valid image attachments decoded' };
    const beforeCount = chatgptAttachmentPreviewCount();
    const targetCount = beforeCount + files.length;
    const dt = C.buildFileDataTransfer(files);

    const fileInput = [...document.querySelectorAll('input[type="file"]')].find(
      node => !node.disabled && (!node.accept || /(?:^|,)\s*(?:image\/\*|image\/png|image\/jpeg|image\/webp|\*\/\*|\.png|\.jpe?g|\.webp)\s*(?:,|$)/i.test(node.accept))
    );
    let injectedViaInput = false;
    if (fileInput) {
      try {
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        injectedViaInput = true;
      } catch {}
    }

    const waitUntil = async (ms) => {
      const dl = Math.min(assertActive.deadline - 3000, Date.now() + ms);
      while (Date.now() < dl) {
        assertActive();
        if (chatgptAttachmentPreviewCount() >= targetCount && !chatgptAttachmentUploading()) return true;
        await bridgeSleep(180);
      }
      return chatgptAttachmentPreviewCount() >= targetCount && !chatgptAttachmentUploading();
    };

    let ready = injectedViaInput ? await waitUntil(2200) : false;
    if (!ready) {
      const ed = composer();
      if (!ed) return { ok: false, code: 'ATTACHMENT_INPUT_NOT_FOUND', error: 'ChatGPT composer not found for image paste' };
      try {
        ed.focus();
        const pasteEvt = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        ed.dispatchEvent(pasteEvt);
      } catch (err) {
        if (!injectedViaInput) {
          return { ok: false, code: 'ATTACHMENT_INPUT_NOT_FOUND', error: `Failed to inject image attachment: ${err?.message || err}` };
        }
      }
      ready = await waitUntil(24_000);
    }
    if (!ready) {
      await clearChatgptDraftAttachments();
      return { ok: false, code: 'ATTACHMENT_UPLOAD_TIMEOUT', error: `ChatGPT image attachment did not finish uploading (expected ${targetCount}, got ${chatgptAttachmentPreviewCount()})` };
    }
    return { ok: true, attached: files.length };
  }
  async function bridgeSend(params = {}, assertActive = bridgeCommandGuard(params)) {
    assertActive();
    const { authRequired, challengeDetected } = bridgeAuthAndChallenge();
    if (authRequired) return { ok: false, code: 'AUTH_REQUIRED', error: 'ChatGPT login required' };
    if (challengeDetected) return { ok: false, code: 'CHALLENGE_DETECTED', error: 'Anti-bot / human verification detected' };
    if (generating()) return { ok: false, code: 'BUSY_GENERATING', error: 'Tab is currently generating a reply' };
    let text = String(params.text || '');
    if (!text.trim()) return { ok: false, code: 'EMPTY_TEXT', error: 'Message text is empty' };
    if (params.appendRule) text = appendFixedRule(text);

    const node = composer();
    if (!node) return { ok: false, code: 'NO_COMPOSER', error: 'ChatGPT composer textarea not found' };
    const cleanupDraft = () => {
      try {
        const cur = composer();
        if (cur && draft(cur)) writeDraft(cur, '');
      } catch {}
    };
    if (draft(node) && params.clearDraft !== false) {
      writeDraft(node, '');
      await bridgeSleep(80);
    }

    const baseline = bridgeUserBaseline();
    assertActive();
    if (!writeDraft(node, text)) {
      cleanupDraft();
      return { ok: false, code: 'DRAFT_WRITE_FAILED', error: 'Failed to populate composer text' };
    }
    const expectedNormalized = C.normalizeText(text);
    await bridgeSleep(150);
    const verifyNode = composer();
    if (verifyNode && draft(verifyNode) !== expectedNormalized) {
      assertActive();
      if (!writeDraft(verifyNode, text)) {
        cleanupDraft();
        return { ok: false, code: 'DRAFT_OVERWRITTEN', error: 'Composer text reverted before send' };
      }
      await bridgeSleep(120);
    }
    if (Array.isArray(params.attachments) && params.attachments.length) {
      assertActive();
      const attRes = await attachImagesToChatgpt(params.attachments, assertActive);
      if (!attRes.ok) {
        cleanupDraft();
        return attRes;
      }
      await bridgeSleep(250);
    }
    let btn = null;
    const btnDeadline = Math.min(assertActive.deadline - 2000, Date.now() + (params.attachments?.length ? 22_000 : 12_000));
    for (let i = 0; i < 55; i++) {
      assertActive();
      const currentNode = composer();
      if (i === 16 && currentNode) {
        try {
          currentNode.focus();
          currentNode.dispatchEvent(new Event('input', { bubbles: true }));
        } catch {}
      }
      btn = currentNode && sendButton(currentNode);
      if (btn) break;
      if (Date.now() >= btnDeadline) {
        cleanupDraft();
        return { ok: false, code: 'SEND_BUTTON_TIMEOUT_BEFORE_CLICK', error: 'Send button did not become enabled before click' };
      }
      await bridgeSleep(Math.min(120, Math.max(0, btnDeadline - Date.now())));
    }
    if (!btn) {
      cleanupDraft();
      return { ok: false, code: 'NO_SEND_BUTTON', error: 'Send button did not become enabled' };
    }
    assertActive();
    btn.click();

    let receipt = null;
    for (let i = 0; i < 65; i++) {
      receipt = bridgeUserReceipt(text, baseline);
      if (receipt) break;
      // An uncertain receipt never authorizes another click.
      if (Date.now() >= assertActive.deadline) break;
      await bridgeSleep(Math.min(150, Math.max(0, assertActive.deadline - Date.now())));
    }
    const confirmed = Boolean(receipt);
    return {
      ok: confirmed,
      submitted: confirmed,
      sentMessageId: receipt?.messageId || null,
      url: location.href,
      conversationId: C.conversationId(location.href),
      model: bridgeModelButton() ? label(bridgeModelButton()) : null,
      reasoningEffort: bridgeReasoningState().effort || bridgeReasoningState().label,
      userTurns: turns('user').length,
      assistantTurns: turns('assistant').length,
      generating: generating(),
      ...(confirmed ? {} : { code: 'SUBMISSION_UNCONFIRMED', error: 'Clicked send but submission was not confirmed; read the conversation before retrying' }),
    };
  }
  async function bridgeSendDot(params = {}, assertActive = bridgeCommandGuard(params)) {
    assertActive();
    if (!C.isDotConversationUrl(location.href)) {
      return { ok: false, code: 'NOT_DOT_PAGE', error: `Current tab is not a Dot URL: ${location.href}` };
    }
    const dotPageKey = C.pageKey(location.href), commandGuard = assertActive;
    assertActive = () => {
      commandGuard();
      if (C.pageKey(location.href) !== dotPageKey) throw Object.assign(new Error('Dot thread changed before send'), { code: 'PAGE_CHANGED' });
    };
    assertActive.deadline = commandGuard.deadline;
    const { authRequired, challengeDetected } = bridgeAuthAndChallenge();
    if (authRequired) return { ok: false, code: 'AUTH_REQUIRED', error: 'ChatGPT login required' };
    if (challengeDetected) return { ok: false, code: 'CHALLENGE_DETECTED', error: 'Anti-bot / human verification detected' };
    if (generating()) return { ok: false, code: 'BUSY_GENERATING', error: 'Dot is still working' };
    if (dotActivity() !== false) return { ok: false, code: 'DOT_STATE_UNCONFIRMED', error: 'Dot activity state is not ready' };
    const text = String(params.text || '');
    if (!text.trim()) return { ok: false, code: 'EMPTY_TEXT', error: 'Message text is empty' };

    const node = composer();
    if (!node) return { ok: false, code: 'NO_COMPOSER', error: 'Dot composer textbox not found' };
    const cleanupDotDraft = () => {
      try {
        const cur = composer();
        if (cur && draft(cur)) writeDraft(cur, '');
      } catch {}
    };
    if (draft(node)) {
      if (params.clearDraft === false) {
        return { ok: false, code: 'DRAFT_NOT_EMPTY', error: 'Existing Dot draft was preserved' };
      }
      writeDraft(node, '');
      await bridgeSleep(100);
      if (draft(composer() || node)) {
        return { ok: false, code: 'DRAFT_NOT_EMPTY', error: 'Failed to clear existing Dot draft' };
      }
    }

    const beforeRows = dotMessageRows().map((a, i) => extractDotMessage(a, i));
    const beforeIds = new Set(beforeRows.map(m => m.messageId));
    const preLatestMessageId = beforeRows.at(-1)?.messageId || null;
    const isSettledDotId = id => typeof id === 'string' && id.includes('~');

    assertActive();
    if (!writeDraft(node, text)) {
      cleanupDotDraft();
      return { ok: false, code: 'DRAFT_WRITE_FAILED', error: 'Failed to populate Dot composer text' };
    }
    const expectedNormalized = C.normalizeText(text);
    await bridgeSleep(150);
    assertActive();
    const verifyNode = composer();
    if (!verifyNode || draft(verifyNode) !== expectedNormalized) {
      cleanupDotDraft();
      return { ok: false, code: 'DRAFT_CHANGED', error: 'Dot draft changed before send; cleared for retry' };
    }

    let btn = null;
    const btnDeadline = Math.min(assertActive.deadline - 2000, Date.now() + 12_000);
    for (let i = 0; i < 55; i++) {
      assertActive();
      const curNode = composer();
      if (i === 16 && curNode) {
        try {
          curNode.focus();
          curNode.dispatchEvent(new Event('input', { bubbles: true }));
        } catch {}
      }
      btn = curNode && sendButton(curNode);
      if (btn) break;
      if (Date.now() >= btnDeadline) {
        cleanupDotDraft();
        return { ok: false, code: 'SEND_BUTTON_TIMEOUT_BEFORE_CLICK', error: 'Dot send button did not become enabled before click' };
      }
      await bridgeSleep(Math.min(120, Math.max(0, btnDeadline - Date.now())));
    }
    if (!btn) {
      cleanupDotDraft();
      return { ok: false, code: 'NO_SEND_BUTTON', error: 'Dot send button did not become enabled' };
    }
    assertActive();
    if (draft() !== expectedNormalized) {
      cleanupDotDraft();
      return { ok: false, code: 'DRAFT_CHANGED', error: 'Dot draft changed before send; cleared for retry' };
    }
    if (generating() || dotActivity() !== false) {
      cleanupDotDraft();
      return { ok: false, code: 'BUSY_GENERATING', error: 'Dot activity changed before send' };
    }
    btn.click();

    const stripDotMarkdown = (s) => C.normalizeText(
      String(s || '')
        .replace(/```[a-zA-Z0-9_-]*\s*/g, ' ')
        .replace(/`/g, '')
        .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+•]\s+|\d+[.)、]\s+|>)\s*/gm, '')
        .replace(/\*\*|__|~~/g, '')
        .replace(/\((https?:\/\/[^)]+)\)/g, ' $1 ')
    );
    const expectedStripped = stripDotMarkdown(text);
    const dotUserMatches = (rendered) => {
      const norm = C.normalizeText(rendered);
      if (!norm) return false;
      if (norm === expectedNormalized) return true;
      const stripped = stripDotMarkdown(rendered);
      if (stripped === expectedStripped) return true;
      if (expectedStripped.length >= 24 && stripped.length >= 20) {
        const headExp = expectedStripped.slice(0, 24);
        const tailExp = expectedStripped.slice(-16);
        if (stripped.startsWith(headExp) && (stripped.includes(tailExp) || stripped.length >= Math.floor(expectedStripped.length * 0.72))) return true;
      }
      return false;
    };

    let confirmed = false;
    let sentMessageId = null;
    let sentMessageIdSettled = false;
    let optimisticMessageId = null;
    for (let i = 0; i < 80; i++) {
      if (C.pageKey(location.href) !== dotPageKey) break;
      const curRows = dotMessageRows().map((a, idx) => extractDotMessage(a, idx));
      const newUsers = curRows.filter(m => m.role === 'user' && !beforeIds.has(m.messageId) && dotUserMatches(m.text));
      const settledUser = [...newUsers].reverse().find(m => isSettledDotId(m.messageId));
      if (settledUser) {
        confirmed = true;
        sentMessageId = settledUser.messageId;
        sentMessageIdSettled = true;
        break;
      }
      const latestNewUser = newUsers.at(-1);
      if (latestNewUser && !isSettledDotId(latestNewUser.messageId)) optimisticMessageId = latestNewUser.messageId;
      // If composer already cleared and a new user row appeared with server activity, confirm once settled or on final pass.
      if (Date.now() >= assertActive.deadline) break;
      await bridgeSleep(Math.min(150, Math.max(0, assertActive.deadline - Date.now())));
    }
    const afterRows = dotMessageRows().map((a, idx) => extractDotMessage(a, idx));
    if (!confirmed && C.pageKey(location.href) === dotPageKey) {
      const fallbackNewUsers = afterRows.filter(m => m.role === 'user' && !beforeIds.has(m.messageId));
      const fallbackMatched = [...fallbackNewUsers].reverse().find(m => dotUserMatches(m.text))
        || (draft().length === 0 ? fallbackNewUsers.at(-1) : null);
      if (fallbackMatched) {
        confirmed = true;
        sentMessageId = fallbackMatched.messageId;
        sentMessageIdSettled = isSettledDotId(fallbackMatched.messageId);
      }
    }
    return {
      ok: confirmed,
      submitted: confirmed,
      isDot: true,
      dot: C.dotIds(location.href),
      url: location.href,
      preLatestMessageId,
      sentMessageId,
      sentMessageIdSettled,
      ...(optimisticMessageId && optimisticMessageId !== sentMessageId ? { optimisticMessageId } : {}),
      latestMessageId: afterRows.at(-1)?.messageId || null,
      userTurns: afterRows.filter(m => m.role === 'user').length,
      assistantTurns: afterRows.filter(m => m.role === 'assistant').length,
      draftLength: draft().length,
      ...(confirmed ? {} : { code: 'SUBMISSION_UNCONFIRMED', error: 'Clicked Dot send but no new user message was confirmed; read the conversation before retrying' }),
    };
  }
  async function handleBridgeCommand(cmd, params = {}) {
    if (cmd === 'stop') {
      bridgeCommandGuard(params)();
      bridgeCommandEpoch++;
    }
    const assertActive = bridgeCommandGuard(params);
    // Reads remain available while an earlier mutation is waiting for its receipt.
    if (!['read', 'get_mode'].includes(cmd)) assertActive();
    if (cmd === 'inspect') return await bridgeInspect(params, assertActive);
    if (cmd === 'get_mode') return bridgePageModeState();
    if (cmd === 'ensure_chat_mode') return await bridgeEnsureChatMode(params, assertActive);
    if (cmd === 'ensure_work_mode') return await bridgeEnsureWorkMode(assertActive);
    if (cmd === 'read') return bridgeReadMessages({ last: params.last ?? (params.sinceMessageId ? 50 : 3), sinceMessageId: params.sinceMessageId || null });
    if (cmd === 'set_effort') return await bridgeSetEffort(params.effort, assertActive);
    if (cmd === 'set_model') return await bridgeSetModel(params.model, assertActive);
    if (cmd === 'send') return await bridgeSend(params, assertActive);
    if (cmd === 'send_dot') return await bridgeSendDot(params, assertActive);
    if (cmd === 'stop') {
      const stopPageKey = C.pageKey(location.href), isDot = C.isDotConversationUrl(location.href);
      const settled = () => C.pageKey(location.href) === stopPageKey && !generating() && (!isDot || dotActivity() === false);
      const btn = stopButton();
      if (!btn) {
        if (settled()) return { ok: true, stopped: false, generating: false };
        return { ok: false, stopped: false, generating: true, code: 'STOP_CONTROL_UNAVAILABLE',
          error: 'The conversation is active or unconfirmed, but no usable stop control is available' };
      }
      assertActive();
      btn.click();
      const deadline = Math.min(assertActive.deadline, Date.now() + 6000);
      while (alive() && Date.now() < deadline) {
        if (settled()) return { ok: true, stopped: true, generating: false };
        await bridgeSleep(Math.min(150, Math.max(0, deadline - Date.now())));
      }
      if (alive() && settled()) return { ok: true, stopped: true, generating: false };
      return { ok: false, stopped: false, generating: true, code: 'STOP_UNCONFIRMED',
        error: 'Clicked stop, but the conversation did not confirm that generation ended' };
    }
    if (cmd === 'retry') {
      if (conversationLoadFailed() && !draft()) {
        assertActive();
        setTimeout(() => {
          if (alive() && Date.now() < assertActive.deadline) location.reload();
        }, 50);
        return { ok: true, retried: true, method: 'reload' };
      }
      const btn = findAction('retry');
      if (btn) {
        const lbl = label(btn);
        assertActive();
        btn.click();
        return { ok: true, retried: true, method: 'button', label: lbl };
      }
      return { ok: true, retried: false, method: 'none' };
    }
    if (cmd === 'send_draft') {
      if (generating()) return { ok: false, code: 'BUSY_GENERATING', error: 'Already generating' };
      const node = composer();
      const cur = node ? draft(node) : '';
      if (!cur) return { ok: false, code: 'NO_DRAFT', error: 'Composer draft is empty' };
      const baseline = bridgeUserBaseline();
      let btn = null;
      for (let i = 0; i < 45; i++) {
        assertActive();
        const n = composer();
        if (i === 12 && n) {
          try {
            n.focus();
            n.dispatchEvent(new Event('input', { bubbles: true }));
          } catch {}
        }
        btn = n && sendButton(n);
        if (btn) break;
        await bridgeSleep(120);
      }
      if (!btn) return { ok: false, code: 'NO_SEND_BUTTON', error: 'Send button not enabled' };
      assertActive();
      btn.click();
      let receipt = null;
      for (let i = 0; i < 65; i++) {
        receipt = bridgeUserReceipt(cur, baseline);
        if (receipt) break;
        if (Date.now() >= assertActive.deadline) break;
        await bridgeSleep(Math.min(150, Math.max(0, assertActive.deadline - Date.now())));
      }
      const confirmed = Boolean(receipt);
      return { ok: confirmed, submitted: confirmed, sentMessageId: receipt?.messageId || null, generating: generating(), url: location.href, draftRemaining: draft().length,
        ...(confirmed ? {} : { code: 'SUBMISSION_UNCONFIRMED', error: 'Clicked send but submission was not confirmed; read the conversation before retrying' }) };
    }
    throw new Error(`Unknown bridge DOM command: ${cmd}`);
  }

  function messageListener(message, sender, respond) {
    if (!alive()) return;
    if (message?.type === 'AIH_BRIDGE_PING') { respond({ ok: true, version: C.VERSION, url: location.href }); return; }
    if (message?.type === 'AIH_BRIDGE_CMD') {
      const sending = ['send', 'send_dot', 'send_draft'].includes(message.cmd);
      if (sending && (busy || resuming)) {
        respond({ ok: false, code: 'BRIDGE_BUSY', error: '当前页面正在处理自动操作，请先读取状态' });
        return true;
      }
      if (sending) busy = true;
      void handleBridgeCommand(message.cmd, message.params || {}).then(respond, error => respond({ ok: false, code: error?.code || 'CHATGPT_ACTION_FAILED', error: error?.message || String(error) })).finally(() => {
        if (!sending) return;
        busy = false;
        if (forceQueued) {
          const manual = manualQueued;
          forceQueued = false; manualQueued = false;
          void check(true, manual);
        }
      });
      return true;
    }
    if (message?.type === 'AIH_PAGE_STATUS') {
      const current = syncPage();
      const liveStatus = conversationLoadFailed() ? LOAD_ERROR : lastStatus?.code === LOAD_ERROR.code ? null : lastStatus;
      respond({ pageKey: current.key, status: liveStatus });
      return;
    }
    if (message?.type === 'AIH_OWNER') { respond({ token: tabToken }); return; }
    if (message?.type === 'AIH_EXECUTION_PAUSE' || message?.type === 'AIH_EXECUTION_RESUME') {
      const epoch = message.epoch;
      if (!Number.isSafeInteger(epoch) || epoch < executionEpoch) { respond({ ok: true, changed: false, reason: 'superseded' }); return; }
      executionEpoch = epoch; executionHold = true;
      forceQueued = false; manualQueued = false;
      if (message.type === 'AIH_EXECUTION_PAUSE') {
        void pauseExecution(epoch).then(respond, error => respond({ ok: false, error: error.message }));
      } else {
        if (resuming || (generating() && !findAction('carry', true))) { respond({ ok: true, changed: false, reason: 'running' }); return; }
        resuming = true;
        void resumeExecution(epoch).then(respond, error => respond({ ok: false, error: error.message })).finally(() => { resuming = false; });
      }
      return true;
    }
    if (message?.type === 'AIH_CONFIG') { void refresh().then(() => { schedule(); return check(true); }).then(() => respond({ ok: true }), () => respond({ ok: false })); return true; }
    if (message?.type === 'AIH_CHECK_NOW') { void check(true, true).then(() => respond({ ok: true })); return true; }
    if (message?.type === 'AIH_TICK') { void check().then(() => respond({ ok: true })); return true; }
  }
  function storageListener(changes, area) {
    if (!alive() || area !== 'local' || !changes[C.SETTINGS_KEY]) return;
    const {oldValue, newValue} = changes[C.SETTINGS_KEY];
    if (oldValue && newValue && JSON.stringify({...oldValue, windows: null}) === JSON.stringify({...newValue, windows: null}) &&
        oldValue.windows?.[activeWindowId] === newValue.windows?.[activeWindowId]) return;
    void refresh().then(() => { schedule(); void check(true); }).catch(() => {});
  }
  function dispose() {
    document.removeEventListener('beforeinput', markUserEdit, true);
    clearInterval(timer); clearInterval(allowPollTimer); clearTimeout(pendingTimer); clearTimeout(receiptTimer); clearTimeout(autoAllowTimer); observer?.disconnect();
    window.removeEventListener('popstate', historyChanged);
    window.removeEventListener('hashchange', historyChanged);
    window.removeEventListener('pageshow', historyChanged);
    try { chrome.runtime.onMessage.removeListener(messageListener); chrome.storage.onChanged.removeListener(storageListener); } catch {}
  }
  function queueReceipt() {
    clearTimeout(receiptTimer);
    receiptTimer = setTimeout(() => {
      const fresh = jobPage === syncPage() ? Promise.resolve() : refresh();
      void fresh.then(() => {
        if (manualBlankPage()) return compatible && clearRestoredHandoff();
        return observeReceipt();
      }).catch(() => {});
    }, 80);
  }
  function historyChanged(event) {
    if (!alive()) return;
    syncPage(event.type === 'pageshow' && event.persisted);
  }
  document.addEventListener('beforeinput', markUserEdit, true);
  chrome.runtime.onMessage.addListener(messageListener);
  chrome.storage.onChanged.addListener(storageListener);
  window.addEventListener('popstate', historyChanged);
  window.addEventListener('hashchange', historyChanged);
  window.addEventListener('pageshow', historyChanged);
  observer = new MutationObserver(() => {
    if (!alive()) return;
    queueReceipt();
    if (config.features.allow && executionAllowed()) {
      clearTimeout(autoAllowTimer);
      autoAllowTimer = setTimeout(() => { tryAutoAllow(); tryAutoReviewRun(); tryAutoDotOption(); }, 200);
    }
    if ((enabled || targetManualEpoch() !== null) && config.heartbeatSeconds === 0) { clearTimeout(pendingTimer); pendingTimer = setTimeout(() => { void check(); }, 80); }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'aria-disabled', 'aria-label', 'contenteditable'] });
  void refresh().then(() => { schedule(); void check(true); }).catch(() => {});
})();
