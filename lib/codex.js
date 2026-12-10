'use strict';

const fs = require('fs');
const path = require('path');
const {
  asNumber,
  clamp,
  ratio,
  round,
  beijingDayKey,
  lastDayKeys
} = require('./util');

const ROLLOUT = /^rollout-.*\.jsonl$/i;

// Orca 用按账号隔离的 Codex home：<appdata>/orca/codex-accounts/<accountId>/home。
// 插件必须跟随当前账号，否则会读到 ~/.codex 里另一个（可能已停用的）登录。
function listOrcaHomes(config) {
  const dir = config.orcaAccountsDir;
  if (!dir) return [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const homes = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const home = path.join(dir, entry.name, 'home');
    if (fs.existsSync(path.join(home, 'sessions'))) homes.push(home);
  }
  return homes;
}

function resolveHomes(config) {
  const homes = [];
  const add = (home) => {
    if (home && !homes.includes(home) && fs.existsSync(home)) homes.push(home);
  };
  add(config.home);
  for (const home of listOrcaHomes(config)) add(home);
  return homes;
}

// Orca 把每个 pane 绑定到一个账号；只有一个账号时就是当前账号。
function paneAccountHome(config) {
  const appData = config.orcaAppData;
  if (!appData) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.join(appData, 'codex-pane-accounts.json'), 'utf8'));
  } catch {
    return null;
  }
  const ids = new Set();
  for (const pane of Object.values(data.panes || {})) {
    if (pane && typeof pane.accountId === 'string') ids.add(pane.accountId);
  }
  if (ids.size !== 1) return null;
  const [id] = ids;
  const home = path.join(config.orcaAccountsDir || '', id, 'home');
  return fs.existsSync(path.join(home, 'sessions')) ? home : null;
}

