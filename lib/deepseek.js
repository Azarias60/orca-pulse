'use strict';

const fs = require('fs');
const https = require('https');
const { URL } = require('url');
const { asNumber, round, beijingDayKey } = require('./util');

function readApiKey(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const match = text.match(/DEEPSEEK_API_KEY\s*:\s*["']?([^"'\s#]+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

class DeepSeekBalance {
  constructor(config) {
    this.config = config;
    this.lastFetch = 0;
    this.loading = false;
    this.historyPath = config.historyPath || null;
    this.history = this.loadHistory();
    this.value = {
      ok: false,
      available: null,
      cny: null,
      usd: null,
      updatedAt: null,
      error: '尚未刷新',
      currency: 'CNY'
    };
  }

  loadHistory() {
    if (!this.historyPath) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      const cutoff = Date.now() - 14 * 86400000;
      return parsed.filter((item) => item && Number.isFinite(item.at) && Number.isFinite(item.cny) && item.at >= cutoff);
    } catch {
      return [];
    }
  }

  saveHistory() {
    if (!this.historyPath) return;
    try {
      fs.mkdirSync(require('path').dirname(this.historyPath), { recursive: true });
      fs.writeFileSync(this.historyPath, JSON.stringify(this.history));
    } catch {
      // 余额历史只是辅助口径，写失败不影响主功能。
    }
  }

  record(cny) {
    if (!Number.isFinite(cny)) return;
    const now = Date.now();
    const last = this.history[this.history.length - 1];
    if (last && now - last.at < 60000 && last.cny === cny) return;
    this.history.push({ at: now, cny });
    const cutoff = now - 14 * 86400000;
    this.history = this.history.filter((item) => item.at >= cutoff).slice(-5000);
    this.saveHistory();
  }

  spendToday(now = Date.now()) {
    const day = beijingDayKey(now);
    const samples = this.history.filter((item) => beijingDayKey(item.at) === day);
    if (!samples.length || this.value.cny == null) {
      return {
        available: false,
        cny: null,
        samples: samples.length,
        since: samples[0]?.at || null,
        baselineCny: null,
        currentCny: this.value.cny
      };
    }
    const baseline = samples[0];
    const delta = round(baseline.cny - this.value.cny, 2);
    return {
      available: samples.length > 1 || delta > 0,
      cny: Math.max(0, delta),
      topUpCny: delta < 0 ? Math.abs(delta) : 0,
      samples: samples.length,
      since: baseline.at,
      baselineCny: baseline.cny,
      currentCny: this.value.cny
    };
  }

  get() {
    return {
      ...this.value,
      spendToday: this.spendToday()
    };
  }

  refresh(force = false) {
    const now = Date.now();
    if (this.loading) return;
    if (!force && now - this.lastFetch < this.config.balanceRefreshMs) return;
    this.loading = true;
    this.lastFetch = now;

    const key = readApiKey(this.config.credentialsPath);
    if (!key) {
      this.loading = false;
      this.value = {
        ...this.value,
        ok: false,
        error: `未找到 DEEPSEEK_API_KEY（${this.config.credentialsPath}）`
      };
      return;
    }

    let url;
    try {
      url = new URL('/user/balance', this.config.apiBase);
    } catch (error) {
      this.loading = false;
      this.value = { ...this.value, ok: false, error: `API 地址无效：${error.message}` };
      return;
    }

    const req = https.get(url, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${key}`
      },
      timeout: 10000
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        this.loading = false;
        if (res.statusCode !== 200) {
          this.value = {
            ...this.value,
            ok: false,
            error: `余额接口 HTTP ${res.statusCode}`,
            updatedAt: Date.now()
          };
          return;
        }
        try {
          const payload = JSON.parse(body);
          const list = Array.isArray(payload.balance_infos) ? payload.balance_infos : [];
          const cny = list.find((item) => item.currency === 'CNY');
          const usd = list.find((item) => item.currency === 'USD');
          this.value = {
            ok: true,
            available: Boolean(payload.is_available),
            cny: cny ? round(asNumber(cny.total_balance), 2) : null,
            usd: usd ? round(asNumber(usd.total_balance), 2) : null,
            updatedAt: Date.now(),
            error: null,
            currency: cny ? 'CNY' : 'USD'
          };
          this.record(this.value.cny);
        } catch (error) {
          this.value = {
            ...this.value,
            ok: false,
            error: `余额响应解析失败：${error.message}`,
            updatedAt: Date.now()
          };
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (error) => {
      this.loading = false;
      this.value = {
        ...this.value,
        ok: false,
        error: `余额请求失败：${error.message}`,
        updatedAt: Date.now()
      };
    });
  }
}

module.exports = { DeepSeekBalance, readApiKey };
