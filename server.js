'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { DshCollector } = require('./lib/dsh');
const { AgyCollector } = require('./lib/agy');
const { CodexCollector, CodexQuota } = require('./lib/codex');
const { GeminiWebQuota } = require('./lib/gemini');
const { DeepSeekBalance } = require('./lib/deepseek');
const { normalizePricing } = require('./lib/pricing');
const { resolvePath, clamp } = require('./lib/util');

const ROOT = __dirname;
const ORCA_APPDATA = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'orca'
);

// 采集后端常驻，插件 reload 不会重启它。源码变化时主动退出，
// 让 worker 的健康检查失败后拉起新版本，避免面板一直连着旧进程。
const SOURCE_FILES = [__filename];
try {
  for (const name of fs.readdirSync(path.join(ROOT, 'lib'))) {
    if (name.endsWith('.js')) SOURCE_FILES.push(path.join(ROOT, 'lib', name));
  }
} catch {
  // lib 目录缺失时只监听 server.js。
}
function sourceStamp() {
  let latest = 0;
  for (const file of SOURCE_FILES) {
    try {
      latest = Math.max(latest, fs.statSync(file).mtimeMs);
    } catch {
      // 单个文件暂时不可读时忽略。
    }
  }
  return latest;
}
const BOOT_STAMP = sourceStamp();

const USER_HOME = os.homedir();
const DSH_HOME_DEFAULT = process.env.DSH_HOME || path.join(USER_HOME, '.dsh');

function readConfig() {
  const defaults = {
    port: 8787,
    pollMs: 1000,
    dsh: {
      home: DSH_HOME_DEFAULT,
      zstdPath: process.env.ZSTD_PATH || 'zstd',
      maxBufferMb: 64
    },
    agy: {
      home: path.join(USER_HOME, '.gemini', 'antigravity-cli'),
      orcaSessionsDir: path.join(ORCA_APPDATA, 'agy-sessions'),
      command: process.env.AGY_COMMAND || 'agy',
      quotaRefreshMs: 30000,
      historyDays: 7
    },
    codex: {
      home: path.join(USER_HOME, '.codex'),
      orcaAppData: ORCA_APPDATA,
      orcaAccountsDir: path.join(ORCA_APPDATA, 'codex-accounts'),
      historyDays: 7,
      quotaRefreshMs: 60000,
      usageUrl: 'https://chatgpt.com/backend-api/wham/usage'
    },
    deepseek: {
      credentialsPath: path.join(DSH_HOME_DEFAULT, '.credentials.yaml'),
      balanceRefreshMs: 60000,
      apiBase: 'https://api.deepseek.com',
      historyPath: path.join(ROOT, 'data', 'deepseek-balance.json')
    },
    geminiWeb: {
      cdpUrl: process.env.GEMINI_WEB_CDP || 'http://127.0.0.1:9222',
      usageUrl: 'https://gemini.google.com/usage',
      refreshMs: 300000
    },
    pricing: {
      currency: 'CNY',
      offPeakMultiplier: 0.5,
      peakHours: [[9, 12], [14, 18]],
      holidays: [],
      models: {
        'deepseek-flash': { cacheHit: 0.04, cacheMiss: 2, output: 8 },
        'deepseek-v4-pro': { cacheHit: 0.30, cacheMiss: 9, output: 27 }
      }
    }
  };
  let fileConfig = {};
  const configPath = path.join(ROOT, 'config.json');
  try {
    fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    console.warn(`[config] 读取 ${configPath} 失败，使用内置默认值：${error.message}`);
  }
  const raw = {
    ...defaults,
    ...fileConfig,
    dsh: { ...defaults.dsh, ...(fileConfig.dsh || {}) },
    agy: { ...defaults.agy, ...(fileConfig.agy || {}) },
    codex: { ...defaults.codex, ...(fileConfig.codex || {}) },
    deepseek: { ...defaults.deepseek, ...(fileConfig.deepseek || {}) },
    geminiWeb: { ...defaults.geminiWeb, ...(fileConfig.geminiWeb || {}) },
    pricing: { ...defaults.pricing, ...(fileConfig.pricing || {}) }
  };
  const dshHome = resolvePath(raw.dsh.home, defaults.dsh.home);
  return {
    ...raw,
    port: clamp(Number(process.env.PORT || raw.port) || 8787, 1, 65535),
    pollMs: clamp(Number(raw.pollMs) || 1000, 500, 30000),
    dsh: {
      ...raw.dsh,
      home: dshHome,
      maxBufferMb: clamp(Number(raw.dsh.maxBufferMb) || 64, 4, 512)
    },
    agy: {
      ...raw.agy,
      home: resolvePath(raw.agy.home, defaults.agy.home),
      orcaSessionsDir: resolvePath(raw.agy.orcaSessionsDir, defaults.agy.orcaSessionsDir),
      quotaRefreshMs: clamp(Number(raw.agy.quotaRefreshMs) || 30000, 5000, 300000),
      historyDays: 7
    },
    codex: {
      ...raw.codex,
      home: resolvePath(raw.codex.home, defaults.codex.home),
      orcaAppData: resolvePath(raw.codex.orcaAppData, defaults.codex.orcaAppData),
      orcaAccountsDir: resolvePath(raw.codex.orcaAccountsDir, defaults.codex.orcaAccountsDir),
      historyDays: 7,
      quotaRefreshMs: clamp(Number(raw.codex.quotaRefreshMs) || 60000, 15000, 600000),
      usageUrl: raw.codex.usageUrl || defaults.codex.usageUrl
    },
    deepseek: {
      ...raw.deepseek,
      credentialsPath: resolvePath(raw.deepseek.credentialsPath, path.join(dshHome, '.credentials.yaml')),
      historyPath: resolvePath(raw.deepseek.historyPath, defaults.deepseek.historyPath),
      balanceRefreshMs: clamp(Number(raw.deepseek.balanceRefreshMs) || 60000, 15000, 600000)
    },
    geminiWeb: {
      ...raw.geminiWeb,
      cdpUrl: String(raw.geminiWeb.cdpUrl || defaults.geminiWeb.cdpUrl),
      usageUrl: raw.geminiWeb.usageUrl || defaults.geminiWeb.usageUrl,
      refreshMs: clamp(Number(raw.geminiWeb.refreshMs) || 300000, 60000, 1800000)
    },
    pricing: normalizePricing(raw.pricing)
  };
}

