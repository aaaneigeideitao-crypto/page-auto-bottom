#!/usr/bin/env node
'use strict';

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(EXT_ROOT, 'bridge-config.json');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = Number(process.env.AIH_BRIDGE_PORT || 18765);
const POLL_HOLD_MS = 20_000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

function loadOrCreateConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      parsed.host === DEFAULT_HOST &&
      Number.isInteger(parsed.port) &&
      typeof parsed.token === 'string' &&
      parsed.token.length >= 32
    ) {
      fs.chmodSync(CONFIG_PATH, 0o600);
      return parsed;
    }
  } catch {}
  const cfg = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    token: crypto.randomBytes(32).toString('hex'),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(CONFIG_PATH, 0o600);
  return cfg;
}

const config = loadOrCreateConfig();
const tokenBuf = Buffer.from(config.token, 'utf8');
const startedAt = new Date().toISOString();

function tokenValid(headerVal) {
  if (typeof headerVal !== 'string') return false;
  const candidate = Buffer.from(headerVal, 'utf8');
  if (candidate.length !== tokenBuf.length) return false;
  return crypto.timingSafeEqual(candidate, tokenBuf);
}

function originAllowed(originHeader) {
  if (!originHeader) return true; // Local CLI / curl without Origin
  return /^chrome-extension:\/\/[a-p]{32}$/i.test(String(originHeader).trim());
}

function sendJson(res, status, payload, originHeader) {
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  };
  if (originHeader && originAllowed(originHeader)) {
    headers['Access-Control-Allow-Origin'] = originHeader;
    headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Bridge-Token';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
  }
  res.writeHead(status, headers);
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

// Extension state & command queue
let extState = {
  extensionId: null,
  extensionVersion: null,
  lastPollAt: 0,
  lastResultAt: 0,
};

const queuedCommands = []; // [{ id, action, params, enqueuedAt }]
const inflight = new Map(); // id -> { resolve, reject, timer, action, startedAt }
let activePoller = null; // { res, timer, origin }

function flushPoller() {
  if (!activePoller || queuedCommands.length === 0) return;
  const poller = activePoller;
  activePoller = null;
  clearTimeout(poller.timer);
  const batch = queuedCommands.splice(0, queuedCommands.length);
  sendJson(poller.res, 200, { ok: true, commands: batch }, poller.origin);
}

function isExtensionOnline() {
  return Boolean(activePoller) || (Date.now() - extState.lastPollAt < 35_000);
}

function dispatchToExtension(action, params = {}, timeoutMs = 60_000) {
  const effectiveTimeout = Math.max(2_000, Math.min(600_000, Number(timeoutMs) || 60_000));
  if (params.deadline != null && (!Number.isFinite(params.deadline) || params.deadline <= 0)) {
    throw new Error('INVALID_DEADLINE: deadline must be an absolute timestamp');
  }
  return new Promise((resolve, reject) => {
    if (!isExtensionOnline()) {
      reject(new Error('Chrome extension is not connected to bridge. Please reload "AI 辅助" in chrome://extensions/.'));
      return;
    }
    const id = crypto.randomUUID();
    const enqueuedAt = Date.now();
    // The extension must stop before the HTTP waiter expires, including queue time.
    const deadline = Math.min(params.deadline ?? Infinity, enqueuedAt + effectiveTimeout - Math.min(1000, Math.floor(effectiveTimeout / 10)));
    const timer = setTimeout(() => {
      inflight.delete(id);
      const idx = queuedCommands.findIndex(c => c.id === id);
      if (idx >= 0) queuedCommands.splice(idx, 1);
      reject(new Error(`Bridge command "${action}" timed out after ${effectiveTimeout}ms`));
    }, effectiveTimeout);
    inflight.set(id, { resolve, reject, timer, action, startedAt: enqueuedAt });
    queuedCommands.push({ id, action, params: { ...params, deadline }, enqueuedAt });
    flushPoller();
  });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  if (!originAllowed(origin)) {
    sendJson(res, 403, { ok: false, error: 'Forbidden origin' }, '');
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Content-Type, X-Bridge-Token',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Max-Age': '600',
    });
    res.end();
    return;
  }

  if (!tokenValid(req.headers['x-bridge-token'])) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized bridge token' }, origin);
    return;
  }

  const url = new URL(req.url || '/', `http://${config.host}:${config.port}`);

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        bridgePid: process.pid,
        startedAt,
        host: config.host,
        port: config.port,
        extensionConnected: isExtensionOnline(),
        pollActive: Boolean(activePoller),
        extensionId: extState.extensionId,
        extensionVersion: extState.extensionVersion,
        lastPollAgeMs: extState.lastPollAt ? Date.now() - extState.lastPollAt : null,
        queuedCount: queuedCommands.length,
        inflightCount: inflight.size,
      }, origin);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/ext/poll') {
      const extId = url.searchParams.get('extId');
      const extVer = url.searchParams.get('version');
      if (extId) extState.extensionId = extId;
      if (extVer) extState.extensionVersion = extVer;
      extState.lastPollAt = Date.now();

      // Supersede any stale poller
      if (activePoller) {
        const stale = activePoller;
        activePoller = null;
        clearTimeout(stale.timer);
        sendJson(stale.res, 200, { ok: true, commands: [], superseded: true }, stale.origin);
      }

      if (queuedCommands.length > 0) {
        const batch = queuedCommands.splice(0, queuedCommands.length);
        sendJson(res, 200, { ok: true, commands: batch }, origin);
        return;
      }

      const timer = setTimeout(() => {
        if (activePoller && activePoller.res === res) {
          activePoller = null;
          extState.lastPollAt = Date.now();
          sendJson(res, 200, { ok: true, commands: [] }, origin);
        }
      }, POLL_HOLD_MS);

      activePoller = { res, timer, origin };
      req.on('close', () => {
        if (activePoller && activePoller.res === res) {
          clearTimeout(activePoller.timer);
          activePoller = null;
        }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/ext/result') {
      const body = await readJsonBody(req);
      extState.lastResultAt = Date.now();
      extState.lastPollAt = Date.now();
      const entry = inflight.get(body.id);
      if (entry) {
        clearTimeout(entry.timer);
        inflight.delete(body.id);
        if (body.ok) entry.resolve(body.data);
        else entry.reject(new Error(body.error || 'Extension command failed'));
      }
      sendJson(res, 200, { ok: true }, origin);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/cmd') {
      const body = await readJsonBody(req);
      if (typeof body.action !== 'string' || !body.action.trim()) {
        sendJson(res, 400, { ok: false, error: 'Missing action' }, origin);
        return;
      }
      const data = await dispatchToExtension(body.action.trim(), body.params || {}, body.timeoutMs);
      sendJson(res, 200, { ok: true, data }, origin);
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' }, origin);
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || String(err) }, origin);
  }
});

server.listen(config.port, config.host, () => {
  console.log(`[ai-helper-bridge] listening on http://${config.host}:${config.port} (pid=${process.pid})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (activePoller) {
      clearTimeout(activePoller.timer);
      try { activePoller.res.end(); } catch {}
      activePoller = null;
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
