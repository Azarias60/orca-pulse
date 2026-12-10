'use strict';

const os = require('os');
const path = require('path');

function expandEnv(value) {
  if (!value || typeof value !== 'string') return value;
  return value
    .replace(/%([^%]+)%/g, (_, name) => process.env[name] || '')
    .replace(/^~(?=$|[\\/])/, os.homedir());
}

function resolvePath(value, fallback) {
  const raw = value && String(value).trim() ? value : fallback;
  return path.resolve(expandEnv(raw));
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function sum(list, pick) {
  let total = 0;
  for (const item of list) total += asNumber(pick(item), 0);
  return total;
}

function ratio(part, whole) {
  if (!whole) return 0;
  return part / whole;
}

const BEIJING_OFFSET = 8 * 60 * 60 * 1000;

function beijingDate(ms) {
  return new Date(asNumber(ms) + BEIJING_OFFSET);
}

function beijingDayKey(ms) {
  return beijingDate(ms).toISOString().slice(0, 10);
}

function beijingParts(ms) {
  const d = beijingDate(ms);
  return {
    date: d.toISOString().slice(0, 10),
    weekday: d.getUTCDay(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes()
  };
}

function lastDayKeys(count, now = Date.now()) {
  const keys = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    keys.push(beijingDayKey(now - i * 86400000));
  }
  return keys;
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round((asNumber(value) + Number.EPSILON) * factor) / factor;
}

function safeFilePart(value) {
  return String(value || '').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
}

module.exports = {
  expandEnv,
  resolvePath,
  asNumber,
  clamp,
  sum,
  ratio,
  beijingDayKey,
  beijingParts,
  lastDayKeys,
  round,
  safeFilePart,
  BEIJING_OFFSET
};
