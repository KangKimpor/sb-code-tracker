import { STATUS } from "./formatters.js";

export function codesFromSnapshot(snapshot) {
  return snapshot.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export function isLiveForMonth(code, month) {
  return Boolean(code) && (!code.monthKey || code.monthKey === month);
}

export function findNextAvailableCode(codes, month, excludeId = null) {
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i];
    if (c.id === excludeId) continue;
    if (c.status === STATUS.AVAILABLE && isLiveForMonth(c, month)) return c;
  }
  return null;
}

export function reconcileTakeTarget(takeModal, codes, month, isAdmin) {
  if (!takeModal) return { status: "idle", target: null, notice: "" };
  const current = codes.find(c => c.id === takeModal.id);
  if (current && current.status === STATUS.AVAILABLE && isLiveForMonth(current, month)) {
    return { status: "ok", target: takeModal, notice: "" };
  }
  const next = findNextAvailableCode(codes, month, takeModal.id);
  if (!isAdmin && next) {
    return {
      status: "switched",
      target: { id: next.id, code: next.code },
      notice: "That code was just taken — switched to the next available code.",
    };
  }
  if (isAdmin && next) {
    return {
      status: "taken",
      target: takeModal,
      next: { id: next.id, code: next.code },
      notice: "This code was just claimed by someone else.",
    };
  }
  return {
    status: "empty",
    target: takeModal,
    notice: "All codes for this month have just been claimed.",
  };
}

export function isContestedClaimError(err) {
  return Boolean(err && (err.message === "already_taken" || err.code === "permission-denied"));
}

export function isCacheOnlySnapshot(metadata) {
  return Boolean(metadata && metadata.fromCache && !metadata.hasPendingWrites);
}
