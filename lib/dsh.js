'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { summarize, dailySeries, priceStep } = require('./pricing');
const { asNumber, clamp, beijingDayKey } = require('./util');

const SESSION_FILE = 'session.v4.jsonl.zstd';

function walk(dir, depth = 0, out = []) {
  if (depth > 6 || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, depth + 1, out);
    } else if (entry.isFile() && (
      entry.name === SESSION_FILE ||
      entry.name.endsWith('.jsonl.zstd') ||
      entry.name.endsWith('.jsonl')
    )) {
      out.push(full);
    }
  }
  return out;
}

function findZstd(configured) {
  const candidates = [
    configured,
    process.env.ZSTD_PATH,
    'D:\\Anaconda\\Library\\bin\\zstd.exe',
    'zstd'
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === 'zstd') return candidate;
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'zstd';
}

function decompress(file, zstdPath, maxBufferMb) {
  if (!file.endsWith('.zstd')) return fs.readFileSync(file);
  try {
    return execFileSync(zstdPath, ['-d', '-c', file], {
      maxBuffer: maxBufferMb * 1024 * 1024,
      timeout: 10000,
      windowsHide: true,
      encoding: 'buffer'
    });
  } catch (error) {
    // A session can be read while its last frame is still being appended.
    // zstd may return the complete frames on stdout with a non-zero exit.
    if (error.stdout && error.stdout.length) return error.stdout;
    throw error;
  }
}

function parseSession(file, zstdPath, maxBufferMb, pricing) {
  const raw = decompress(file, zstdPath, maxBufferMb).toString('utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  let header = null;
  let title = '';
  let lastEvent = null;
  let lastEventTime = 0;
  const pending = new Map();
  const steps = [];

  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    lastEvent = ev.type;
    lastEventTime = asNumber(ev.time, lastEventTime);

    if (ev.type === 'session') {
      header = ev;
      continue;
    }
    if (ev.type === 'session/title' && ev.data && ev.data.title) {
      title = String(ev.data.title);
      continue;
    }
    if (!ev.data) continue;

    if (ev.type === 'step/start') {
      const turn = asNumber(ev.data.turn);
      const step = asNumber(ev.data.step);
      const key = `${turn}:${step}`;
      pending.set(key, {
        key,
        turn,
        step,
        startTime: asNumber(ev.time, Date.now())
      });
      continue;
    }

    if (ev.type === 'step/end') {
      const key = `${asNumber(ev.data.turn)}:${asNumber(ev.data.step)}`;
      pending.delete(key);
      continue;
    }

    if (ev.type === 'assistant/message' && ev.data.usage) {
      const turn = asNumber(ev.data.turn);
      const step = asNumber(ev.data.step);
      const key = `${turn}:${step}`;
      const started = pending.get(key);
      const stream = Array.isArray(ev.data.stream) ? ev.data.stream : [];
      const firstStream = stream.length ? asNumber(stream[0].time) : 0;
      const lastStream = stream.length ? asNumber(stream[stream.length - 1].time) : 0;
      const usage = ev.data.usage;
      const startTime = started ? started.startTime : (firstStream || asNumber(ev.time));
      const durationMs = firstStream && lastStream && lastStream > firstStream
        ? lastStream - firstStream
        : Math.max(0, asNumber(ev.time) - startTime);
      const output = asNumber(usage.outputTokens);
      const input = asNumber(usage.inputTokens);
      const cacheRead = asNumber(usage.cacheReadTokens);
      const cacheWrite = asNumber(usage.cacheWriteTokens);
      const total = asNumber(usage.totalTokens, input + cacheRead + cacheWrite + output);
      const source = (ev.data.message && ev.data.message.source) || {};
      const record = {
        agent: 'ds',
        id: `${header && header.id ? header.id : path.basename(path.dirname(file))}:${key}`,
        sessionId: header && header.id ? header.id : path.basename(path.dirname(file)),
        turn,
        step,
        time: asNumber(ev.time, Date.now()),
        startTime,
        durationMs,
        input,
        cacheRead,
        cacheWrite,
        output,
        total,
        model: source.model || 'deepseek-flash',
        provider: source.provider || 'deepseek-account',
        tps: durationMs > 0 && output > 0 ? output / (durationMs / 1000) : null
      };
      const priced = priceStep(record, pricing);
      record.costCny = priced.costCny;
      record.tier = priced.tier;
      record.rates = priced.rates;
      record.pricedAs = priced.pricedAs;
      steps.push(record);
    }
  }

  const id = header && header.id ? header.id : path.basename(path.dirname(file));
  const cwd = header && header.cwd ? header.cwd : '';
  const fallbackTitle = cwd ? path.basename(cwd) : `会话 ${id.slice(0, 8)}`;
  const titleValue = title || fallbackTitle;
  for (const step of steps) step.sessionTitle = titleValue;

  return {
    file,
    id,
    title: titleValue,
    cwd,
    createdAt: header ? asNumber(header.createdAt) : 0,
    steps,
    pending,
    lastEvent,
    lastEventTime
  };
}

class DshCollector {
  constructor(config, pricing) {
    this.config = config;
    this.pricing = pricing;
    this.zstdPath = findZstd(config.zstdPath);
    this.cache = new Map();
    this.lastSnapshot = null;
  }

