#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(__dirname, '..', 'bridge-config.json');
const ARCHIVE_DIR = path.join(os.homedir(), '.local', 'state', 'ai-helper-bridge');
const ARCHIVE_LOG = path.join(ARCHIVE_DIR, 'closed-windows.jsonl');

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  return JSON.parse(raw);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq >= 0) {
        args[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          args[key] = next;
          i++;
        } else {
          args[key] = true;
        }
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

async function api(config, method, pathname, body) {
  const res = await fetch(`http://${config.host}:${config.port}${pathname}`, {
    method,
    headers: {
      'X-Bridge-Token': config.token,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

async function cmd(config, action, params = {}, timeoutMs = 60_000) {
  const res = await api(config, 'POST', '/cmd', { action, params, timeoutMs });
  return res.data;
}

function num(v) {
  if (v === undefined || v === null || v === false) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function providerFromUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    if (url.hostname === 'chatgpt.com') return 'chatgpt';
    if (url.hostname === 'gemini.google.com') return 'gemini';
  } catch {}
  return null;
}

function printResult(data) {
  console.log(JSON.stringify(data, null, 2));
  if (data?.ok === false) process.exitCode = 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sub = args._[0] || 'help';
  if (sub === 'help' || args.help) {
    console.log(`AI 辅助 Chrome Global Bridge CLI
Usage:
  node bridge/cli.mjs health
  node bridge/cli.mjs list [--provider chatgpt|gemini] [--fast] [--all]
  node bridge/cli.mjs open [--provider chatgpt|gemini] [--url <url>] [--page-mode chat|work] [--window new|current|<windowId>] [--bounds x,y,w,h] [--wait] [--timeout 30]
  node bridge/cli.mjs inspect --tab <tabId> [--last 5] [--open-menu]
  node bridge/cli.mjs set-effort --tab <tabId> --effort low|medium|high|max
  node bridge/cli.mjs set-model --tab <tabId> --model <name>
  node bridge/cli.mjs set-mode --tab <tabId> --mode chat|work
  node bridge/cli.mjs send --tab <tabId> (--text "<message>" | --text-file <path>) [--provider chatgpt|gemini] [--page-mode chat|work] [--effort low|medium|high|max] [--model <name>] [--append-rule] [--wait] [--timeout 120]
  node bridge/cli.mjs read --tab <tabId> [--last 3] [--since <messageId>]
  node bridge/cli.mjs dot-ensure --url <dotUrl> [--window new|current|<windowId>] [--bounds x,y,w,h] [--timeout 45]
  node bridge/cli.mjs dot-poll (--tab <tabId> | --url <dotUrl>) [--since <messageId>] [--last 10]
  node bridge/cli.mjs dot-send (--tab <tabId> | --url <dotUrl>) (--text "<message>" | --text-file <path>) [--timeout 60]
  node bridge/cli.mjs wait --tab <tabId> [--timeout 120] [--min-assistant-turns N]
  node bridge/cli.mjs stop --tab <tabId>
  node bridge/cli.mjs helper --action status|enable|disable|pause|resume|check|reload|gemini-enable|gemini-disable [--window <windowId>] [--tab <tabId>] [--prompt "<continue prompt>"]
  node bridge/cli.mjs dispatch [--provider chatgpt|gemini] [--tier pro|xhigh|high|medium|low] [--model <name>] [--page-mode chat|work] --kind full-audit|long-marathon|dev|discuss|short|non-dev [--hours <N>] [--tab <tabId> | --url <url>] [--window new|current|<windowId>] [--bounds x,y,w,h] (--text "<message>" | --text-file <path>) [--auto-continue] [--continue-prompt "<prompt>"] [--wait] [--timeout 180]
  node bridge/cli.mjs archive-close --tab <tabId> [--reason "<text>"] [--force] [--force-dot]
  node bridge/cli.mjs close [--tab <tabId>] [--window <windowId>] [--force-dot]

Provider behavior:
  Existing --tab targets are detected automatically; new tabs default to ChatGPT.
  Gemini: use --provider gemini for a new tab and --model with a visible model name.
  Gemini supports --effort low|medium|high (or 低/中/高) via「思考等级」submenu; without --page-mode, its current mode is preserved.
  --page-mode work / set-mode --mode work selects Gemini's 任务 mode where available.
  Gemini --auto-continue enables its existing global switch and fixed continue prompt;
  --continue-prompt is supported only for ChatGPT.`);
    return;
  }

  const config = loadConfig();
  const requestedProvider = typeof args.provider === 'string' ? args.provider.toLowerCase() : undefined;
  if (args.provider !== undefined && !['chatgpt', 'gemini'].includes(requestedProvider)) {
    throw new Error('--provider must be chatgpt or gemini');
  }

  if (sub === 'health') {
    const data = await api(config, 'GET', '/health');
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'list') {
    const data = await cmd(config, 'list_tabs', {
      fast: Boolean(args.fast),
      all: Boolean(args.all),
      provider: requestedProvider,
    }, 30_000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'open') {
    let bounds;
    if (typeof args.bounds === 'string') {
      const [left, top, width, height] = args.bounds.split(',').map(Number);
      if ([left, top, width, height].every(Number.isFinite)) {
        bounds = { left, top, width, height };
      }
    }
    const timeoutSec = num(args.timeout) || 45;
    const openPageMode = args['work-mode'] ? 'work' : (typeof args['page-mode'] === 'string' ? args['page-mode'].toLowerCase() : undefined);
    const data = await cmd(config, 'open_tab', {
      provider: requestedProvider,
      pageMode: openPageMode,
      ensureChatMode: openPageMode === 'work' ? false : undefined,
      url: typeof args.url === 'string' ? args.url : requestedProvider === 'gemini' ? 'https://gemini.google.com/app' : 'https://chatgpt.com/',
      window: num(args.window) ?? args.window ?? 'new',
      bounds,
      wait: Boolean(args.wait),
      timeoutMs: timeoutSec * 1000,
    }, (timeoutSec + 10) * 1000);
    printResult(data);
    return;
  }

  if (sub === 'inspect') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const data = await cmd(config, 'inspect_tab', {
      tabId,
      last: num(args.last) ?? 3,
      openMenu: Boolean(args['open-menu']),
    }, 30_000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'set-effort') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    if (typeof args.effort !== 'string') throw new Error('--effort low|medium|high|max (or 低/中/高 for Gemini) is required');
    const data = await cmd(config, 'set_effort', {
      tabId,
      effort: args.effort,
    }, 30_000);
    printResult(data);
    return;
  }

  if (sub === 'set-model') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    if (typeof args.model !== 'string') throw new Error('--model <name> is required');
    const data = await cmd(config, 'set_model', {
      tabId,
      model: args.model,
    }, 30_000);
    printResult(data);
    return;
  }

  if (sub === 'set-mode') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const mode = typeof args.mode === 'string' ? args.mode.toLowerCase() : '';
    if (!['chat', 'work'].includes(mode)) throw new Error('--mode chat|work is required');
    const data = await cmd(config, 'set_mode', { tabId, mode }, 30_000);
    printResult(data);
    return;
  }

  if (sub === 'send') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    let text = typeof args.text === 'string' ? args.text : '';
    if (typeof args['text-file'] === 'string') {
      text = fs.readFileSync(args['text-file'], 'utf8');
    }
    if (!text.trim()) throw new Error('--text or --text-file is required');
    const timeoutSec = num(args.timeout) || 180;
    const sendPageMode = args['work-mode'] ? 'work' : (typeof args['page-mode'] === 'string' ? args['page-mode'].toLowerCase() : undefined);
    const data = await cmd(config, 'send_message', {
      tabId,
      provider: requestedProvider,
      text,
      effort: typeof args.effort === 'string' ? args.effort : undefined,
      model: typeof args.model === 'string' ? args.model : undefined,
      pageMode: sendPageMode,
      ensureChatMode: sendPageMode === 'work' ? false : undefined,
      appendRule: Boolean(args['append-rule']),
      wait: Boolean(args.wait),
      timeoutMs: timeoutSec * 1000,
    }, (timeoutSec + 20) * 1000);
    printResult(data);
    return;
  }

  if (sub === 'read') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const sinceMessageId = typeof args.since === 'string' ? args.since : undefined;
    const data = await cmd(config, 'read_messages', {
      tabId,
      last: num(args.last) ?? (sinceMessageId ? 50 : 3),
      sinceMessageId,
    }, 30_000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'dot-ensure') {
    if (typeof args.url !== 'string' || !args.url.trim()) throw new Error('--url <dotUrl> is required');
    let bounds;
    if (typeof args.bounds === 'string') {
      const [left, top, width, height] = args.bounds.split(',').map(Number);
      if ([left, top, width, height].every(Number.isFinite)) {
        bounds = { left, top, width, height };
      }
    }
    const timeoutSec = num(args.timeout) || 45;
    const data = await cmd(config, 'dot_ensure', {
      url: args.url.trim(),
      window: args.window || 'new',
      bounds,
      wait: args['no-wait'] ? false : true,
      timeoutMs: timeoutSec * 1000,
    }, (timeoutSec + 10) * 1000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'dot-poll') {
    const tabId = num(args.tab);
    const url = typeof args.url === 'string' ? args.url.trim() : undefined;
    if (!tabId && !url) throw new Error('--tab <tabId> or --url <dotUrl> is required');
    const sinceMessageId = typeof args.since === 'string' ? args.since : undefined;
    const data = await cmd(config, 'dot_poll', {
      ...(tabId ? { tabId } : { url }),
      sinceMessageId,
      last: num(args.last) ?? (sinceMessageId ? 50 : 10),
    }, 30_000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'dot-send') {
    const tabId = num(args.tab);
    const url = typeof args.url === 'string' ? args.url.trim() : undefined;
    if (!tabId && !url) throw new Error('--tab <tabId> or --url <dotUrl> is required');
    let text = typeof args.text === 'string' ? args.text : '';
    if (typeof args['text-file'] === 'string') {
      text = fs.readFileSync(args['text-file'], 'utf8');
    }
    if (!text.trim()) throw new Error('--text or --text-file is required');
    const timeoutSec = num(args.timeout) || 60;
    const data = await cmd(config, 'dot_send', {
      ...(tabId ? { tabId } : { url }),
      text,
    }, (timeoutSec + 15) * 1000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'wait') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const timeoutSec = num(args.timeout) || 180;
    const data = await cmd(config, 'wait_reply', {
      tabId,
      minAssistantTurns: num(args['min-assistant-turns']),
      timeoutMs: timeoutSec * 1000,
    }, (timeoutSec + 20) * 1000);
    printResult(data);
    return;
  }

  if (sub === 'stop') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const data = await cmd(config, 'stop_generation', { tabId }, 15_000);
    printResult(data);
    return;
  }

  if (sub === 'retry') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const data = await cmd(config, 'retry_tab', { tabId }, 15_000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'send-draft') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const data = await cmd(config, 'send_draft', { tabId }, 30_000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'helper') {
    const data = await cmd(config, 'helper_control', {
      action: typeof args.action === 'string' ? args.action : 'status',
      windowId: num(args.window),
      tabId: num(args.tab),
      prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
    }, 30_000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'dispatch') {
    let tabId = num(args.tab);
    let windowId = num(args.window);
    let provider = requestedProvider;
    const requestedUrl = typeof args.url === 'string' ? args.url.trim() : undefined;
    if (tabId && requestedUrl) throw new Error('Use either --tab or --url for dispatch');
    if (tabId) {
      const listing = await cmd(config, 'list_tabs', { fast: true }, 30_000);
      const target = listing.tabs.find(tab => tab.tabId === tabId);
      if (!target) throw new Error(`SUPPORTED_TAB_NOT_FOUND: no ChatGPT or Gemini tab ${tabId}`);
      const actualProvider = providerFromUrl(target.url);
      if (provider && provider !== actualProvider) throw new Error('PROVIDER_MISMATCH: tab does not match --provider');
      provider = actualProvider;
      windowId = target.windowId;
    } else {
      const urlProvider = requestedUrl ? providerFromUrl(requestedUrl) : null;
      if (requestedUrl && !urlProvider) throw new Error('--url must be an HTTPS ChatGPT or Gemini page');
      if (provider && urlProvider && provider !== urlProvider) throw new Error('PROVIDER_MISMATCH: URL does not match --provider');
      provider = provider || urlProvider || 'chatgpt';
    }
    const tier = String(args.tier || '').toLowerCase();
    const kind = String(args.kind || 'dev').toLowerCase();
    const hours = num(args.hours);
    const tierMap = { pro: 'pro', xhigh: 'max', max: 'max', high: 'high', medium: 'medium', low: 'low' };
    const effort = provider === 'chatgpt' ? tierMap[tier] : undefined;
    if (provider === 'chatgpt' && !effort) throw new Error('--tier must be one of: pro, xhigh, high, medium, low');
    if (provider === 'gemini' && (args.tier !== undefined || args.effort !== undefined)) {
      throw new Error('Gemini uses --model with a visible model name; GPT --tier/--effort is not supported');
    }
    if (provider === 'gemini' && args['continue-prompt'] !== undefined) {
      throw new Error('Gemini auto-continue uses its existing fixed prompt; --continue-prompt is supported only for ChatGPT');
    }

    // Hard routing policy enforcement (user-approved 2026-12-02)
    if (effort === 'pro') {
      if (kind === 'discuss') {
        throw new Error('POLICY_BLOCKED: Pro 档禁止用于讨论问题，请改用 xhigh');
      }
      if (!['full-audit', 'long-marathon'].includes(kind)) {
        throw new Error('POLICY_BLOCKED: Pro 档仅允许用于 full-audit（全系统全仓审查）或 long-marathon（提前安排好的 6-20h 超长清单任务），常规开发请改用 xhigh');
      }
      if (kind === 'long-marathon' && hours !== undefined && hours < 6) {
        throw new Error(`POLICY_BLOCKED: 预计时长 ${hours}h < 6h，禁止走 Pro 档，请改用 xhigh 并开启持续运行`);
      }
    }
    const pageMode = args['work-mode'] ? 'work' : (typeof args['page-mode'] === 'string' ? args['page-mode'].toLowerCase() : undefined);
    const modelArg = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
    if ((effort === 'low' || effort === 'medium') && !['non-dev'].includes(kind) && !modelArg && pageMode !== 'work') {
      throw new Error(`POLICY_BLOCKED: ${tier} 档仅用于非开发任务（--kind non-dev），或显式指定 --model / --page-mode work`);
    }

    let text = typeof args.text === 'string' ? args.text : '';
    if (typeof args['text-file'] === 'string') {
      text = fs.readFileSync(args['text-file'], 'utf8');
    }
    if (!text.trim()) throw new Error('--text or --text-file is required');

    let opened = null;
    if (!tabId) {
      let bounds;
      if (typeof args.bounds === 'string') {
        const [left, top, width, height] = args.bounds.split(',').map(Number);
        if ([left, top, width, height].every(Number.isFinite)) {
          bounds = { left, top, width, height };
        }
      }
      opened = await cmd(config, 'open_tab', {
        provider,
        url: requestedUrl || (provider === 'gemini' ? 'https://gemini.google.com/app' : 'https://chatgpt.com/'),
        window: num(args.window) ?? args.window ?? 'new',
        bounds,
        wait: true,
        pageMode,
        ensureChatMode: pageMode === 'work' ? false : undefined,
        timeoutMs: 45_000,
      }, 55_000);
      if (opened.ok === false) {
        printResult({ ok: false, provider, opened, error: opened.modeResult?.error || opened.state?.error || 'New AI tab is not ready; dispatch aborted' });
        return;
      }
      tabId = opened.tabId;
      windowId = opened.windowId;
    }

    const timeoutSec = num(args.timeout) || 180;
    const result = await cmd(config, 'send_message', {
      tabId,
      provider,
      text,
      effort,
      model: modelArg,
      pageMode,
      ensureChatMode: pageMode === 'work' ? false : undefined,
      appendRule: Boolean(args['append-rule']),
      wait: Boolean(args.wait),
      timeoutMs: timeoutSec * 1000,
    }, (timeoutSec + 20) * 1000);

    // Optional: enable AI 辅助 auto-continue heartbeat on this window (recommended for xhigh <= 6h tasks)
    let helperResult = null;
    if (args['auto-continue'] && result?.ok !== false) {
      helperResult = await cmd(config, 'helper_control', {
        action: provider === 'gemini' ? 'gemini-enable' : 'enable',
        ...(provider === 'chatgpt' ? (windowId ? { windowId } : { tabId }) : {}),
        ...(typeof args['continue-prompt'] === 'string' ? { prompt: args['continue-prompt'] } : {}),
      }, 15_000);
    }

    printResult({
      ok: result?.ok !== false,
      provider,
      policy: { tier: tier || null, effort: effort || null, kind, hours: hours ?? null, model: modelArg || result?.model || '当前模型', pageMode: pageMode || result?.pageMode || (provider === 'chatgpt' ? 'chat' : null), autoContinue: Boolean(args['auto-continue']) },
      windowId: windowId ?? null,
      tabId,
      opened,
      result,
      helperResult,
    });
    return;
  }

  if (sub === 'archive-close') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const snapshot = await cmd(config, 'read_messages', { tabId, last: 2 }, 30_000);
    if ((snapshot?.isDot || /\/dots\//.test(snapshot?.url || '')) && !args['force-dot']) {
      throw new Error(`REFUSE_CLOSE_DOT: tab ${tabId} ("${snapshot.title}") is a persistent Dot tab. Pass --force-dot to override.`);
    }
    if (snapshot?.generating && !args.force) {
      throw new Error(`REFUSE_CLOSE_GENERATING: tab ${tabId} ("${snapshot.title}") is still generating. Pass --force to override.`);
    }
    const lastAssistant = (snapshot?.messages || []).filter(m => m.role === 'assistant').at(-1)?.text || '';
    const record = {
      closedAt: new Date().toISOString(),
      reason: typeof args.reason === 'string' ? args.reason : 'completed',
      windowId: snapshot?.windowId ?? null,
      tabId,
      title: snapshot?.title ?? '',
      url: snapshot?.url ?? '',
      conversationId: snapshot?.conversationId ?? null,
      reasoningEffort: snapshot?.reasoningEffort ?? null,
      userTurns: snapshot?.userTurns ?? 0,
      assistantTurns: snapshot?.assistantTurns ?? 0,
      lastAssistantReply: lastAssistant.slice(0, 4000),
    };
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(ARCHIVE_LOG, JSON.stringify(record) + '\n', { mode: 0o600 });
    if (snapshot?.windowId && providerFromUrl(snapshot.url) !== 'gemini') {
      await cmd(config, 'helper_control', { action: 'disable', windowId: snapshot.windowId }, 15_000).catch(() => {});
    }
    const closed = await cmd(config, 'close_target', { tabId, forceDot: Boolean(args['force-dot']) }, 15_000);
    console.log(JSON.stringify({ ok: true, archivedTo: ARCHIVE_LOG, record, closed }, null, 2));
    return;
  }

  if (sub === 'close') {
    const data = await cmd(config, 'close_target', {
      tabId: num(args.tab),
      windowId: num(args.window),
      forceDot: Boolean(args['force-dot']),
    }, 15_000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${sub}`);
}

main().catch(err => {
  console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  process.exit(1);
});
