(function (root) {
  'use strict';
  const VERSION = '2.0.25.13';
  const SETTINGS_KEY = 'ai-helper:v2:settings';
  const FIXED_COMPLETION_RULE = '任务未完成时，每轮回复末尾列出当前任务关联的 Issue（仓库和编号，没有则写无）、本轮实际进度和下一步。当前窗口 Goal 完成后，只回复“已完成”三个字，不要添加任何其他文字。';
  const DEFAULT_PROMPT = '继续本 Goal：核对最新 Issue、PR、Owner、SHA 和环境，复用成果，直接修复、联调、按授权集成发布。不抢资源、不乱加测试；遇阻留证并推进其他部分。真实业务及独立 QA 通过才 Close，不停在汇报。如果完成你这边直接合并发布并且等待发布后验证，多用子 agent 并行跑';
  const FEATURES = ['scroll', 'retry', 'allow', 'login', 'continue', 'carry'];
  const CONVERSATION_LOAD_ERROR = /^(?:无法加载(?:此|这个|该)\s*ChatGPT\s*对话|(?:unable|failed|could not) to load (?:(?:this|the) )?(?:ChatGPT )?conversation)(?:\s|[.!。！:：]|$)/i;
  const DEFAULT_SETTINGS = { schema: 2, allEnabled: false, windows: {}, executionPaused: false, executionEpoch: 0, heartbeatSeconds: 30, prompt: DEFAULT_PROMPT, features: Object.fromEntries(FEATURES.map(k => [k, true])) };
  function normalizeSettings(value = {}) {
    const seconds = Number(value.heartbeatSeconds);
    return {
      schema: 2, allEnabled: value.allEnabled === true,
      windows: Object.fromEntries(Object.entries(value.windows || {}).filter(([k, v]) => /^\d+$/.test(k) && typeof v === 'boolean')),
      executionPaused: value.executionPaused === true,
      executionEpoch: Number.isSafeInteger(value.executionEpoch) && value.executionEpoch >= 0 ? value.executionEpoch : 0,
      heartbeatSeconds: value.heartbeatSeconds === undefined || !Number.isFinite(seconds) ? 30 : Math.max(0, Math.min(86400, seconds)),
      prompt: typeof value.prompt === 'string' ? value.prompt : DEFAULT_PROMPT,
      features: Object.fromEntries(FEATURES.map(k => [k, typeof value.features?.[k] === 'boolean' ? value.features[k] : true]))
    };
  }
  function isChatUrl(url) { try { const u = new URL(url); return u.protocol === 'https:' && u.hostname === 'chatgpt.com'; } catch { return false; } }
  function pageKey(url) {
    if (!isChatUrl(url)) return null;
    const { pathname, hash } = new URL(url);
    return pathname + (hash.startsWith('#ai-helper-handoff=') ? hash : '');
  }
  function conversationId(url) { return isChatUrl(url) ? new URL(url).pathname.match(/\/c\/([\w-]+)\/?$/)?.[1] || null : null; }
  function isConversationUrl(url) { return isChatUrl(url) && /\/c\/[^/]+/.test(new URL(url).pathname); }
  function isHandoffLanding(url, targetUrl) {
    if (!isChatUrl(url) || !isChatUrl(targetUrl)) return false;
    const { pathname, hash } = new URL(url);
    return pathname === '/' && /^#ai-helper-handoff=[^&]+$/.test(hash) && hash === new URL(targetUrl).hash;
  }
  function getEffectiveEnabled(settings, windowId) { return typeof settings.windows?.[windowId] === 'boolean' ? settings.windows[windowId] : settings.allEnabled === true; }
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
  function protectedPermission(text) { return /Allow ChatGPT to use your Chrome|ChatGPT can read your open tabs|允许\s*ChatGPT\s*(?:使用|访问).*Chrome|读取.*(?:所有|打开的).*标签页/i.test(text); }
  function category(label) {
    const t = normalizeText(label);
    if (/^(重试|再试一次|重试一次|重新尝试|重新连接|重置|重置连接|重置会话|retry|try again|reset(?: connection| session)?|reconnect)$/i.test(t)) return 'retry';
    if (/^(允许|始终允许|总是允许|允许一次|allow|always allow|allow once)$/i.test(t)) return 'allow';
    if (/^(登录|登入|log in|sign in)$/i.test(t)) return 'login';
    if (/^(开始新聊天|开启新聊天|start (?:a )?new chat|new chat)$/i.test(t)) return 'carry';
    return null;
  }
  const api = { VERSION, SETTINGS_KEY, DEFAULT_SETTINGS, DEFAULT_PROMPT, FIXED_COMPLETION_RULE, effectivePrompt, FEATURES, CONVERSATION_LOAD_ERROR, normalizeSettings, isChatUrl, pageKey, conversationId, isConversationUrl, isHandoffLanding, getEffectiveEnabled, normalizeText, hash, draftDigest, pruneConfirmed, compactTranscript, buildPayload, protectedPermission, category };
  root.AIHelperCore = api;
  if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
