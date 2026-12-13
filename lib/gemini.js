'use strict';

const { asNumber, clamp } = require('./util');

const FIVE_HOURS = 300;
const ONE_WEEK = 10080;

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getJson(url, timeoutMs = 5000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// 一次 CDP 请求：连上目标页/浏览器，发一条命令，拿到结果就断开。
function rpc(wsUrl, method, params, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (error) {
      reject(error);
      return;
    }
    const id = 1;
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error('CDP 超时'));
    }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id, method, params }));
    ws.onmessage = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id !== id) return;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (message.error) {
        reject(new Error(message.error.message || JSON.stringify(message.error)));
        return;
      }
      resolve(message.result);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('CDP 连接失败'));
    };
  });
}

function parseResetAt(label, now, weekly) {
  if (!label) return null;
  const clock = String(label).match(/(\d{1,2}):(\d{2})/);
  if (!clock) return null;
  const hour = Number(clock[1]);
  const minute = Number(clock[2]);
  const date = new Date(now);

  const zh = String(label).match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  const en = String(label).match(/([A-Za-z]{3,9})\s+(\d{1,2})/);
  let month = null;
  let day = null;
  if (zh) {
    month = Number(zh[1]);
    day = Number(zh[2]);
  } else if (en) {
    month = MONTHS[en[1].slice(0, 3).toLowerCase()] || null;
    day = Number(en[2]);
  }

  if (month && day) {
    date.setDate(1);
    date.setMonth(month - 1, day);
    date.setHours(hour, minute, 0, 0);
    if (date.getTime() <= now) date.setFullYear(date.getFullYear() + 1);
  } else {
    date.setHours(hour, minute, 0, 0);
    if (date.getTime() <= now) date.setDate(date.getDate() + 1);
  }
  return date.getTime();
}

function bucket(label, windowMinutes, usedPct, resetLabel, now) {
  if (usedPct == null || !Number.isFinite(Number(usedPct))) return null;
  const used = clamp(Number(usedPct), 0, 100);
  const weekly = windowMinutes >= ONE_WEEK;
  const resetAt = parseResetAt(resetLabel, now, weekly);
  return {
    label,
    windowMinutes,
    usedPct: used,
    remainingPct: Math.max(0, 100 - used),
    resetAt: resetAt || null,
    resetInSec: resetAt ? Math.max(0, Math.floor((resetAt - now) / 1000)) : null,
    resetLabel: resetLabel || null
  };
}

function parseUsageText(text, now) {
  const raw = String(text || '');
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const email = (raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) || [])[0] || null;

  let plan = null;
  const planLine = lines.findIndex((line) => /方案的用量限额|plan.?s usage limits|usage limits for your plan/i.test(line));
  const from = planLine >= 0 ? Math.max(0, planLine - 8) : 0;
  const to = planLine >= 0 ? planLine : Math.min(lines.length, 12);
  for (let i = from; i < to; i += 1) {
    const match = lines[i].match(/^(Ultra|Pro|Plus|Free|Business|Enterprise)$/i);
    if (match) plan = match[1];
  }
  if (!plan) {
    const match = raw.match(/\b(AI Ultra|AI Pro|Ultra|Pro|Plus|Free)\b/);
    if (match) plan = match[1];
  }
  if (plan) {
    const key = plan.toLowerCase().replace(/^ai\s+/, '');
    const names = { ultra: 'Ultra', pro: 'Pro', plus: 'Plus', free: 'Free', business: 'Business', enterprise: 'Enterprise' };
    plan = names[key] || plan;
  }

  const used = [...raw.matchAll(/已使用\s*(\d+(?:\.\d+)?)\s*%|Used\s*(\d+(?:\.\d+)?)\s*%/gi)]
    .map((match) => Number(match[1] ?? match[2]))
    .filter((value) => Number.isFinite(value));
  const resets = [...raw.matchAll(/重置时间[：:]\s*([^\n]+)|Resets? (?:at|in)[：:]?\s*([^\n]+)/gi)]
    .map((match) => String(match[1] || match[2] || '').trim())
    .filter(Boolean);

  const five = bucket('5 小时额度', FIVE_HOURS, used[0], resets[0], now);
  const weekly = bucket('周额度', ONE_WEEK, used[1], resets[1], now);
  return {
    plan,
    email,
    fiveHour: five,
    weekly,
    windows: [five, weekly].filter(Boolean)
  };
}

