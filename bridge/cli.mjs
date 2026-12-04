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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sub = args._[0] || 'help';
  if (sub === 'help' || args.help) {
    console.log(`AI 辅助 Chrome Global Bridge CLI
Usage:
  node bridge/cli.mjs health
  node bridge/cli.mjs list [--fast] [--all]
  node bridge/cli.mjs open [--url https://chatgpt.com/] [--window new|current|<windowId>] [--bounds x,y,w,h] [--wait] [--timeout 30]
  node bridge/cli.mjs inspect --tab <tabId> [--last 5] [--open-menu]
  node bridge/cli.mjs set-effort --tab <tabId> --effort low|medium|high|max
  node bridge/cli.mjs set-model --tab <tabId> --model <name>
  node bridge/cli.mjs send --tab <tabId> --text "<message>" [--effort low|medium|high|max] [--model <name>] [--append-rule] [--wait] [--timeout 120]
  node bridge/cli.mjs read --tab <tabId> [--last 3]
  node bridge/cli.mjs wait --tab <tabId> [--timeout 120] [--min-assistant-turns N]
  node bridge/cli.mjs stop --tab <tabId>
  node bridge/cli.mjs helper --action status|enable|disable|pause|resume|check|reload [--window <windowId>] [--tab <tabId>] [--prompt "<continue prompt>"]
  node bridge/cli.mjs dispatch --tier pro|xhigh|high|medium|low --kind full-audit|long-marathon|dev|discuss|short|non-dev [--hours <N>] [--tab <tabId> | --bounds x,y,w,h] --text "<message>" [--auto-continue] [--continue-prompt "<prompt>"] [--wait] [--timeout 180]
  node bridge/cli.mjs archive-close --tab <tabId> [--reason "<text>"] [--force]
  node bridge/cli.mjs close [--tab <tabId>] [--window <windowId>]`);
    return;
  }

  const config = loadConfig();

  if (sub === 'health') {
    const data = await api(config, 'GET', '/health');
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'list') {
    const data = await cmd(config, 'list_tabs', {
      fast: Boolean(args.fast),
      all: Boolean(args.all),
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
    const data = await cmd(config, 'open_tab', {
      url: typeof args.url === 'string' ? args.url : 'https://chatgpt.com/',
      window: args.window || 'new',
      bounds,
      wait: Boolean(args.wait),
      timeoutMs: timeoutSec * 1000,
    }, (timeoutSec + 10) * 1000);
    console.log(JSON.stringify(data, null, 2));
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
    if (typeof args.effort !== 'string') throw new Error('--effort low|medium|high|max is required');
    const data = await cmd(config, 'set_effort', {
      tabId,
      effort: args.effort,
    }, 30_000);
    console.log(JSON.stringify(data, null, 2));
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
    console.log(JSON.stringify(data, null, 2));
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
    const data = await cmd(config, 'send_message', {
      tabId,
      text,
      effort: typeof args.effort === 'string' ? args.effort : undefined,
      model: typeof args.model === 'string' ? args.model : undefined,
      appendRule: Boolean(args['append-rule']),
      wait: Boolean(args.wait),
      timeoutMs: timeoutSec * 1000,
    }, (timeoutSec + 20) * 1000);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'read') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const data = await cmd(config, 'read_messages', {
      tabId,
      last: num(args.last) ?? 3,
    }, 30_000);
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
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === 'stop') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const data = await cmd(config, 'stop_generation', { tabId }, 15_000);
    console.log(JSON.stringify(data, null, 2));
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
    const tier = String(args.tier || '').toLowerCase();
    const kind = String(args.kind || 'dev').toLowerCase();
    const hours = num(args.hours);
    const tierMap = { pro: 'pro', xhigh: 'max', max: 'max', high: 'high', medium: 'medium', low: 'low' };
    const effort = tierMap[tier];
    if (!effort) throw new Error('--tier must be one of: pro, xhigh, high, medium, low');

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
    if ((effort === 'low' || effort === 'medium') && !['non-dev'].includes(kind)) {
      throw new Error(`POLICY_BLOCKED: ${tier} 档仅用于非开发任务（--kind non-dev），短开发任务请用 high，常规开发请用 xhigh`);
    }

    let text = typeof args.text === 'string' ? args.text : '';
    if (typeof args['text-file'] === 'string') {
      text = fs.readFileSync(args['text-file'], 'utf8');
    }
    if (!text.trim()) throw new Error('--text or --text-file is required');

    let tabId = num(args.tab);
    let windowId = num(args.window);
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
        url: 'https://chatgpt.com/',
        window: 'new',
        bounds,
        wait: true,
        timeoutMs: 45_000,
      }, 55_000);
      tabId = opened.tabId;
      windowId = opened.windowId;
    }

    // Model stays on ChatGPT default 「最新」; only switch effort tier
    const timeoutSec = num(args.timeout) || 180;
    const result = await cmd(config, 'send_message', {
      tabId,
      text,
      effort,
      appendRule: Boolean(args['append-rule']),
      wait: Boolean(args.wait),
      timeoutMs: timeoutSec * 1000,
    }, (timeoutSec + 20) * 1000);

    // Optional: enable AI 辅助 auto-continue heartbeat on this window (recommended for xhigh <= 6h tasks)
    let helperResult = null;
    if (args['auto-continue']) {
      helperResult = await cmd(config, 'helper_control', {
        action: 'enable',
        ...(windowId ? { windowId } : { tabId }),
        ...(typeof args['continue-prompt'] === 'string' ? { prompt: args['continue-prompt'] } : {}),
      }, 15_000);
    }

    console.log(JSON.stringify({
      ok: result?.ok !== false,
      policy: { tier, effort, kind, hours: hours ?? null, model: '最新(默认)', autoContinue: Boolean(args['auto-continue']) },
      windowId: windowId ?? null,
      tabId,
      opened,
      result,
      helperResult,
    }, null, 2));
    return;
  }

  if (sub === 'archive-close') {
    const tabId = num(args.tab);
    if (!tabId) throw new Error('--tab <tabId> is required');
    const snapshot = await cmd(config, 'read_messages', { tabId, last: 2 }, 30_000);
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
    if (snapshot?.windowId) {
      await cmd(config, 'helper_control', { action: 'disable', windowId: snapshot.windowId }, 15_000).catch(() => {});
    }
    const closed = await cmd(config, 'close_target', { tabId }, 15_000);
    console.log(JSON.stringify({ ok: true, archivedTo: ARCHIVE_LOG, record, closed }, null, 2));
    return;
  }

  if (sub === 'close') {
    const data = await cmd(config, 'close_target', {
      tabId: num(args.tab),
      windowId: num(args.window),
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