function walk(dir, depth = 0, out = [], seen = new Set()) {
  if (depth > 6 || !fs.existsSync(dir)) return out;
  let real = dir;
  try {
    real = fs.realpathSync(dir);
  } catch {
    // 目录不可解析时按原路径处理，交给 readdir 的失败分支。
  }
  if (seen.has(real)) return out;
  seen.add(real);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let isDirectory = entry.isDirectory();
    if (!isDirectory && entry.isSymbolicLink()) {
      // Orca 的账号 home 用 junction 共享 sessions，必须跟随。
      try {
        isDirectory = fs.statSync(full).isDirectory();
      } catch {
        isDirectory = false;
      }
    }
    if (isDirectory) {
      walk(full, depth + 1, out, seen);
    } else if (entry.isFile() && ROLLOUT.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function emptyUsage() {
  return {
    steps: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    total: 0
  };
}

function addUsage(target, item) {
  target.steps += 1;
  target.input += asNumber(item.input);
  target.cacheRead += asNumber(item.cacheRead);
  target.cacheWrite += asNumber(item.cacheWrite);
  target.output += asNumber(item.output);
  target.reasoning += asNumber(item.reasoning);
  target.total += asNumber(item.total);
}

function finishUsage(target) {
  return {
    ...target,
    cacheHitRate: ratio(target.cacheRead, target.input),
    prompt: target.input
  };
}

// Codex 的额度窗口会随计划变化：免费是 30 天滚动窗口，Plus/Pro 是
// 5 小时 + 每周两档。窗口时长以分钟表示，这里按最接近的已知窗口命名。
const KNOWN_WINDOWS = [
  { minutes: 300, label: '5 小时额度' },
  { minutes: 10080, label: '周额度' },
  { minutes: 43200, label: '30 天额度' }
];

function windowLabel(minutes) {
  const value = asNumber(minutes);
  if (!value) return '额度';
  let best = null;
  for (const known of KNOWN_WINDOWS) {
    const factor = value / known.minutes;
    if (factor < 0.6 || factor > 1.6) continue;
    const distance = Math.abs(Math.log(factor));
    if (!best || distance < best.distance) best = { label: known.label, distance };
  }
  if (best) return best.label;
  if (value < 60) return `${Math.round(value)} 分钟额度`;
  if (value < 1440) return `${Math.round(value / 60)} 小时额度`;
  if (value < 20160) return `${Math.round(value / 1440)} 天额度`;
  return `${Math.round(value / 43200)} 个月额度`;
}

// 统一 rollout 与实时接口两种来源的额度窗口格式。
// rollout: { used_percent, window_minutes, resets_at }
// live:    { used_percent, limit_window_seconds, reset_at / reset_after_seconds }
function quotaBucket(source, now, fallbackLabel) {
  if (!source) return null;
  const windowMinutes = asNumber(source.window_minutes)
    || Math.round(asNumber(source.limit_window_seconds) / 60);
  const usedPct = clamp(asNumber(source.used_percent), 0, 100);
  let resetAt = null;
  const absolute = asNumber(source.resets_at) || asNumber(source.reset_at);
  if (absolute > 0) {
    resetAt = absolute * 1000;
  } else {
    const after = asNumber(source.reset_after_seconds);
    if (after > 0) resetAt = now + after * 1000;
  }
  return {
    label: fallbackLabel || windowLabel(windowMinutes),
    windowMinutes,
    usedPct,
    remainingPct: Math.max(0, 100 - usedPct),
    resetAt,
    resetInSec: resetAt ? Math.max(0, Math.floor((resetAt - now) / 1000)) : null
  };
}

function emptyQuota(source, now, planType = null) {
  return {
    ok: false,
    error: '还没有额度快照',
    source,
    fetchedAt: now,
    planType,
    primary: null,
    secondary: null,
    windows: []
  };
}

function quotaFromRollout(rate, now) {
  if (!rate || !rate.primary) return emptyQuota('rollout', now, rate?.plan_type || null);
  const primary = quotaBucket(rate.primary, now);
  const secondary = quotaBucket(rate.secondary, now);
  return {
    ok: true,
    error: null,
    source: 'rollout',
    fetchedAt: now,
    planType: rate.plan_type || null,
    credits: rate.credits || null,
    rateLimitReached: rate.rate_limit_reached_type || null,
    primary,
    secondary,
    windows: [primary, secondary].filter(Boolean)
  };
}

function quotaFromUsage(payload, now) {
  if (!payload || typeof payload !== 'object') return emptyQuota('live', now);
  const limit = payload.rate_limit || {};
  const primary = quotaBucket(limit.primary_window, now);
  const secondary = quotaBucket(limit.secondary_window, now);
  return {
    ok: Boolean(primary),
    error: primary ? null : '额度响应中没有主窗口',
    source: 'live',
    fetchedAt: now,
    planType: payload.plan_type || null,
    email: payload.email || null,
    credits: payload.credits || null,
    spendControl: payload.spend_control || null,
    rateLimitReached: payload.rate_limit_reached_type || null,
    resetCredits: payload.rate_limit_reset_credits || null,
    primary,
    secondary,
    windows: [primary, secondary].filter(Boolean)
  };
}

// 实时额度：带 codex.login 的 access token 调 ChatGPT 用量接口，
// 拿到当前计划的全部窗口（Plus 会同时有 5 小时与周额度）。
// 失败时保留上一份成功数据，采集器会回退到 rollout 快照。
class CodexQuota {
  constructor(config = {}) {
    this.home = config.home || '';
    this.authPath = config.authPath || path.join(this.home, 'auth.json');
    this.usageUrl = config.usageUrl || 'https://chatgpt.com/backend-api/wham/usage';
    try {
      const detailUrl = new URL(this.usageUrl);
      detailUrl.pathname = detailUrl.pathname.replace(/\/[^/]+$/, '/rate-limit-reset-credits');
      this.resetCreditsUrl = config.resetCreditsUrl || detailUrl.toString();
    } catch {
      this.resetCreditsUrl = config.resetCreditsUrl || null;
    }
    this.refreshMs = clamp(Number(config.quotaRefreshMs) || 60000, 15000, 600000);
    this.current = null;
    this.lastError = null;
    this.lastAttemptAt = 0;
    this.loading = false;
    this.queued = false;
  }

  readToken() {
    let auth;
    try {
      auth = JSON.parse(fs.readFileSync(this.authPath, 'utf8'));
    } catch (error) {
      throw new Error(`读取登录信息失败：${error.message}`);
    }
    const token = auth?.tokens?.access_token;
    if (!token) throw new Error('未登录 Codex，请先在终端运行 codex login');
    return { token, accountId: auth.tokens.account_id || null };
  }

  useHome(home) {
    const next = home || '';
    if (next === this.home) return false;
    this.home = next;
    this.authPath = next ? path.join(next, 'auth.json') : '';
    this.current = null;
    this.lastError = null;
    this.lastAttemptAt = 0;
    return true;
  }

  // 首页快照用到时再切换 home，避免启动阶段先抓了 ~/.codex 的旧账号。
  ensure(home) {
    if (home && home !== this.home) {
      this.useHome(home);
      return true;
    }
    return !this.current && !this.loading && this.lastAttemptAt === 0;
  }

  getHome() {
    return this.home;
  }

  async refresh(force = false) {
    if (this.loading) {
      if (force) this.queued = true;
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastAttemptAt < 5000) return;
    this.lastAttemptAt = now;
    this.loading = true;
    const homeAtStart = this.home;
    try {
      const { token, accountId } = this.readToken();
      const headers = {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'orca-pulse/1.3.5'
      };
      if (accountId) headers['chatgpt-account-id'] = accountId;
      const response = await fetch(this.usageUrl, {
        headers,
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) {
        const hint = response.status === 401 || response.status === 403
          ? '（登录可能已过期，请运行 codex login）'
          : '';
        throw new Error(`HTTP ${response.status}${hint}`);
      }
      const payload = await response.json();
      let resetCreditsDetail = null;
      if (this.resetCreditsUrl) {
        try {
          const detailResponse = await fetch(this.resetCreditsUrl, {
            headers,
            signal: AbortSignal.timeout(8000)
          });
          if (detailResponse.ok) resetCreditsDetail = await detailResponse.json();
        } catch {
          // 明细接口只用于显示 banked reset，失败不影响额度本身。
        }
      }
      if (this.home !== homeAtStart) return;
      const quota = quotaFromUsage(payload, Date.now());
      quota.resetCreditsDetail = resetCreditsDetail;
      if (quota.ok) {
        this.current = quota;
        this.lastError = null;
      } else {
        this.lastError = quota.error;
      }
    } catch (error) {
      this.lastError = error?.name === 'TimeoutError'
        ? '额度请求超时'
        : String(error?.message || error);
    } finally {
      this.loading = false;
      if (this.queued) {
        this.queued = false;
        void this.refresh(true);
      }
    }
  }

  get() {
    return this.current;
  }

  getError() {
    return this.lastError;
  }
}

function parseSession(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.split(/\r?\n/);
  let meta = null;
  let taskStartedAt = null;
  let taskCompletedAt = null;
  let lastRate = null;
  let model = '';
  let lastEventAt = 0;
  let lastUserText = '';
  const records = [];

  for (const line of lines) {
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    const at = Date.parse(event.timestamp) || 0;
    if (at) lastEventAt = Math.max(lastEventAt, at);

    if (event.type === 'session_meta') {
      meta = event.payload || {};
      model = meta.model || model;
      continue;
    }

    if (event.type === 'turn_context') {
      model = (event.payload && event.payload.model) || model;
      continue;
    }

    if (event.type === 'response_item' && event.payload?.type === 'message' && event.payload.role === 'user') {
      const text = Array.isArray(event.payload.content)
        ? event.payload.content.map((part) => part?.text || '').join(' ')
        : '';
      if (text) lastUserText = text.slice(0, 120);
      continue;
    }

    if (event.type === 'event_msg') {
      const payload = event.payload || {};
      if (payload.type === 'task_started') {
        taskStartedAt = at;
        taskCompletedAt = null;
        model = payload.model || model;
        continue;
      }
      if (payload.type === 'task_complete') {
        taskCompletedAt = at;
        continue;
      }
      if (payload.type === 'token_count') {
        if (payload.rate_limits) lastRate = payload.rate_limits;
        continue;
      }
    }

    if (event.type === 'token_usage_record') {
      const payload = event.payload || {};
      const usage = payload.usage || {};
      const time = at || lastEventAt;
      const previous = records.length
        ? records[records.length - 1].time
        : (taskStartedAt || time);
      const durationMs = time > previous ? time - previous : 0;
      const output = asNumber(usage.output_tokens);
      records.push({
        time,
        model: payload.model || model || 'codex',
        responseId: payload.response_id || '',
        input: asNumber(usage.input_tokens),
        cacheRead: asNumber(usage.cached_input_tokens),
        cacheWrite: asNumber(usage.cache_write_input_tokens),
        output,
        reasoning: asNumber(usage.reasoning_output_tokens),
        total: asNumber(usage.total_tokens, asNumber(usage.input_tokens) + output),
        durationMs: durationMs > 0 && durationMs < 10 * 60 * 1000 ? durationMs : null,
        tps: durationMs > 0 && durationMs < 10 * 60 * 1000 && output > 0
          ? output / (durationMs / 1000)
          : null
      });
      model = payload.model || model;
    }
  }

  const cwd = meta?.cwd || '';
  const fallbackTitle = cwd ? path.basename(cwd) : 'Codex 会话';
  const title = lastUserText || fallbackTitle;
  const id = meta?.session_id || meta?.id || path.basename(file, '.jsonl');
  for (const record of records) record.sessionTitle = title;

  return {
    file,
    id,
    title,
    cwd,
    model: model || records[records.length - 1]?.model || 'codex',
    records,
    lastRate,
    taskStartedAt,
    taskCompletedAt,
    lastEventAt,
    headless: meta?.originator || '',
    mtimeMs: 0,
    size: 0
  };
}

class CodexCollector {
  constructor(config) {
    this.config = config;
    this.homes = resolveHomes(config);
    const preferred = paneAccountHome(config);
    if (preferred) {
      this.homes = [preferred, ...this.homes.filter((home) => home !== preferred)];
    }
    this.activeHome = preferred || this.homes[0] || config.home;
    this.cache = new Map();
    this.lastSnapshot = null;
  }

  collect(now = Date.now()) {
    const files = [];
    const seen = new Set();
    for (const home of this.homes) {
      for (const file of walk(home, 0, [], seen)) files.push({ file, home });
    }
    const errors = [];
    const parsedSessions = [];

    for (const { file, home } of files) {
      let stat;
      try {
        stat = fs.statSync(file);
      } catch (error) {
        errors.push(`${path.basename(file)}: ${error.message}`);
        continue;
      }
      let parsed = this.cache.get(file);
      if (!parsed || parsed.mtimeMs !== stat.mtimeMs || parsed.size !== stat.size) {
        try {
          parsed = parseSession(file);
          parsed.mtimeMs = stat.mtimeMs;
          parsed.size = stat.size;
          parsed.parseError = null;
        } catch (error) {
          errors.push(`${path.basename(file)}: ${error.message}`);
          const previous = this.cache.get(file);
          if (!previous) continue;
          parsed = { ...previous, mtimeMs: stat.mtimeMs, size: stat.size, parseError: error.message };
        }
        this.cache.set(file, parsed);
      }
      parsed.home = home;
      parsedSessions.push(parsed);
    }

    // 只统计当前账号的会话，额度和用量才对得上。
    const latestByHome = new Map();
    for (const session of parsedSessions) {
      latestByHome.set(session.home, Math.max(latestByHome.get(session.home) || 0, session.mtimeMs));
    }
    const preferred = paneAccountHome(this.config);
    let activeHome = preferred && this.homes.includes(preferred) ? preferred : null;
    if (!activeHome) {
      let best = null;
      for (const [home, at] of latestByHome) {
        if (!best || at > best.at) best = { home, at };
      }
      activeHome = best ? best.home : (this.homes[0] || this.config.home);
    }
    this.activeHome = activeHome;
    let sessions = parsedSessions.filter((session) => session.home === activeHome);
    if (!sessions.length) sessions = parsedSessions;

    const all = [];
    for (const session of sessions) {
      const age = now - session.mtimeMs;
      session.active = Boolean(session.taskStartedAt && !session.taskCompletedAt && age < 5 * 60 * 1000);
      session.online = age < 2 * 60 * 1000;
      session.last = session.records.length ? session.records[session.records.length - 1] : null;
      all.push(...session.records);
    }
    all.sort((a, b) => a.time - b.time);

    const todayKey = beijingDayKey(now);
    const weekStart = now - 7 * 86400000;
    const today = emptyUsage();
    const week = emptyUsage();
    const totals = emptyUsage();
    for (const record of all) {
      addUsage(totals, record);
      if (record.time >= weekStart) addUsage(week, record);
      if (beijingDayKey(record.time) === todayKey) addUsage(today, record);
    }

    const recent = all.slice(-40).reverse().map((record, index) => ({
      agent: 'codex',
      id: `${record.responseId || record.time}:${index}`,
      sessionId: null,
      sessionTitle: record.sessionTitle,
      time: record.time,
      durationMs: record.durationMs,
      input: record.input,
      cacheRead: record.cacheRead,
      output: record.output,
      reasoning: record.reasoning,
      total: record.total,
      tps: record.tps,
      model: record.model,
      costCny: null,
      tier: 'plan',
      pricedAs: 'subscription'
    }));

    const tpsSamples = all
      .filter((record) => record.tps != null)
      .slice(-36)
      .map((record) => ({
        time: record.time,
        tps: record.tps,
        model: record.model,
        agent: 'codex'
      }));

    const keys = lastDayKeys(7, now);
    const dailyMap = new Map(keys.map((key) => [key, {
      date: key,
      steps: 0,
      input: 0,
      cacheRead: 0,
      output: 0,
      tokens: 0
    }]));
    for (const record of all) {
      const bucket = dailyMap.get(beijingDayKey(record.time));
      if (!bucket) continue;
      bucket.steps += 1;
      bucket.input += record.input;
      bucket.cacheRead += record.cacheRead;
      bucket.output += record.output;
      bucket.tokens += record.total;
    }

    const activeSession = sessions
      .filter((session) => session.active)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    const latestSession = sessions
      .slice()
      .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    const focus = activeSession || latestSession;
    const last = all.length ? all[all.length - 1] : null;
    const lastRate = sessions
      .slice()
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map((session) => session.lastRate)
      .find(Boolean) || null;
    const quota = quotaFromRollout(lastRate, now);

    const current = focus ? {
      sessionId: focus.id,
      sessionTitle: focus.title,
      cwd: focus.cwd,
      model: focus.model,
      state: focus.active ? 'working' : 'idle',
      step: focus.records.length,
      startedAt: focus.taskStartedAt,
      elapsedMs: focus.active && focus.taskStartedAt ? Math.max(0, now - focus.taskStartedAt) : 0,
      tps: focus.last?.tps ?? null,
      lastAt: focus.last?.time ?? null
    } : {
      sessionId: null,
      sessionTitle: '',
      cwd: '',
      model: 'codex',
      state: 'offline',
      step: 0,
      startedAt: null,
      elapsedMs: 0,
      tps: null,
      lastAt: null
    };

    const snapshot = {
      status: {
        ok: errors.length === 0 || sessions.length > 0,
        sessions: sessions.length,
        responses: all.length,
        active: sessions.filter((session) => session.active).length,
        lastReadAt: now,
        errors: errors.slice(0, 3)
      },
      current,
      active: Boolean(activeSession),
      model: current.model,
      tps: current.tps,
      lastAt: last ? last.time : null,
      today: finishUsage(today),
      week: finishUsage(week),
      all: finishUsage(totals),
      recent,
      tpsSamples,
      daily: keys.map((key) => dailyMap.get(key)),
      sessions: sessions
        .slice()
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 6)
        .map((session) => ({
          id: session.id,
          title: session.title,
          cwd: session.cwd,
          home: session.home,
          model: session.model,
          active: session.active,
          online: session.online,
          responses: session.records.length,
          lastAt: session.last?.time ?? null,
          tps: session.last?.tps ?? null
        })),
      quota,
      quotaSource: 'rollout',
      quotaError: null,
      home: activeHome,
      homes: this.homes
    };
    this.lastSnapshot = snapshot;
    return snapshot;
  }

  emptySnapshot(now, error) {
    const quota = quotaFromRollout(null, now);
    const daily = lastDayKeys(7, now).map((key) => ({
      date: key,
      steps: 0,
      input: 0,
      cacheRead: 0,
      output: 0,
      tokens: 0
    }));
    return {
      status: {
        ok: false,
        sessions: 0,
        responses: 0,
        active: 0,
        lastReadAt: now,
        errors: error ? [error] : []
      },
      current: {
        sessionId: null,
        sessionTitle: '',
        cwd: '',
        model: 'codex',
        state: 'offline',
        step: 0,
        startedAt: null,
        elapsedMs: 0,
        tps: null,
        lastAt: null
      },
      active: false,
      model: 'codex',
      tps: null,
      lastAt: null,
      today: finishUsage(emptyUsage()),
      week: finishUsage(emptyUsage()),
      all: finishUsage(emptyUsage()),
      recent: [],
      tpsSamples: [],
      daily,
      sessions: [],
      quota,
      quotaSource: 'rollout',
      quotaError: error ? String(error) : null,
      home: this.config.home,
      homes: this.homes
    };
  }
}

module.exports = {
  CodexCollector,
  CodexQuota,
  quotaFromRollout,
  quotaFromUsage,
  windowLabel
};
