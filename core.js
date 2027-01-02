(function (root) {
  'use strict';
  const VERSION = '2.0.82';
  const SETTINGS_KEY = 'ai-helper:v2:settings';
  const FIXED_COMPLETION_RULE = '任务未完成时，每轮回复末尾列出当前任务关联的 Issue（仓库和编号，没有则写无）、本轮实际进度和下一步。当前窗口 Goal 完成后，只回复“已完成”三个字，不要添加任何其他文字。';
  const DEFAULT_PROMPT = '继续本 Goal：核对最新 Issue、PR、Owner、SHA 和环境，复用成果，直接修复、联调、按授权集成发布。已预授权：通过正式门禁后直接发布私有 GitHub Packages、部署 staging/UAT 及更新最小必要门禁核证/锁文件（如 host-map/host-evidence/lockfile），无需弹选项停下二次确认；仅涉及生产环境部署/写库、不可逆删除或重大架构分叉时才暂停请示。不抢资源、不乱加测试；遇阻留证并推进其他部分。真实业务及独立 QA 通过才 Close，不停在汇报。如果完成你这边直接合并发布并且等待发布后验证，多用子 agent 并行跑';
  const FEATURES = ['scroll', 'retry', 'allow', 'login', 'continue', 'carry'];
  const CONVERSATION_LOAD_ERROR = /^(?:无法加载(?:此|这个|该)\s*ChatGPT\s*对话|(?:unable|failed|could not) to load (?:(?:this|the) )?(?:ChatGPT )?conversation)(?:\s|[.!。！:：]|$)/i;
  const DEFAULT_SETTINGS = { schema: 2, allEnabled: false, windows: {}, geminiEnabled: true, autoCloseTabsEnabled: false, geminiAgentTimerEnabled: false, geminiAgentTimerSeconds: 30, geminiAgentTimerText: '', executionPaused: false, executionEpoch: 0, heartbeatSeconds: 30, prompt: DEFAULT_PROMPT, features: Object.fromEntries(FEATURES.map(k => [k, true])) };
  function normalizeSettings(value = {}) {
    const seconds = Number(value.heartbeatSeconds);
    return {
      schema: 2, allEnabled: value.allEnabled === true,
      windows: Object.fromEntries(Object.entries(value.windows || {}).filter(([k, v]) => /^\d+$/.test(k) && typeof v === 'boolean')),
      geminiEnabled: value.geminiEnabled !== false,
      autoCloseTabsEnabled: value.autoCloseTabsEnabled === true,
      geminiAgentTimerEnabled: value.geminiAgentTimerEnabled === true,
      geminiAgentTimerSeconds: Number.isInteger(value.geminiAgentTimerSeconds) ? Math.max(1, Math.min(86400, value.geminiAgentTimerSeconds)) : 30,
      geminiAgentTimerText: typeof value.geminiAgentTimerText === 'string' ? value.geminiAgentTimerText.slice(0, 8000) : '',
      executionPaused: value.executionPaused === true,
      executionEpoch: Number.isSafeInteger(value.executionEpoch) && value.executionEpoch >= 0 ? value.executionEpoch : 0,
      heartbeatSeconds: value.heartbeatSeconds === undefined || !Number.isFinite(seconds) ? 30 : Math.max(0, Math.min(86400, seconds)),
      prompt: typeof value.prompt === 'string' ? value.prompt : DEFAULT_PROMPT,
      features: Object.fromEntries(FEATURES.map(k => [k, typeof value.features?.[k] === 'boolean' ? value.features[k] : true]))
    };
  }
  function isChatUrl(url) { try { const u = new URL(url); return u.protocol === 'https:' && u.hostname === 'chatgpt.com'; } catch { return false; } }
  function isGeminiUrl(url) { try { const u = new URL(url); return u.protocol === 'https:' && u.hostname === 'gemini.google.com'; } catch { return false; } }
  function isGeminiAgentUrl(url) { try { const u = new URL(url); return u.protocol === 'https:' && u.hostname === 'gemini.google.com' && /^\/agent\/?$/.test(u.pathname); } catch { return false; } }
  function isSupportedUrl(url) { return isChatUrl(url) || isGeminiUrl(url); }
  function pageKey(url) {
    if (isGeminiUrl(url)) { const u = new URL(url); return u.origin + u.pathname; }
    if (!isChatUrl(url)) return null;
    const { pathname, hash } = new URL(url);
    return pathname + (hash.startsWith('#ai-helper-handoff=') ? hash : '');
  }
  function conversationId(url) {
    if (isGeminiUrl(url)) return new URL(url).pathname.match(/^\/app\/([\w-]+)\/?$/)?.[1] || null;
    return isChatUrl(url) ? new URL(url).pathname.match(/\/c\/([\w-]+)\/?$/)?.[1] || null : null;
  }
  function isConversationUrl(url) { return isChatUrl(url) && /\/c\/[^/]+/.test(new URL(url).pathname); }
  function isDotUrl(url) { try { return isChatUrl(url) && /^\/dots\/[^/]+/.test(new URL(url).pathname); } catch { return false; } }
  function dotIds(url) {
    if (!isDotUrl(url)) return null;
    try {
      const seg = decodeURIComponent(new URL(url).pathname.replace(/^\/dots\//, '').split('/')[0] || '').trim();
      if (!seg) return null;
      const tilde = seg.indexOf('~');
      if (tilde > 0) {
        const dotId = seg.slice(0, tilde);
        const threadId = seg.slice(tilde + 1) || null;
        return { dotId, threadId, dotKey: threadId ? `${dotId}~${threadId}` : dotId };
      }
      return { dotId: seg, threadId: null, dotKey: seg };
    } catch { return null; }
  }
  function dotKey(url) { return dotIds(url)?.dotKey || null; }
  function isDotConversationUrl(url) {
    const ids = dotIds(url);
    return Boolean(ids?.dotId && ids.dotId !== 'home' && ids.threadId);
  }
  function isHelperConversationUrl(url) { return isConversationUrl(url) || isDotConversationUrl(url); }
  function isHandoffLanding(url, targetUrl) {
    if (!isChatUrl(url) || !isChatUrl(targetUrl)) return false;
    const { pathname, hash } = new URL(url);
    return pathname === '/' && /^#ai-helper-handoff=[^&]+$/.test(hash) && hash === new URL(targetUrl).hash;
  }
  function getEffectiveEnabled(settings, windowId) { return typeof settings.windows?.[windowId] === 'boolean' ? settings.windows[windowId] : settings.allEnabled === true; }
  function getPageEnabled(settings, windowId, url) {
    if (!isGeminiUrl(url)) return getEffectiveEnabled(settings, windowId);
    return settings.geminiEnabled;
  }
  function normalizeText(text) { return String(text || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().replace(/([:：])\s+(?=https?:\/\/)/gi, '$1').replace(/([(（])\s+(?=https?:\/\/)/gi, '$1'); }
  function hash(text) { let h = 2166136261; for (const c of String(text)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16) + ':' + String(text).length; }
  function effectivePrompt(configured) { const text = String(configured || '').split('如果任务全部完成，仅回复“已完成”，不要添加其他文字。').join('').split(FIXED_COMPLETION_RULE).join('').split('当前窗口 Goal 完成后，只回复“已完成”三个字，不要添加任何其他文字。').join('').trim(); return text ? `${text}\n\n${FIXED_COMPLETION_RULE}` : FIXED_COMPLETION_RULE; }
  function compactTranscript(text) {
    const seen = new Set();
    const lines = [];
    for (const line of text.split(/\r\n|[\n\r\u2028\u2029]/u)) {
      const compact = line.replace(/\s/gu, '');
      const sentences = compact.match(/[^。！？!?]+[。！？!?]*|[。！？!?]+/gu) || [];
      const kept = sentences.filter(sentence => {
        if (seen.has(sentence)) return false;
        seen.add(sentence);
        return true;
      });
      if (kept.length) lines.push(kept.join(''));
    }
    return lines.join('\n');
  }
  async function draftDigest(text) {
    const bytes = new TextEncoder().encode(normalizeText(text));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  async function pruneConfirmed(job) {
    if (job.phase !== 'confirmed' || !job.targetConversationId) return;
    const drafts = [job.payload, job.previousPayload].filter(Boolean);
    if (drafts.length) job.draftDigests = await Promise.all(drafts.map(draftDigest));
    for (const key of ['sourceText', 'payload', 'previousPayload', 'prompt', 'sourceTitle']) delete job[key];
  }
  function buildPayload(text, title, url, prompt) { return `【上一轮回复】\n${text}\n\n【继续指令】\n${effectivePrompt(prompt)}`; }
  function protectedPermission() { return false; }
  function stripButtonShortcut(label) {
    return normalizeText(label)
      .replace(/(?:\s+(?:⏎|↵|⌤|Enter|Return|Esc|Escape|(?:[⌘⌃⌥⇧]|Cmd|Ctrl|Alt|Shift)\s*[+＋]?\s*(?:⏎|↵|⌤|Enter|Return|Esc|Escape|[A-Z0-9]))|(?:⏎|↵|⌤)+)$/i, '')
      .replace(/([\u4e00-\u9fff])(?:Esc|Escape|Enter|Return)$/i, '$1')
      .trim();
  }
  function isAlwaysAllowLabel(label) {
    const t = stripButtonShortcut(label);
    return /^(始终允许|总是允许|一律允许|在此对话中允许(?:此工具)?|在本对话中允许(?:此工具)?|在本次对话中允许(?:此工具)?|本次对话中(?:始终)?允许(?:此工具)?|允许此工具在(?:此|本|本次)对话中使用|always allow|allow (?:this tool )?for this (?:conversation|chat|session|thread)|allow (?:always|for this (?:conversation|chat|session|thread)))$/i.test(t);
  }
  function isAllowOnceLabel(label) {
    const t = stripButtonShortcut(label);
    return /^(允许|允许一次|批准|批准一次|allow|allow once|approve|approve once)$/i.test(t);
  }
  function isDenyLabel(label) {
    const t = stripButtonShortcut(label);
    return /^(拒绝|取消|不允许|不批准|deny|decline|reject|cancel|don't allow|do not allow)$/i.test(t);
  }
  function category(label) {
    const t = stripButtonShortcut(label);
    if (/^(重试|再试一次|重试一次|重新尝试|重新连接|重置|重置连接|重置会话|retry|try again|reset(?: connection| session)?|reconnect)$/i.test(t)) return 'retry';
    if (isAlwaysAllowLabel(t) || isAllowOnceLabel(t)) return 'allow';
    if (/^(登录|登入|log in|sign in)$/i.test(t)) return 'login';
    if (/^(开始新聊天|开启新聊天|start (?:a )?new chat|new chat)$/i.test(t)) return 'carry';
    return null;
  }
  function decodeAttachmentsToFiles(attachments = []) {
    const files = [];
    if (!Array.isArray(attachments)) return files;
    for (let idx = 0; idx < attachments.length; idx++) {
      const item = attachments[idx];
      if (!item || typeof item.base64 !== 'string' || !item.base64.trim()) continue;
      const mimeType = typeof item.mimeType === 'string' && /^image\/(?:png|jpeg|webp)$/i.test(item.mimeType)
        ? item.mimeType.toLowerCase()
        : 'image/png';
      const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
      const filename = typeof item.filename === 'string' && item.filename.trim()
        ? item.filename.trim().slice(0, 160)
        : `evidence-${idx + 1}.${ext}`;
      const bin = atob(item.base64.trim());
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      files.push(new File([bytes], filename, { type: mimeType }));
    }
    return files;
  }
  function buildFileDataTransfer(files = []) {
    const dt = new DataTransfer();
    for (const file of files) dt.items.add(file);
    return dt;
  }
  const api = { VERSION, SETTINGS_KEY, DEFAULT_SETTINGS, DEFAULT_PROMPT, FIXED_COMPLETION_RULE, effectivePrompt, FEATURES, CONVERSATION_LOAD_ERROR, normalizeSettings, isChatUrl, isGeminiUrl, isGeminiAgentUrl, isSupportedUrl, pageKey, conversationId, isConversationUrl, isDotUrl, dotIds, dotKey, isDotConversationUrl, isHelperConversationUrl, isHandoffLanding, getEffectiveEnabled, getPageEnabled, normalizeText, hash, draftDigest, pruneConfirmed, compactTranscript, buildPayload, protectedPermission, stripButtonShortcut, isAlwaysAllowLabel, isAllowOnceLabel, isDenyLabel, category, decodeAttachmentsToFiles, buildFileDataTransfer };
  root.AIHelperCore = api;
  if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