// 通过 gemlatch / start-delegate.bat 拉起的调试版 Chrome（CDP 9222），
// 后台打开 gemini.google.com/usage 读取当前套餐与 5 小时/周额度。
class GeminiWebQuota {
  constructor(config = {}) {
    this.cdpUrl = String(config.cdpUrl || 'http://127.0.0.1:9222').replace(/\/$/, '');
    this.usageUrl = config.usageUrl || 'https://gemini.google.com/usage';
    this.refreshMs = clamp(asNumber(config.refreshMs, 300000), 60000, 1800000);
    this.current = null;
    this.lastError = null;
    this.lastAttemptAt = 0;
    this.loading = false;
    this.queued = false;
  }

  get() {
    return this.current;
  }

  getError() {
    return this.lastError;
  }

  async refresh(force = false) {
    if (this.loading) {
      if (force) this.queued = true;
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastAttemptAt < 15000) return;
    this.lastAttemptAt = now;
    this.loading = true;

    let targetId = null;
    let browserWs = null;
    try {
      const version = await getJson(`${this.cdpUrl}/json/version`, 4000);
      browserWs = version.webSocketDebuggerUrl;
      if (!browserWs) throw new Error('调试版 Chrome 未开启 CDP（9222）');

      const created = await rpc(browserWs, 'Target.createTarget', {
        url: this.usageUrl,
        background: true
      }, 8000);
      targetId = created.targetId;
      if (!targetId) throw new Error('无法打开 Gemini 用量页');

      let page = null;
      for (let i = 0; i < 30 && !page; i += 1) {
        await sleep(400);
        const list = await getJson(`${this.cdpUrl}/json/list`, 4000);
        page = list.find((item) => item.id === targetId && item.webSocketDebuggerUrl) || null;
      }
      if (!page) throw new Error('无法打开 Gemini 用量页');

      let text = '';
      for (let i = 0; i < 24; i += 1) {
        await sleep(500);
        const result = await rpc(page.webSocketDebuggerUrl, 'Runtime.evaluate', {
          expression: 'document.body ? document.body.innerText : ""',
          returnByValue: true
        }, 6000);
        text = String(result?.result?.value || '');
        if (/已使用|Used\s*\d+%/i.test(text)) break;
      }
      if (!/已使用|Used\s*\d+%/i.test(text)) {
        throw new Error('用量页没有加载出数据（可能未登录 Gemini）');
      }

      const parsed = parseUsageText(text, Date.now());
      if (!parsed.windows.length) throw new Error('未能从用量页解析出额度');
      this.current = {
        ok: true,
        error: null,
        stale: false,
        source: 'web',
        fetchedAt: Date.now(),
        plan: parsed.plan,
        email: parsed.email,
        primary: parsed.fiveHour || parsed.weekly || parsed.windows[0],
        windows: parsed.windows
      };
      this.lastError = null;
    } catch (error) {
      this.lastError = String(error?.message || error);
      if (this.current) this.current = { ...this.current, stale: true };
    } finally {
      if (targetId && browserWs) {
        try {
          await rpc(browserWs, 'Target.closeTarget', { targetId }, 6000);
        } catch {
          // 标签页关闭失败不影响数据。
        }
      }
      this.loading = false;
      if (this.queued) {
        this.queued = false;
        void this.refresh(true);
      }
    }
  }
}

module.exports = { GeminiWebQuota, parseUsageText };