  collect(now = Date.now()) {
    const sessions = [];
    let files = [];
    try {
      files = walk(this.config.home);
    } catch (error) {
      this.lastSnapshot = this.emptySnapshot(now, error.message);
      return this.lastSnapshot;
    }

    const errors = [];
    for (const file of files) {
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
          const base = parseSession(file, this.zstdPath, this.config.maxBufferMb, this.pricing);
          parsed = { ...base, mtimeMs: stat.mtimeMs, size: stat.size, parseError: null };
        } catch (error) {
          errors.push(`${path.basename(file)}: ${error.message}`);
          const previous = this.cache.get(file);
          if (previous) {
            parsed = { ...previous, mtimeMs: stat.mtimeMs, size: stat.size, parseError: error.message };
          } else {
            continue;
          }
        }
        this.cache.set(file, parsed);
      }
      sessions.push(parsed);
    }

    if (!sessions.length && errors.length) {
      this.lastSnapshot = this.emptySnapshot(now, errors[0]);
      return this.lastSnapshot;
    }

    const allSteps = [];
    for (const session of sessions) {
      const mtimeAge = now - session.mtimeMs;
      const isActive = session.pending.size > 0 && mtimeAge < 5 * 60 * 1000;
      const currentPending = [...session.pending.values()].sort((a, b) => b.startTime - a.startTime)[0] || null;
      const lastStep = session.steps.length
        ? session.steps.slice().sort((a, b) => b.time - a.time)[0]
        : null;
      const state = isActive
        ? (session.lastEvent === 'assistant/message' || String(session.lastEvent || '').startsWith('tool/') ? 'working' : 'generating')
        : 'idle';
      session.active = isActive;
      session.online = mtimeAge < 2 * 60 * 1000;
      session.state = state;
      session.current = currentPending ? {
        turn: currentPending.turn,
        step: currentPending.step,
        startedAt: currentPending.startTime,
        elapsedMs: Math.max(0, now - currentPending.startTime),
        model: lastStep ? lastStep.model : 'deepseek-flash',
        tps: lastStep ? lastStep.tps : null
      } : null;
      session.last = lastStep;
      session.mtimeAge = mtimeAge;
      session.steps.sort((a, b) => a.time - b.time);
      allSteps.push(...session.steps);
    }

    allSteps.sort((a, b) => a.time - b.time);
    const summary = summarize(allSteps, now);
    const daily = dailySeries(allSteps, now, 7);
    const recent = allSteps.slice(-30).reverse();
    const tpsSamples = allSteps.filter((s) => s.tps != null).slice(-36).map((s) => ({
      time: s.time,
      tps: s.tps,
      model: s.model,
      agent: 'ds'
    }));

    const activeSessions = sessions.filter((s) => s.active);
    activeSessions.sort((a, b) => (b.current ? b.current.startedAt : b.mtimeMs) - (a.current ? a.current.startedAt : a.mtimeMs));
    const active = activeSessions[0] || null;
    const latestSession = sessions.slice().sort((a, b) => b.mtimeMs - a.mtimeMs)[0] || null;
    const lastStep = allSteps.length ? allSteps[allSteps.length - 1] : null;
    const current = active && active.current ? {
      sessionId: active.id,
      sessionTitle: active.title,
      cwd: active.cwd,
      state: active.state,
      turn: active.current.turn,
      step: active.current.step,
      startedAt: active.current.startedAt,
      elapsedMs: active.current.elapsedMs,
      tps: active.current.tps,
      model: active.current.model
    } : {
      sessionId: latestSession ? latestSession.id : null,
      sessionTitle: latestSession ? latestSession.title : '',
      cwd: latestSession ? latestSession.cwd : '',
      state: 'idle',
      turn: lastStep ? lastStep.turn : null,
      step: lastStep ? lastStep.step : null,
      startedAt: null,
      elapsedMs: 0,
      tps: lastStep ? lastStep.tps : null,
      model: lastStep ? lastStep.model : 'deepseek-flash',
      lastAt: lastStep ? lastStep.time : null
    };

    const sessionSummaries = sessions
      .slice()
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 6)
      .map((s) => {
        const todaySteps = s.steps.filter((step) => beijingDayKey(step.time) === summary.todayKey);
        return {
          id: s.id,
          title: s.title,
          cwd: s.cwd,
          active: s.active,
          online: s.online,
          state: s.state,
          model: s.last ? s.last.model : null,
          lastAt: s.last ? s.last.time : null,
          mtimeMs: s.mtimeMs,
          steps: s.steps.length,
          todayTokens: todaySteps.reduce((n, step) => n + step.total, 0),
          todayCostCny: todaySteps.reduce((n, step) => n + asNumber(step.costCny), 0),
          tps: s.last ? s.last.tps : null
        };
      });

    const activeCount = sessions.filter((s) => s.active).length;
    const snapshot = {
      status: {
        ok: true,
        sessions: sessions.length,
        active: activeCount,
        lastReadAt: now,
        errors: errors.slice(0, 3),
        zstd: this.zstdPath
      },
      current,
      active: Boolean(active),
      model: current.model,
      tps: current.tps,
      lastAt: lastStep ? lastStep.time : null,
      today: summary.today,
      week: summary.week,
      all: summary.all,
      recent,
      tpsSamples,
      daily,
      sessions: sessionSummaries,
      balance: null
    };
    this.lastSnapshot = snapshot;
    return snapshot;
  }

  emptySnapshot(now, error) {
    return {
      status: {
        ok: false,
        sessions: 0,
        active: 0,
        lastReadAt: now,
        errors: error ? [error] : [],
        zstd: this.zstdPath
      },
      current: {
        sessionId: null,
        sessionTitle: '',
        cwd: '',
        state: 'offline',
        turn: null,
        step: null,
        startedAt: null,
        elapsedMs: 0,
        tps: null,
        model: 'deepseek-flash',
        lastAt: null
      },
      active: false,
      model: 'deepseek-flash',
      tps: null,
      lastAt: null,
      today: summarize([], now).today,
      week: summarize([], now).week,
      all: summarize([], now).all,
      recent: [],
      tpsSamples: [],
      daily: dailySeries([], now, 7),
      sessions: [],
      balance: null
    };
  }
}

module.exports = { DshCollector };
