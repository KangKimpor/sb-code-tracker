import { toMs } from "./security.js";

export const STATUS = { AVAILABLE: "available", TAKEN: "taken" };

// Reuse Intl.DateTimeFormat instances across renders (avoids recreating formatters per row).
const DATE_FMT = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short" });
const TIME_FMT = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const TIME_SEC_FMT = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const MONTH_LONG_FMT = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" });
const MONTH_SHORT_FMT = new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric" });
const DAY_MONTH_FMT = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

const monthLongCache = new Map();
const monthShortCache = new Map();

export function formatTime(ts) {
  const ms = toMs(ts);
  if (!ms) return "";
  const d = new Date(ms);
  return DATE_FMT.format(d) + " " + TIME_FMT.format(d);
}

export function formatTimeShort(ts) {
  const ms = toMs(ts);
  if (!ms) return "";
  const d = new Date(ms);
  return DATE_FMT.format(d) + " " + TIME_SEC_FMT.format(d);
}

export function monthKeyOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

// Staff months use ICT (UTC+7) regardless of the device's timezone.
export function currentMonthKey() {
  return new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 7);
}

export function shiftMonthKey(key, delta) {
  const [y, m] = key.split("-").map(Number);
  if (!y || !m) return key;
  return monthKeyOf(new Date(y, m - 1 + delta, 1));
}

export function monthLabel(key) {
  if (monthLongCache.has(key)) return monthLongCache.get(key);
  const [y, m] = key.split("-").map(Number);
  if (!y || !m) return key;
  const label = MONTH_LONG_FMT.format(new Date(y, m - 1, 1));
  monthLongCache.set(key, label);
  return label;
}

export function monthLabelShort(key) {
  if (monthShortCache.has(key)) return monthShortCache.get(key);
  const [y, m] = key.split("-").map(Number);
  if (!y || !m) return key;
  const label = MONTH_SHORT_FMT.format(new Date(y, m - 1, 1));
  monthShortCache.set(key, label);
  return label;
}

export function partitionCodes(list, month) {
  const live = [], staged = [], stale = [], unlabelled = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c.monthKey) { unlabelled.push(c); live.push(c); }
    else if (c.monthKey === month) live.push(c);
    else if (c.monthKey > month) staged.push(c);
    else stale.push(c);
  }
  return { live, staged, stale, unlabelled };
}

export function monthExpiry(month) {
  const [y, m] = month.split("-").map(Number);
  if (!y || !m) return { text: "", urgent: false, days: null, label: "" };
  const last = new Date(y, m, 0);
  const label = DAY_MONTH_FMT.format(last);
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000);
  if (currentMonthKey() !== month) return { text: `Valid until ${label}`, urgent: false, days: null, label };
  const days = last.getDate() - now.getUTCDate();
  if (days <= 0) return { text: `Expire today (${label})`, urgent: true, days, label };
  if (days === 1) return { text: `Expire tomorrow (${label})`, urgent: true, days, label };
  return { text: `Expire in ${days} days (${label})`, urgent: days <= 3, days, label };
}

export function maskCode(code) {
  const visible = Math.min(5, Math.ceil(code.length / 2));
  return code.slice(0, visible) + "\u2022".repeat(Math.max(code.length - visible, 1));
}

export function describeDrops(list) {
  return [...new Set(list.map(c => c.monthKey || "~"))].sort()
    .map(key => (key === "~" ? "unlabelled" : monthLabelShort(key)))
    .join(", ");
}

export function groupByMonth(list, fallback) {
  const groups = new Map();
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const key = c.monthKey || fallback;
    let bucket = groups.get(key);
    if (!bucket) { bucket = []; groups.set(key, bucket); }
    bucket.push(c);
  }
  return [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}
