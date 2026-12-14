(async () => {
  'use strict';
  const C = globalThis.AIHelperCore;
  if (!C || !C.isChatUrl(location.href)) return;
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
  function label(node) { return C.normalizeText(node.innerText || node.value || node.getAttribute('aria-label') || node.getAttribute('title')); }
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
    const marked = [...document.querySelectorAll(`[data-message-author-role="${role}"]`)].filter(messageVisible);
    if (marked.length) return marked;
    const pattern = role === 'user' ? /^(你说|您说|You said)\s*[:：]/i : /^(ChatGPT\s*说|ChatGPT said|ChatGPT says)\s*[:：]/i;
    const nodes = [...document.querySelectorAll('h4, [role="heading"][aria-level="4"]')]
      .filter(heading => pattern.test(heading.textContent.trim()))
      .map(heading => heading.closest('[data-testid^="conversation-turn-"], article') || heading.parentElement)
      .filter(messageVisible);
    return [...new Set(nodes)];
  }

  function turnText(node) { return C.normalizeText(node?.innerText || '').replace(/^(你说|您说|You said)[:：]\s*/i, ''); }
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
  function stopControls() { return composerButtons().filter(node => node.matches('button[data-testid="stop-button"], button[aria-label*="Stop generating" i], button[aria-label="停止"], button[aria-label*="停止生成"]')); }
  function stopButton() { return stopControls().find(usable) || null; }
  function generating() { return stopControls().some(visible); }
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
  function currentAction(button) {
    if (button.closest('nav, [role="navigation"], aside:not([role="alert"]):not([role="alertdialog"])')) return false;
    const users = turns('user');
    const last = users.at(-1);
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
    let node = button.parentElement;
    for (let depth = 0; node && depth < 9 && node !== document.body; depth++, node = node.parentElement) {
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

  function findAction(kind, includeDisabled = false) {
    if (kind === 'carry' && C.isConversationUrl(location.href)) {
      const latest = [turns('assistant').at(-1), turns('user').at(-1)].filter(Boolean);
      const notice = [...document.querySelectorAll('[role="alert"],[role="alertdialog"]')].find(node =>
        visible(node) && !node.closest('nav, form, [contenteditable], pre, blockquote, [data-message-author-role]') &&
        /^你已达到此对话的长度上限[，,。]\s*你可以开始新聊天以继续对话[。.!！]?$/.test(C.normalizeText(node.innerText)) &&
        latest.every(turn => !turn.contains(node) && (turn.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)));
      if (notice) return notice;
    }
    return [...document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')].find(button => {
      if (!(includeDisabled ? visible(button) : usable(button)) || !currentAction(button) || C.category(label(button)) !== kind) return false;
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
      if (kind === 'allow') return !C.protectedPermission(cardFor(button)?.innerText || '');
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
    const parts = [...turn.querySelectorAll('.markdown, [data-message-content]')].filter(node => messageVisible(node));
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
      if (C.isConversationUrl(location.href)) return;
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
      node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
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
  function responseSignature() { const users = turns('user'), assistants = turns('assistant'); return C.hash(currentPath + ':' + (turnIdentity(users.at(-1)) || users.length) + ':' + (turnIdentity(assistants.at(-1)) || assistants.length) + ':' + (assistants.at(-1)?.innerText || '')); }
  function atHandoffLanding() { return job?.role === 'target' && C.isHandoffLanding(location.href, job.targetUrl); }
  function readOwned() {
    try {
      const value = JSON.parse(sessionStorage.getItem(OWN) || 'null');
      if (!value?.jobId) return value?.path === location.pathname ? value : null;
      if (job?.role !== 'target' || value.jobId !== job.id) return null;
      return atHandoffLanding() || (value.path === location.pathname && job.targetConversationId === C.conversationId(location.href)) ? value : null;
    } catch { return null; }
  }
  function turnIdentity(node) {
    if (!node) return null;
    for (const attr of ['data-turn-key', 'data-message-id', 'data-chatgpt-search-message-ids', 'data-chatgpt-search-unit-key', 'data-content-search-unit-key', 'data-content-search-turn-key']) {
      const root = node.closest(`[${attr}]`) || node.querySelector(`[${attr}]`);
      const value = root?.getAttribute(attr);
      if (value) return attr + ':' + value;
    }
    return node.getAttribute('data-testid') || null;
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
    if (generating() || interrupted() || stoppedWithoutReply() || findAction('retry', true) || findAction('carry', true)) return false;
    const assistant = turns('assistant').at(-1);
    if (!assistant || !(user.compareDocumentPosition(assistant) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
    const clone = assistant.cloneNode(true);
    clone.querySelectorAll('h4, button, [role="button"], [aria-hidden="true"], .sr-only').forEach(n => n.remove());
    return Boolean(C.normalizeText(clone.textContent));
  }
  function completionProof() {
    const user = turns('user').at(-1), assistant = turns('assistant').at(-1);
    if (!C.isConversationUrl(location.href) || !assistant || (!user && !completedAssistantWithoutUser()) || generating() || interrupted() || findAction('retry', true) || findAction('carry', true) || (user && !(user.compareDocumentPosition(assistant) & Node.DOCUMENT_POSITION_FOLLOWING))) return null;
    const clone = assistant.cloneNode(true);
    clone.querySelectorAll('h4, button, [role="button"], [aria-hidden="true"], .sr-only').forEach(node => node.remove());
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
    if (delivery?.clickedAt && !text && !submitted(payload)) { status('waiting-confirmation', '已点击发送，等待页面确认'); return; }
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
      if (!enabled && targetManualEpoch() === null) { status('stopped', replyReceived ? '当前窗口已停止 · 已收到回复' : '当前窗口已停止'); return; }
      if (lastSubmissionAt > submissionBeforeCheck || (!manual && lastSubmissionAt && Date.now() - lastSubmissionAt < Math.max(config.heartbeatSeconds * 1000, 1000))) return;
      if (!force && config.heartbeatSeconds > 0 && now - lastCheck < config.heartbeatSeconds * 1000) return;
      lastCheck = now;
      if (job?.role === 'duplicate') { status('duplicate-target', '该对话已有接续记录'); return; }
      const recapture = job?.role === 'source' && job.targetTabId && !['confirmed', 'sending'].includes(job.phase) && (!['page-selection','last-reply'].includes(job.captureMethod) || job.sameTab !== true) && findAction('carry', true);
      if (job?.role === 'source' && job.targetTabId && !recapture) { status('source-history', '当前是原对话，接续记录已保留'); return; }
      const targetJob = job?.role === 'target' && job.phase !== 'confirmed';
      if (!C.isConversationUrl(location.href) && !targetJob) { status('empty', '空对话等待初始化'); return; }
      if (permissionBlocked()) { status('manual-permission', 'Chrome 访问授权等待手动确认'); return; }
      if (clickLogin()) return;
      if (config.features.allow) {
        const button = findAction('allow');
        if (button && !clicked.has(button)) { clicked.add(button); button.click(); status('allowed', '已点击允许'); return; }
      }
      if (findAction('carry', true)) {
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
      if (config.features.scroll && C.isConversationUrl(location.href)) scrollBottom();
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
      if (!notice && !voiceReady() && !owned && ![config.prompt, prompt].map(C.normalizeText).includes(draft())) { status('waiting-idle', '等待对话空闲'); return; }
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
    if (!enabled && targetManualEpoch() === null) return;
    timer = setInterval(() => { void check(); }, config.heartbeatSeconds === 0 ? 1000 : Math.max(250, Math.min(config.heartbeatSeconds * 1000, 1000)));
  }
  async function pauseExecution(epoch) {
    await refresh();
    if (epoch !== config.executionEpoch || epoch !== executionEpoch) return { ok: true, changed: false, reason: 'superseded' };
    if (!C.isConversationUrl(location.href) && !(job?.role === 'target' && job.phase !== 'confirmed')) return { ok: true, changed: false, reason: 'empty' };
    const button = stopButton();
    if (button) button.click();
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
      if (!C.isConversationUrl(location.href) && !targetJob) return { ok: true, changed: false, reason: 'empty' };
      if (interrupted() || permissionBlocked() || findAction('retry')) return { ok: true, changed: false, reason: 'blocked' };
      const owned = readOwned();
      const carry = findAction('carry', true);
      if (carry) {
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
      if (!targetJob && !notice && ((!turns('user').length && !completedAssistantWithoutUser()) || (!voiceReady() && !stoppedWithoutReply() && !owned))) return { ok: true, changed: false, reason: 'not-idle' };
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
    const exact = [...document.querySelectorAll('[data-testid="model-switcher-dropdown-button"], [data-testid*="model-switcher"], button[aria-label*="模型选择器"], button[aria-label*="Model selector" i], button[aria-label*="选择模型"], button[aria-label*="Switch model" i]')].find(usable);
    if (exact) return exact;
    const header = document.querySelector('header, [role="banner"], #page-header, main') || document.body;
    const byAttr = [...header.querySelectorAll('button')].find(node =>
      usable(node) && !node.closest('form') && /(ChatGPT|GPT|5\.\d|o1|o3|o4|Sol|Thinking|Pro|Instant|Plus|Auto)/i.test(label(node)) &&
      (node.getAttribute('aria-haspopup') || node.hasAttribute('aria-expanded') || node.getAttribute('data-testid')?.includes('model'))
    );
    if (byAttr) return byAttr;
    return [...header.querySelectorAll('button')].find(node =>
      usable(node) && !node.closest('form, nav, aside, [data-message-author-role]') &&
      /^(ChatGPT|GPT|5\.\d|o[134])/i.test(label(node))
    ) || null;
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
  async function bridgeEnsureChatMode() {
    const before = bridgePageModeState();
    if (before.mode === 'chat') {
      return { ok: true, switched: false, ...before };
    }
    const { chatBtn } = findModeButtons();
    if (chatBtn) {
      chatBtn.click();
      for (let i = 0; i < 30; i++) {
        await bridgeSleep(250);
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
  const RATE_LIMIT_RE = /我们正在快速检查|请稍后再试.{0,24}\d{1,2}[:：]\d{2}|(?:在|于)?\s*\d{1,2}[:：]\d{2}\s*(?:后|之后)重试|已达到.{0,20}(?:使用)?限额|usage limit|limit reached|too many requests|rate limit|we(?:'|’)re doing a quick check|try again after|resets? at|暂时无法加载|受到临时限制/i;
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
  function bridgeReadMessages(last = 3) {
    const { authRequired, challengeDetected } = bridgeAuthAndChallenge();
    const userNodes = turns('user');
    const assistantNodes = turns('assistant');
    const combined = [
      ...userNodes.map(node => ({ role: 'user', node })),
      ...assistantNodes.map(node => ({ role: 'assistant', node })),
    ].sort((a, b) => {
      if (a.node === b.node) return 0;
      const pos = a.node.compareDocumentPosition(b.node);
      return (pos & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1;
    }).map((item, index) => ({
      index,
      role: item.role,
      id: turnIdentity(item.node),
      text: item.role === 'user' ? turnText(item.node) : bridgeExtractTurnText(item.node),
    }));
    const limit = Number.isInteger(last) && last >= 0 ? last : 3;
    const messages = limit === 0 ? [] : combined.slice(-limit);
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
      userTurns: userNodes.length,
      assistantTurns: assistantNodes.length,
      messages,
      ...(limit > 0 && messages.length === 0 ? { pageText: C.normalizeText((conversationRoot()?.innerText || '').slice(0, 3000)) } : {}),
    };
  }
  function bridgeCloseMenus() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    const control = reasoningControl();
    if (control?.getAttribute('aria-expanded') === 'true') control.click();
    const modelBtn = bridgeModelButton();
    if (modelBtn?.getAttribute('aria-expanded') === 'true') modelBtn.click();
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
  async function bridgeInspect(params = {}) {
    const base = bridgeReadMessages(params.last ?? 3);
    if (!params.openMenu) return base;
    let availableEffortOptions = [];
    let sliderInfo = null;
    let menuDump = [];
    const control = reasoningControl();
    if (control) {
      if (control.getAttribute('aria-expanded') !== 'true') {
        control.click();
        await bridgeSleep(280);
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
      bridgeCloseMenus();
      await bridgeSleep(120);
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
    let availableModels = [];
    const modelBtn = bridgeModelButton();
    if (modelBtn) {
      if (modelBtn.getAttribute('aria-expanded') !== 'true') {
        modelBtn.click();
        await bridgeSleep(280);
      }
      availableModels = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]')]
        .filter(node => usable(node) && node.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]'))
        .map(node => ({
          text: label(node),
          testId: node.getAttribute('data-testid'),
          haspopup: node.getAttribute('aria-haspopup'),
        }));
      bridgeCloseMenus();
      await bridgeSleep(120);
    }
    return { ...base, sliderInfo, availableEffortOptions, menuDump, headerButtons, availableModels };
  }
  function bridgeOpenUnifiedMenu() {
    const control = reasoningControl() || bridgeModelButton();
    if (!control) return null;
    if (control.getAttribute('aria-expanded') !== 'true') {
      control.click();
    }
    return control;
  }
  function bridgeCurrentMenuStatusText() {
    const menu = [...document.querySelectorAll('[role="menu"]')].find(visible);
    if (!menu) return '';
    const status = menu.querySelector('[role="status"]');
    return C.normalizeText(status?.innerText || '');
  }
  async function bridgeSetEffort(targetRaw) {
    const matcher = bridgeEffortMatchers(targetRaw);
    const control = bridgeOpenUnifiedMenu();
    if (!control) {
      return { ok: false, requested: targetRaw, canonical: matcher.canonical, error: 'Reasoning effort control not found on current model/page' };
    }
    await bridgeSleep(260);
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
      bridgeCloseMenus();
      await bridgeSleep(180);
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
        picked.click();
        await bridgeSleep(220);
      }
      bridgeCloseMenus();
      await bridgeSleep(150);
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
  async function bridgeSetModel(modelQuery) {
    const q = String(modelQuery || '').trim();
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    const control = bridgeOpenUnifiedMenu();
    if (!control) return { ok: false, error: 'Model/reasoning menu trigger not found' };
    await bridgeSleep(260);

    const findRadios = () => [...document.querySelectorAll('[role="menu"] [role="menuitemradio"], [data-radix-popper-content-wrapper] [role="menuitemradio"], [role="listbox"] [role="option"]')];
    let radios = findRadios();
    // If model list is collapsed under "选择模型" / "Select model", click it to expand
    if (!radios.some(usable)) {
      const toggle = [...document.querySelectorAll('[role="menu"] [role="menuitem"], [data-radix-popper-content-wrapper] [role="menuitem"]')]
        .find(n => usable(n) && /选择模型|Select model|更多模型|Legacy|Model/i.test([n.getAttribute('aria-label'), label(n)].join(' ')));
      if (toggle) {
        toggle.click();
        await bridgeSleep(280);
        radios = findRadios();
      }
    }
    const availableModels = radios.map(n => ({
      text: C.normalizeText(n.innerText || n.getAttribute('aria-label') || ''),
      checked: n.getAttribute('aria-checked'),
      visible: usable(n),
    }));
    const target = radios.find(n => {
      const txt = C.normalizeText(n.innerText || n.getAttribute('aria-label') || '').toLowerCase();
      return tokens.length > 0 && tokens.every(tok => txt.includes(tok));
    });
    if (!target) {
      bridgeCloseMenus();
      return { ok: false, requested: q, availableModels, error: `Model "${q}" not found in model menu` };
    }
    target.click();
    await bridgeSleep(320);

    // Re-open briefly to verify aria-checked on the selected model!
    let verifiedModel = null;
    let verifiedEffort = null;
    const reopened = bridgeOpenUnifiedMenu();
    if (reopened) {
      await bridgeSleep(260);
      const checkRadios = findRadios();
      if (!checkRadios.some(usable)) {
        const toggle = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')]
          .find(n => usable(n) && /选择模型|Select model|Model/i.test([n.getAttribute('aria-label'), label(n)].join(' ')));
        if (toggle) { toggle.click(); await bridgeSleep(240); }
      }
      const checkedNode = findRadios().find(n => n.getAttribute('aria-checked') === 'true');
      verifiedModel = checkedNode ? C.normalizeText(checkedNode.innerText || '') : null;
      verifiedEffort = bridgeCurrentMenuStatusText();
      bridgeCloseMenus();
      await bridgeSleep(280);
    }
    return {
      ok: Boolean(verifiedModel && tokens.every(tok => verifiedModel.toLowerCase().includes(tok))),
      requested: q,
      selectedModel: verifiedModel,
      reasoningEffort: bridgeReasoningState().effort || bridgeReasoningState().label,
      reasoningStatus: verifiedEffort,
      availableModels,
    };
  }
  async function bridgeSend(params = {}) {
    const { authRequired, challengeDetected } = bridgeAuthAndChallenge();
    if (authRequired) return { ok: false, code: 'AUTH_REQUIRED', error: 'ChatGPT login required' };
    if (challengeDetected) return { ok: false, code: 'CHALLENGE_DETECTED', error: 'Anti-bot / human verification detected' };
    if (generating()) return { ok: false, code: 'BUSY_GENERATING', error: 'Tab is currently generating a reply' };
    let text = String(params.text || '');
    if (!text.trim()) return { ok: false, code: 'EMPTY_TEXT', error: 'Message text is empty' };
    if (params.appendRule) text = appendFixedRule(text);

    const node = composer();
    if (!node) return { ok: false, code: 'NO_COMPOSER', error: 'ChatGPT composer textarea not found' };

    const beforeUserCount = turns('user').length;
    const beforePath = location.pathname;
    if (!writeDraft(node, text)) {
      return { ok: false, code: 'DRAFT_WRITE_FAILED', error: 'Failed to populate composer text' };
    }
    const expectedNormalized = C.normalizeText(text);
    await bridgeSleep(150);
    const verifyNode = composer();
    if (verifyNode && draft(verifyNode) !== expectedNormalized) {
      if (!writeDraft(verifyNode, text)) {
        return { ok: false, code: 'DRAFT_OVERWRITTEN', error: 'Composer text reverted before send' };
      }
      await bridgeSleep(120);
    }
    let btn = null;
    for (let i = 0; i < 55; i++) {
      const currentNode = composer();
      if (i === 16 && currentNode) {
        try {
          currentNode.focus();
          currentNode.dispatchEvent(new Event('input', { bubbles: true }));
        } catch {}
      }
      btn = currentNode && sendButton(currentNode);
      if (btn) break;
      await bridgeSleep(120);
    }
    if (!btn) return { ok: false, code: 'NO_SEND_BUTTON', error: 'Send button did not become enabled' };
    btn.click();

    let confirmed = false;
    for (let i = 0; i < 65; i++) {
      if (turns('user').length > beforeUserCount || generating() || (beforePath === '/' && C.isConversationUrl(location.href))) {
        confirmed = true;
        break;
      }
      if ((i === 18 || i === 40) && !generating() && draft()) {
        const retryNode = composer();
        const retryBtn = retryNode && sendButton(retryNode);
        if (retryBtn) {
          try { retryBtn.click(); } catch {}
        }
      }
      await bridgeSleep(150);
    }
    return {
      ok: confirmed,
      submitted: confirmed,
      url: location.href,
      conversationId: C.conversationId(location.href),
      model: bridgeModelButton() ? label(bridgeModelButton()) : null,
      reasoningEffort: bridgeReasoningState().effort || bridgeReasoningState().label,
      userTurns: turns('user').length,
      assistantTurns: turns('assistant').length,
      generating: generating(),
      ...(confirmed ? {} : { error: 'Clicked send but submission not confirmed within 9s' }),
    };
  }
  async function handleBridgeCommand(cmd, params = {}) {
    if (cmd === 'inspect') return await bridgeInspect(params);
    if (cmd === 'get_mode') return bridgePageModeState();
    if (cmd === 'ensure_chat_mode') return await bridgeEnsureChatMode();
    if (cmd === 'read') return bridgeReadMessages(params.last ?? 3);
    if (cmd === 'set_effort') return await bridgeSetEffort(params.effort);
    if (cmd === 'set_model') return await bridgeSetModel(params.model);
    if (cmd === 'send') return await bridgeSend(params);
    if (cmd === 'stop') {
      const btn = stopButton();
      if (btn) { btn.click(); return { ok: true, stopped: true }; }
      return { ok: true, stopped: false };
    }
    if (cmd === 'retry') {
      if (conversationLoadFailed() && !draft()) {
        setTimeout(() => location.reload(), 50);
        return { ok: true, retried: true, method: 'reload' };
      }
      const btn = findAction('retry');
      if (btn) {
        const lbl = label(btn);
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
      const beforeUserCount = turns('user').length;
      const beforePath = location.pathname;
      let btn = null;
      for (let i = 0; i < 45; i++) {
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
      btn.click();
      let confirmed = false;
      for (let i = 0; i < 65; i++) {
        if (turns('user').length > beforeUserCount || generating() || !draft() || (beforePath === '/' && C.isConversationUrl(location.href))) {
          confirmed = true;
          break;
        }
        if ((i === 18 || i === 40) && !generating() && draft()) {
          const rn = composer();
          const rb = rn && sendButton(rn);
          if (rb) {
            try { rb.click(); } catch {}
          }
        }
        await bridgeSleep(150);
      }
      return { ok: confirmed, submitted: confirmed, generating: generating(), url: location.href, draftRemaining: draft().length };
    }
    throw new Error(`Unknown bridge DOM command: ${cmd}`);
  }

  function messageListener(message, sender, respond) {
    if (!alive()) return;
    if (message?.type === 'AIH_BRIDGE_PING') { respond({ ok: true, version: C.VERSION, url: location.href }); return; }
    if (message?.type === 'AIH_BRIDGE_CMD') {
      void handleBridgeCommand(message.cmd, message.params || {}).then(respond, error => respond({ ok: false, error: error?.message || String(error) }));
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
    clearInterval(timer); clearTimeout(pendingTimer); clearTimeout(receiptTimer); observer?.disconnect();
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
    if ((enabled || targetManualEpoch() !== null) && config.heartbeatSeconds === 0) { clearTimeout(pendingTimer); pendingTimer = setTimeout(() => { void check(); }, 80); }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'aria-disabled', 'aria-label', 'contenteditable'] });
  void refresh().then(() => { schedule(); void check(true); }).catch(() => {});
})();
