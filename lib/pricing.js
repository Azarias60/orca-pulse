'use strict';

const {
  asNumber,
  ratio,
  round,
  beijingParts,
  beijingDayKey,
  lastDayKeys
} = require('./util');

function normalizePricing(input = {}) {
  const models = {};
  for (const [name, prices] of Object.entries(input.models || {})) {
    models[name] = {
      cacheHit: asNumber(prices.cacheHit),
      cacheMiss: asNumber(prices.cacheMiss),
      output: asNumber(prices.output)
    };
  }
  return {
    currency: input.currency || 'CNY',
    offPeakMultiplier: asNumber(input.offPeakMultiplier, 0.5),
    peakHours: Array.isArray(input.peakHours) ? input.peakHours : [[9, 12], [14, 18]],
    holidays: new Set(Array.isArray(input.holidays) ? input.holidays : []),
    models
  };
}

function isPeak(ms, pricing) {
  const { date, weekday, hour } = beijingParts(ms);
  if (weekday === 0 || weekday === 6) return false;
  if (pricing.holidays.has(date)) return false;
  return pricing.peakHours.some(([start, end]) => hour >= start && hour < end);
}

function priceStep(step, pricing) {
  const model = step.model || 'deepseek-flash';
  const rates = pricing.models[model] || pricing.models['deepseek-flash'];
  const tier = isPeak(step.time, pricing) ? 'peak' : 'off-peak';
  if (!rates) {
    return { costCny: null, tier, rates: null, pricedAs: null };
  }
  const multiplier = tier === 'peak' ? 1 : pricing.offPeakMultiplier;
  const cacheMiss = asNumber(step.input) * rates.cacheMiss;
  const cacheHit = asNumber(step.cacheRead) * rates.cacheHit;
  const output = asNumber(step.output) * rates.output;
  const costCny = ((cacheMiss + cacheHit + output) / 1e6) * multiplier;
  return {
    costCny,
    tier,
    rates: {
      cacheHit: round(rates.cacheHit * multiplier, 4),
      cacheMiss: round(rates.cacheMiss * multiplier, 4),
      output: round(rates.output * multiplier, 4)
    },
    pricedAs: rates === pricing.models[model] ? model : 'deepseek-flash'
  };
}

function emptyTotals() {
  return {
    steps: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    total: 0,
    costCny: 0,
    unpricedSteps: 0
  };
}

function addStep(totals, step) {
  totals.steps += 1;
  totals.input += asNumber(step.input);
  totals.cacheRead += asNumber(step.cacheRead);
  totals.cacheWrite += asNumber(step.cacheWrite);
  totals.output += asNumber(step.output);
  totals.total += asNumber(step.total);
  if (step.costCny == null) totals.unpricedSteps += 1;
  else totals.costCny += step.costCny;
}

function finishTotals(totals) {
  const prompt = totals.input + totals.cacheRead;
  return {
    ...totals,
    costCny: round(totals.costCny, 6),
    cacheHitRate: ratio(totals.cacheRead, prompt),
    prompt
  };
}

function summarize(steps, now = Date.now()) {
  const todayKey = beijingDayKey(now);
  const weekStart = now - 7 * 86400000;
  const today = emptyTotals();
  const week = emptyTotals();
  const all = emptyTotals();

  for (const step of steps) {
    addStep(all, step);
    if (step.time >= weekStart) addStep(week, step);
    if (beijingDayKey(step.time) === todayKey) addStep(today, step);
  }

  return {
    today: finishTotals(today),
    week: finishTotals(week),
    all: finishTotals(all),
    todayKey
  };
}

function dailySeries(steps, now, days = 7) {
  const keys = lastDayKeys(days, now);
  const byDay = new Map(keys.map((key) => [key, {
    date: key,
    steps: 0,
    input: 0,
    cacheRead: 0,
    output: 0,
    tokens: 0,
    costCny: 0
  }]));

  for (const step of steps) {
    const key = beijingDayKey(step.time);
    const bucket = byDay.get(key);
    if (!bucket) continue;
    bucket.steps += 1;
    bucket.input += asNumber(step.input);
    bucket.cacheRead += asNumber(step.cacheRead);
    bucket.output += asNumber(step.output);
    bucket.tokens += asNumber(step.total);
    bucket.costCny += asNumber(step.costCny);
  }

  return keys.map((key) => {
    const bucket = byDay.get(key);
    bucket.costCny = round(bucket.costCny, 6);
    return bucket;
  });
}

module.exports = {
  normalizePricing,
  isPeak,
  priceStep,
  summarize,
  dailySeries,
  emptyTotals
};
