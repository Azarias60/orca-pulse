'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const proto = require('./proto');
const { summarize, dailySeries } = require('./pricing');
const { asNumber, clamp, round, beijingDayKey } = require('./util');

function resolveHomes(config) {
  const homes = [];
  const add = (home) => {
    if (home && fs.existsSync(home) && !homes.includes(home)) homes.push(home);
  };
  add(config.home);
  // Orca 给每个 AGY 会话单独一个 home：<appdata>/orca/agy-sessions/<hash>。
  const dir = config.orcaSessionsDir;
  if (dir) {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const home = path.join(dir, entry.name);
        if (fs.existsSync(path.join(home, 'conversations')) || fs.existsSync(path.join(home, 'brain'))) {
          add(home);
        }
      }
    } catch {
      // 没有 Orca AGY 目录时只用默认 home。
    }
  }
  return homes;
}

function aggregateSteps(steps) {
  let input = 0;
  let cacheRead = 0;
  let output = 0;
  let total = 0;
  let thinking = 0;
  for (const step of steps) {
    input += asNumber(step.input);
    cacheRead += asNumber(step.cacheRead);
    output += asNumber(step.output);
    total += asNumber(step.total);
    thinking += asNumber(step.thinking);
  }
  return {
    requests: steps.length,
    input,
    cacheRead,
    output,
    thinking,
    total,
    tokens: total
  };
}

function normalizeQuota(payload, now) {
  const groups = payload && payload.command && payload.command.data && Array.isArray(payload.command.data.groups)
    ? payload.command.data.groups
    : (payload && Array.isArray(payload.groups) ? payload.groups : []);

  const normalized = groups.map((group) => ({
    name: group.name || 'Quota',
    buckets: (Array.isArray(group.buckets) ? group.buckets : []).map((bucket) => {
      const disabled = Boolean(bucket.disabled);
      let remaining = asNumber(bucket.remaining_fraction, disabled ? 1 : 0);
      remaining = clamp(remaining, 0, 1);
      const resetAt = bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
      return {
        id: bucket.id || '',
        name: bucket.name || 'Limit Remaining',
        window: bucket.window || '',
        remaining,
        remainingPct: round(remaining * 100, 1),
        usedPct: round((1 - remaining) * 100, 1),
        resetAt: Number.isFinite(resetAt) ? resetAt : null,
        resetInSec: Number.isFinite(resetAt) ? Math.max(0, Math.round((resetAt - now) / 1000)) : null,
        disabled
      };
    })
  }));

  let primaryGroup = normalized.find((group) => /gemini/i.test(group.name)) || normalized[0] || null;
  const primary = primaryGroup
    ? {
      name: primaryGroup.name,
      weekly: primaryGroup.buckets.find((bucket) => bucket.window === 'weekly' || /weekly/i.test(bucket.id)) || null,
      fiveHour: primaryGroup.buckets.find((bucket) => bucket.window === '5h' || /5h/i.test(bucket.id)) || null
    }
    : { name: '', weekly: null, fiveHour: null };

  return { groups: normalized, primary };
}

class AgyCollector {
  constructor(config, pricing) {
    this.config = config;
    this.pricing = pricing;
    this.homes = resolveHomes(config);
    this.dbCache = new Map();
    this.transcriptCache = new Map();
    this.quota = {
      fetchedAt: null,
      stale: true,
      loading: false,
      error: null,
      groups: [],
      primary: { name: '', weekly: null, fiveHour: null }
    };
  }

  transcriptFile(home, conversationId) {
    return path.join(
      home,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript_full.jsonl'
    );
  }

  readTranscript(home, conversationId) {
    const file = this.transcriptFile(home, conversationId);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return { models: new Map(), latestAt: 0, file: null };
    }
    const cached = this.transcriptCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;