const config = readConfig();
const pricing = config.pricing;
const dsh = new DshCollector(config.dsh, pricing);
const agy = new AgyCollector(config.agy, pricing);
const codex = new CodexCollector(config.codex);
const codexQuota = new CodexQuota(config.codex);
const geminiWeb = new GeminiWebQuota(config.geminiWeb);
const balance = new DeepSeekBalance(config.deepseek);

function mergeDaily(dsDaily, agyDaily, codexDaily) {
  const empty = (date) => ({
    date,
    dsTokens: 0,
    dsCostCny: 0,
    dsSteps: 0,
    agyTokens: 0,
    agyRequests: 0,
    codexTokens: 0,
    codexRequests: 0
  });
  const map = new Map();
  for (const item of dsDaily || []) {
    map.set(item.date, {
      ...empty(item.date),
      dsTokens: item.tokens || 0,
      dsCostCny: item.costCny || 0,
      dsSteps: item.steps || 0
    });
  }
  for (const item of agyDaily || []) {
    if (!map.has(item.date)) map.set(item.date, empty(item.date));
    const bucket = map.get(item.date);
    bucket.agyTokens = item.tokens || 0;
    bucket.agyRequests = item.requests || item.steps || 0;
  }
  for (const item of codexDaily || []) {
    if (!map.has(item.date)) map.set(item.date, empty(item.date));
    const bucket = map.get(item.date);
    bucket.codexTokens = item.tokens || 0;
    bucket.codexRequests = item.steps || 0;
  }
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function buildSnapshot() {
  const now = Date.now();
  const ds = dsh.collect(now);
  const agySnapshot = agy.collect(now);
  const codexSnapshot = codex.collect(now);
  if (codexQuota.ensure(codexSnapshot.home)) {
    void codexQuota.refresh(true);
  }
  const liveQuota = codexQuota.get();
  if (liveQuota) {
    codexSnapshot.quota = { ...liveQuota, stale: Boolean(codexQuota.getError()) };
    codexSnapshot.quotaSource = 'live';
  }
  codexSnapshot.quotaError = codexQuota.getError();
  ds.balance = balance.get();

  const timeline = [...ds.recent, ...agySnapshot.recent, ...codexSnapshot.recent]
    .sort((a, b) => b.time - a.time)
    .slice(0, 24);

  return {
    generatedAt: now,
    serverTime: new Date(now).toISOString(),
    timeZone: 'Asia/Shanghai',
    version: '1.4.0',
    ds,
    agy: agySnapshot,
    codex: codexSnapshot,
    geminiWeb: geminiWeb.get(),
    geminiWebError: geminiWeb.getError(),
    timeline,
    daily: mergeDaily(ds.daily, agySnapshot.daily, codexSnapshot.daily),
    status: {
      ds: ds.status,
      agy: agySnapshot.status,
      codex: codexSnapshot.status,
      balance: balance.get()
    },
    meta: {
      dshHome: config.dsh.home,
      agyHome: config.agy.home,
      codexHome: config.codex.home,
      credentialsPath: config.deepseek.credentialsPath,
      zstdPath: dsh.zstdPath,
      pollMs: config.pollMs,
      quotaRefreshMs: config.agy.quotaRefreshMs,
      balanceRefreshMs: config.deepseek.balanceRefreshMs,
      geminiWebCdp: config.geminiWeb.cdpUrl,
      pricing: {
        currency: pricing.currency,
        offPeakMultiplier: pricing.offPeakMultiplier,
        peakHours: pricing.peakHours,
        models: Object.keys(pricing.models)
      }
    }
  };
}

let latest = null;
let lastError = null;

function tick() {
  try {
    latest = buildSnapshot();
    lastError = null;
  } catch (error) {
    lastError = error;
    console.error('[collect]', error.stack || error.message);
  }
}

function publicStatus() {
  if (!lastError) return null;
  return { error: lastError.message, at: Date.now() };
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(data);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

  if (url.pathname === '/api/snapshot') {
    if (!latest) tick();
    sendJson(res, 200, latest || { error: '尚无数据' });
    return;
  }

  if (url.pathname === '/api/refresh') {
    balance.refresh(true);
    agy.refreshQuota();
    codexQuota.refresh(true);
    geminiWeb.refresh(true);
    tick();
    sendJson(res, 200, { ok: true, snapshot: latest });
    return;
  }

  if (url.pathname === '/api/health') {
    sendJson(res, 200, {
      ok: Boolean(latest),
      version: '1.4.0',
      pid: process.pid,
      error: publicStatus(),
      generatedAt: latest ? latest.generatedAt : null
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405); res.end('Method not allowed'); return;
  }

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Orca Pulse backend is running. Open the Pulse panel in Orca.\n');
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not found' });
});

setInterval(tick, config.pollMs);
setInterval(() => balance.refresh(), Math.min(config.deepseek.balanceRefreshMs, 60000));
setInterval(() => agy.refreshQuota(), config.agy.quotaRefreshMs);
setInterval(() => codexQuota.refresh(), config.codex.quotaRefreshMs);
setInterval(() => geminiWeb.refresh(), config.geminiWeb.refreshMs);
setInterval(() => {
  if (sourceStamp() === BOOT_STAMP) return;
  console.log('\n[server] 检测到后端代码更新，退出以便插件加载新版本…');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800).unref();
}, 5000).unref();

server.listen(config.port, '127.0.0.1', () => {
  console.log('');
  console.log('  Orca Pulse backend  ·  DS / AGY / Codex collector for the Orca plugin');
  console.log(`  API:  http://127.0.0.1:${config.port}`);
  console.log(`  DS:   ${config.dsh.home}`);
  console.log(`  AGY:  ${config.agy.home}`);
  console.log(`  Codex: ${config.codex.home}`);
  console.log(`  Gemini Web: ${config.geminiWeb.cdpUrl}`);
  console.log('  Ctrl+C 停止');
  console.log('');
  balance.refresh(true);
  agy.refreshQuota();
  geminiWeb.refresh(true);
  tick();
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${config.port} 已被占用。修改 config.json 的 port，或设置 PORT 环境变量。`);
  } else {
    console.error(error.stack || error.message);
  }
  process.exitCode = 1;
});

process.on('SIGINT', () => {
  console.log('\n停止 Orca Pulse');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
