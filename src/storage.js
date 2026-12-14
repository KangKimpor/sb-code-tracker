export const LS_DEVICE = "sbGrabDeviceId";
export const LS_REQUEST = "sbGrabLastRequest";
export const LS_STAFF_NAME = "sbGrabStaffName";

export function readLocal(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function writeLocal(key, value) {
  try { localStorage.setItem(key, value); } catch { /* remembering is a nicety, never a requirement */ }
}

let sessionDeviceId = null;
export function getDeviceId() {
  let id = readLocal(LS_DEVICE) || sessionDeviceId;
  if (!id) {
    id = (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
    writeLocal(LS_DEVICE, id);
  }
  sessionDeviceId = id;
  return id;
}

export function readLastRequest() {
  const raw = readLocal(LS_REQUEST);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (v && typeof v.monthKey === "string" && typeof v.ts === "number") return v;
    return null;
  } catch { return null; }
}

export function readRememberedStaffName() {
  const raw = readLocal(LS_STAFF_NAME);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