    const models = new Map();
    let latestAt = 0;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let item;
        try {
          item = JSON.parse(line);
        } catch {
          continue;
        }
        if (!item || item.source !== 'MODEL' || item.type !== 'PLANNER_RESPONSE') continue;
        const stepIndex = asNumber(item.step_index, -1);
        if (stepIndex >= 0 && item.model) models.set(stepIndex, String(item.model));
        const at = item.created_at ? Date.parse(item.created_at) : 0;
        if (Number.isFinite(at) && at > latestAt) latestAt = at;
      }
    } catch {
      // Keep whatever was decoded before the read failed.
    }
    const result = { models, latestAt, file, mtimeMs: stat.mtimeMs, size: stat.size };
    this.transcriptCache.set(file, result);
    return result;
  }

  readDatabase(home, conversationId) {
    const file = path.join(home, 'conversations', `${conversationId}.db`);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return null;
    }
    const cached = this.dbCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;

    const transcript = this.readTranscript(home, conversationId);
    let db;
    const steps = [];
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const rows = db.prepare(`
        SELECT idx, step_payload
        FROM steps
        WHERE step_type = 15 AND status = 3
        ORDER BY idx
      `).all();

      for (const row of rows) {
        if (!row.step_payload) continue;
        const payload = Buffer.from(row.step_payload);
        const top = proto.parseFields(payload);
        const five = proto.message(top, 5);
        if (!five) continue;
        const fiveFields = proto.parseFields(five);
        const start = proto.timestampMs(proto.message(fiveFields, 1));
        const end = proto.timestampMs(
          proto.message(fiveFields, 7) ||
          proto.message(fiveFields, 8) ||
          proto.message(fiveFields, 32)
        );
        if (!start || !end || end <= start) continue;

        const usage = proto.message(fiveFields, 9);
        const usageFields = usage ? proto.parseFields(usage) : [];
        const input = proto.varint(usageFields, 2, 0);
        const output = proto.varint(usageFields, 3, 0);
        const cacheRead = proto.varint(usageFields, 5, 0);
        const thinking = proto.varint(usageFields, 9, 0);
        const meta = proto.message(fiveFields, 20);
        const metaFields = meta ? proto.parseFields(meta) : [];
        const stepIndex = proto.varint(metaFields, 2, asNumber(row.idx));
        const durationMs = end - start;
        const tps = durationMs > 0 && output > 0 ? output / (durationMs / 1000) : null;
        const model = transcript.models.get(stepIndex) || 'gemini-4';

        steps.push({
          agent: 'agy',
          id: `${conversationId}:${stepIndex}`,
          sessionId: conversationId,
          sessionTitle: `AGY ${conversationId.slice(0, 8)}`,
          step: stepIndex,
          time: end,
          startTime: start,
          durationMs,
          input,
          cacheRead,
          cacheWrite: 0,
          output,
          thinking,
          total: input + cacheRead + output,
          model,
          provider: 'antigravity',
          tps,
          costCny: null,
          tier: 'quota',
          pricedAs: 'subscription'
        });
      }
    } catch {
      return cached || null;
    } finally {
      if (db) {
        try { db.close(); } catch { /* ignore */ }
      }
    }

    const result = { steps, mtimeMs: stat.mtimeMs, size: stat.size, file };
    this.dbCache.set(file, result);
    return result;
  }

  refreshQuota() {
    if (this.quota.loading) return;
    this.quota.loading = true;
    const command = this.config.command;
    execFile(command, ['usage', '--json'], {
      shell: true,
      windowsHide: true,
      timeout: 20000,
      maxBuffer: 5 * 1024 * 1024
    }, (error, stdout, stderr) => {
      this.quota.loading = false;
      const now = Date.now();
      if (error) {
        this.quota.stale = true;
        const detail = String(stderr || '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean);
        this.quota.error = error.killed
          ? 'agy usage 超时'
          : (detail || error.message).slice(0, 240);
        return;
      }
      try {
        const text = String(stdout || '').trim();
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start < 0 || end <= start) throw new Error('agy usage 未返回 JSON');
        const payload = JSON.parse(text.slice(start, end + 1));
        if (payload.status && payload.status !== 'SUCCESS') {
          throw new Error(`agy usage 状态：${payload.status}`);
        }
        const normalized = normalizeQuota(payload, now);
        this.quota = {
          fetchedAt: now,
          stale: false,
          loading: false,
          error: null,
          groups: normalized.groups,
          primary: normalized.primary
        };
      } catch (parseError) {
        this.quota.stale = true;
        this.quota.error = parseError.message;
      }
    });
  }

  collect(now = Date.now()) {
    const byId = new Map();
    for (const home of this.homes) {
      let names = [];
      try {
        names = fs.readdirSync(path.join(home, 'conversations')).filter((name) => name.endsWith('.db'));
      } catch {
        continue;
      }
      for (const name of names) {
        const file = path.join(home, 'conversations', name);
        const id = path.basename(name, '.db');
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(file).mtimeMs;
        } catch {
          // 读不到 stat 时仍保留条目，解析阶段会报错。
        }
        const previous = byId.get(id);
        if (!previous || mtimeMs > previous.mtimeMs) byId.set(id, { id, home, file, mtimeMs });
      }
    }
    const conversations = [...byId.values()];

    const allSteps = [];
    const errors = [];
    const conversationIds = [];
    const seenSteps = new Set();
    for (const { id: conversationId, home } of conversations) {
      const parsed = this.readDatabase(home, conversationId);
      if (!parsed) {
        errors.push(`${conversationId.slice(0, 8)}: 无法读取会话库`);
        continue;
      }
      conversationIds.push(conversationId);
      for (const step of parsed.steps) {
        if (seenSteps.has(step.id)) continue;
        seenSteps.add(step.id);
        allSteps.push(step);
      }
    }

    allSteps.sort((a, b) => a.time - b.time);
    const summary = summarize(allSteps, now);
    const daily = dailySeries(allSteps, now, 7);
    const recent = allSteps.slice(-30).reverse();
    const tpsSamples = allSteps.filter((s) => s.tps != null).slice(-36).map((s) => ({
      time: s.time,
      tps: s.tps,
      model: s.model,
      agent: 'agy'
    }));

    const primary = this.quota.primary;
    const weekStart = primary.weekly && primary.weekly.resetAt
      ? primary.weekly.resetAt - 7 * 86400000
      : now - 7 * 86400000;
    const fiveStart = primary.fiveHour && primary.fiveHour.resetAt
      ? primary.fiveHour.resetAt - 5 * 60 * 60 * 1000
      : now - 5 * 60 * 60 * 1000;
    const weekSteps = allSteps.filter((step) => step.time >= weekStart);
    const fiveSteps = allSteps.filter((step) => step.time >= fiveStart);

    const latest = allSteps.length ? allSteps[allSteps.length - 1] : null;
    let activityAt = latest ? latest.time : 0;
    for (const conversation of conversations) {
      activityAt = Math.max(activityAt, conversation.mtimeMs || 0);
    }
    const active = activityAt > 0 && now - activityAt < 3 * 60 * 1000;
    const latestSession = conversations
      .map(({ id: conversationId, mtimeMs }) => {
        const steps = allSteps.filter((step) => step.sessionId === conversationId);
        const last = steps.length ? steps[steps.length - 1] : null;
        return {
          id: conversationId,
          title: `AGY ${conversationId.slice(0, 8)}`,
          active: false,
          online: last ? now - last.time < 30 * 60 * 1000 : false,
          model: last ? last.model : null,
          lastAt: last ? last.time : null,
          mtimeMs,
          steps: steps.length,
          todayTokens: steps
            .filter((step) => beijingDayKey(step.time) === summary.todayKey)
            .reduce((n, step) => n + step.total, 0),
          tps: last ? last.tps : null
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 6);

    const quotaOk = this.quota.groups.length > 0;
    const snapshot = {
      status: {
        ok: Boolean(allSteps.length || quotaOk),
        conversations: conversationIds.length,
        homes: this.homes.length,
        steps: allSteps.length,
        lastReadAt: now,
        errors: errors.slice(0, 3),
        quotaOk,
        quotaStale: this.quota.stale,
        quotaError: this.quota.error,
        quotaFetchedAt: this.quota.fetchedAt
      },
      model: latest ? latest.model : 'gemini-4',
      tps: latest ? latest.tps : null,
      lastAt: latest ? latest.time : null,
      active,
      updatedAt: activityAt,
      current: latest ? {
        sessionId: latest.sessionId,
        sessionTitle: latest.sessionTitle,
        model: latest.model,
        step: latest.step,
        at: latest.time,
        tps: latest.tps,
        durationMs: latest.durationMs,
        output: latest.output,
        active
      } : null,
      today: summary.today,
      week: { ...summary.week, ...aggregateSteps(weekSteps), start: weekStart },
      fiveHour: { ...aggregateSteps(fiveSteps), start: fiveStart },
      all: summary.all,
      recent,
      tpsSamples,
      daily,
      sessions: latestSession,
      quota: {
        fetchedAt: this.quota.fetchedAt,
        stale: this.quota.stale,
        error: this.quota.error,
        groups: this.quota.groups,
        primary: {
          name: this.quota.primary.name,
          weekly: this.quota.primary.weekly,
          fiveHour: this.quota.primary.fiveHour
        }
      }
    };
    return snapshot;
  }
}

module.exports = { AgyCollector };
