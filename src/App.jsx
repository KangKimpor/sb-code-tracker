// Version 1.4.0
import { useState, useEffect, useRef, useMemo, useCallback, lazy, Suspense } from "react";
import "./App.css";

import { suggestDeviceName } from "./deviceNames";
import { toMs } from "./security.js";
import { unavailableInventory } from "./codeLoadState.js";
import { claimCode } from "./claimCode.js";
import { db, codesRef, releaseHistRef, topupReqRef, log } from "./firebase.js";
import {
  LS_REQUEST,
  LS_STAFF_NAME,
  writeLocal,
  getDeviceId,
  readLastRequest,
  readRememberedStaffName,
} from "./storage.js";
import {
  STATUS,
  currentMonthKey,
  shiftMonthKey,
  monthLabel,
  monthLabelShort,
  partitionCodes,
  monthExpiry,
  groupByMonth,
} from "./formatters.js";
import {
  codesFromSnapshot,
  findNextAvailableCode,
  reconcileTakeTarget,
  isContestedClaimError,
  isCacheOnlySnapshot,
} from "./freshness.js";
import CodeRow from "./CodeRow.jsx";
import TakeModal from "./TakeModal.jsx";
import { Analytics } from "@vercel/analytics/react";
import {
  onSnapshot,
  addDoc,
  updateDoc,
  doc,
  query,
  orderBy,
  limit,
  where,
  serverTimestamp,
  getDocsFromServer,
} from "firebase/firestore";

const CodeManager = lazy(() => import("./CodeManager.jsx"));

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const REQUEST_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const LOW_STOCK_THRESHOLD = 3;
const STAGE_REMINDER_DAYS = 7;
const RESUME_RECONNECT_MS = 25 * 1000;
const FOCUS_SYNC_MIN_AGE_MS = 15 * 1000;
const COLD_CACHE_FALLBACK_MS = 800;

// ⚠️ NOT A SECURITY BOUNDARY. Vite inlines every VITE_* variable into the public
// bundle at build time; this only prevents accidental clicks on admin controls.
const ADMIN_PIN = import.meta.env.VITE_ADMIN_PIN || "782945";

const FILTERS = [
  { k: "available", l: "Available" },
  { k: "taken", l: "Taken" },
  { k: "all", l: "All" },
];

export default function App() {
  useEffect(() => {
    try { window.Telegram?.WebApp?.ready?.(); } catch { /* older host */ }
  }, []);

  const [codes, setCodes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [connError, setConnError] = useState(false);
  const [codesSubscription, setCodesSubscription] = useState(0);
  const [isStale, setIsStale] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [filter, setFilter] = useState("available");
  const [isAdmin, setIsAdmin] = useState(false);
  const [optimistic, setOptimistic] = useState({});

  // Modals
  const [pinModal, setPinModal] = useState(false);
  const [pin, setPin] = useState("");
  const [pinError, setPinError] = useState("");

  const [takeModal, setTakeModal] = useState(null);
  const [takeInitName, setTakeInitName] = useState("");
  const [takeError, setTakeError] = useState("");
  const [takeNotice, setTakeNotice] = useState("");
  const [claimingId, setClaimingId] = useState(null);
  const [revealedCode, setRevealedCode] = useState(null);

  const [releaseConfirm, setReleaseConfirm] = useState(null);
  const [codeManager, setCodeManager] = useState(false);

  // Month scoping
  const [nowMonth, setNowMonth] = useState(currentMonthKey);
  const [dropMonth, setDropMonth] = useState(currentMonthKey);

  // Top-up requests (admin only)
  const [topupRequests, setTopupRequests] = useState([]);
  const [lastRequest, setLastRequest] = useState(readLastRequest);
  const [requestBusy, setRequestBusy] = useState(false);

  const [pullState, setPullState] = useState("idle");

  // Mutable refs for fast, tear-down-free event handlers and async callbacks
  const pageRef = useRef(null);
  const codesListening = useRef(false);
  const codesLatestRef = useRef(codes);
  codesLatestRef.current = codes;
  const pendingClaims = useRef(new Set());
  const inFlightSyncRef = useRef(null);
  const lastServerSyncRef = useRef(0);
  const hiddenAtRef = useRef(0);
  const coldFallbackTimerRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (coldFallbackTimerRef.current) clearTimeout(coldFallbackTimerRef.current);
    };
  }, []);

  const refreshBlocked = requestBusy || Boolean(claimingId) || Object.keys(optimistic).length > 0;
  const refreshBlockedRef = useRef(refreshBlocked);
  refreshBlockedRef.current = refreshBlocked;

  // Toggle root modal-open class instead of CSS :has(.overlay) for zero selector invalidation.
  const hasOpenModal = Boolean(pinModal || takeModal || revealedCode || releaseConfirm || (codeManager && isAdmin));
  useEffect(() => {
    document.documentElement.classList.toggle("modal-open", hasOpenModal);
    document.body.classList.toggle("modal-open", hasOpenModal);
    return () => {
      document.documentElement.classList.remove("modal-open");
      document.body.classList.remove("modal-open");
    };
  }, [hasOpenModal]);

  // Deduplicated server fetch: forces an immediate fresh read from Firestore servers
  // so users always see the latest available codes after backgrounding, reconnects, or races.
  const syncFromServer = useCallback((options = {}) => {
    const { reviveListener = false, timeoutMs = 8000 } = options;
    if (!navigator.onLine) {
      setIsStale(true);
      setIsSyncing(false);
      return Promise.reject(new Error("offline"));
    }
    if (inFlightSyncRef.current) return inFlightSyncRef.current;

    setIsSyncing(true);
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Sync timed out")), timeoutMs);
    });

    const run = Promise.race([getDocsFromServer(codesRef), timeout])
      .then(snapshot => {
        if (!mountedRef.current) return codesLatestRef.current;
        const fresh = codesFromSnapshot(snapshot);
        setCodes(fresh);
        setLoading(false);
        setConnError(false);
        setIsStale(false);
        lastServerSyncRef.current = Date.now();
        if (coldFallbackTimerRef.current) {
          clearTimeout(coldFallbackTimerRef.current);
          coldFallbackTimerRef.current = null;
        }
        if (reviveListener || !codesListening.current) {
          setCodesSubscription(value => value + 1);
        }
        return fresh;
      })
      .finally(() => {
        clearTimeout(timer);
        inFlightSyncRef.current = null;
        if (mountedRef.current) setIsSyncing(false);
      });

    inFlightSyncRef.current = run;
    return run;
  }, []);

  const syncFromServerRef = useRef(syncFromServer);
  syncFromServerRef.current = syncFromServer;

  // Firebase real-time listener: codes (always on)
  useEffect(() => {
    codesListening.current = true;
    const unsub = onSnapshot(codesRef, { includeMetadataChanges: true }, snap => {
      const nextCodes = codesFromSnapshot(snap);
      const cacheOnly = isCacheOnlySnapshot(snap.metadata);
      setCodes(nextCodes);
      setLoading(false);
      setConnError(false);
      setIsStale(Boolean(snap.metadata.fromCache && !navigator.onLine));

      if (cacheOnly && navigator.onLine) {
        setIsSyncing(true);
        // If the real-time stream is slow to deliver a server ack on cold open,
        // force a server fetch so stale IndexedDB cache is replaced immediately.
        if (!coldFallbackTimerRef.current) {
          coldFallbackTimerRef.current = setTimeout(() => {
            coldFallbackTimerRef.current = null;
            if (mountedRef.current && lastServerSyncRef.current === 0 && navigator.onLine) {
              syncFromServerRef.current().catch(() => {});
            }
          }, COLD_CACHE_FALLBACK_MS);
        }
      } else if (!snap.metadata.fromCache) {
        lastServerSyncRef.current = Date.now();
        setIsSyncing(false);
        if (coldFallbackTimerRef.current) {
          clearTimeout(coldFallbackTimerRef.current);
          coldFallbackTimerRef.current = null;
        }
      }
    }, err => {
      console.error("codes listener failed:", err);
      codesListening.current = false;
      setLoading(false);
      setConnError(true);
      setIsSyncing(false);
    });
    return () => {
      codesListening.current = false;
      unsub();
    };
  }, [codesSubscription]);

  // Foreground resume, bfcache restore, and network reconnect sync:
  // Mobile browsers & Telegram webviews suspend WebChannel sockets in the background.
  // Pulling directly from Firestore servers on resume guarantees fresh available codes immediately.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAtRef.current = Date.now();
        return;
      }
      if (document.visibilityState === "visible") {
        const awayMs = hiddenAtRef.current ? Date.now() - hiddenAtRef.current : 0;
        hiddenAtRef.current = 0;
        const shouldRevive = awayMs >= RESUME_RECONNECT_MS || !codesListening.current;
        syncFromServerRef.current({ reviveListener: shouldRevive }).catch(() => {});
      }
    };
    const onOnline = () => {
      setIsStale(false);
      syncFromServerRef.current({ reviveListener: true }).catch(() => {});
    };
    const onOffline = () => {
      setIsStale(true);
      setIsSyncing(false);
    };
    const onPageShow = (event) => {
      if (event.persisted) {
        syncFromServerRef.current({ reviveListener: true }).catch(() => {});
      }
    };
    const onFocus = () => {
      if (Date.now() - lastServerSyncRef.current >= FOCUS_SYNC_MIN_AGE_MS) {
        syncFromServerRef.current().catch(() => {});
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Pull-to-refresh gesture: bound once on mount with zero tear-down churn and
  // GPU layer promotion only while actively pulling or settling back.
  useEffect(() => {
    const page = pageRef.current;
    if (!page) return;
    let start = null;
    let distance = 0;
    let frame = null;
    let timer = null;
    let settleTimer = null;
    let disposed = false;
    let refreshing = false;
    let currentState = "idle";

    const updatePullState = (next) => {
      if (currentState !== next) {
        currentState = next;
        setPullState(next);
      }
    };
    const blocked = () => refreshBlockedRef.current || document.documentElement.classList.contains("modal-open");
    const paint = () => {
      if (distance > 0) page.style.setProperty("--pull-distance", `${distance}px`);
      else page.style.removeProperty("--pull-distance");
    };
    const syncMove = () => {
      if (window.scrollY <= 0) page.addEventListener("touchmove", move, { passive: false });
      else page.removeEventListener("touchmove", move);
    };
    const detach = () => {
      document.removeEventListener("touchend", end);
      document.removeEventListener("touchcancel", cancel);
    };
    const clearLayerLater = () => {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        if (!disposed && !start && !refreshing && distance === 0) {
          page.classList.remove("is-pull-active");
        }
      }, 320);
    };
    const reset = (immediate = false) => {
      detach();
      start = null;
      const hadDistance = distance > 0;
      distance = 0;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      page.classList.remove("is-pulling");
      paint();
      if (immediate || !hadDistance) page.classList.remove("is-pull-active");
      else clearLayerLater();
      updatePullState("idle");
    };
    function move(event) {
      if (!start) return;
      if (event.touches.length !== 1 || blocked() || window.scrollY > 0 || !event.cancelable) {
        reset();
        return;
      }
      const dy = event.touches[0].clientY - start.y;
      const dx = event.touches[0].clientX - start.x;
      if (dy < 0 || Math.abs(dx) > Math.abs(dy)) {
        reset();
        return;
      }
      event.preventDefault();
      clearTimeout(settleTimer);
      distance = 96 * (1 - Math.exp(-Math.max(0, dy - 6) / 120));
      page.classList.add("is-pull-active", "is-pulling");
      updatePullState(distance >= 64 ? "ready" : distance > 0 ? "pulling" : "idle");
      if (frame === null) frame = requestAnimationFrame(() => { frame = null; paint(); });
    }
    function end(event) {
      if (distance > 0 && event.cancelable) event.preventDefault();
      if (distance < 64 || event.touches.length > 0 || blocked() || window.scrollY > 0) {
        reset();
        return;
      }
      detach();
      start = null;
      refreshing = true;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      distance = 64;
      page.classList.remove("is-pulling");
      page.classList.add("is-pull-active");
      paint();
      updatePullState("refreshing");

      const started = performance.now();
      syncFromServerRef.current({ reviveListener: !codesListening.current, timeoutMs: 8000 })
        .then(() => {
          if (!disposed) updatePullState("updated");
        })
        .catch(() => {
          if (!disposed) updatePullState("failed");
        })
        .finally(() => {
          if (disposed) return;
          timer = setTimeout(() => {
            refreshing = false;
            reset();
          }, Math.max(300, 560 - (performance.now() - started)));
        });
    }
    function cancel() { reset(); }
    function begin(event) {
      if (refreshing) return;
      reset(true);
      if (event.touches.length !== 1 || window.scrollY > 0 || blocked()
          || event.target.closest("input, textarea, select, [contenteditable]")) return;
      start = { x: event.touches[0].clientX, y: event.touches[0].clientY };
      document.addEventListener("touchend", end, { passive: false });
      document.addEventListener("touchcancel", cancel, { passive: true });
    }

    page.addEventListener("touchstart", begin, { passive: true });
    window.addEventListener("scroll", syncMove, { passive: true });
    syncMove();
    return () => {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(settleTimer);
      page.removeEventListener("touchstart", begin);
      page.removeEventListener("touchmove", move);
      window.removeEventListener("scroll", syncMove);
      detach();
      if (frame !== null) cancelAnimationFrame(frame);
      page.classList.remove("is-pulling", "is-pull-active");
      page.style.removeProperty("--pull-distance");
    };
  }, []);

  // Firebase real-time listener: top-up requests (admin only)
  useEffect(() => {
    if (!isAdmin) return;
    const cutoff = Date.now() - MONTH_MS;
    const q = query(topupReqRef, where("ts", ">", cutoff), orderBy("ts", "desc"), limit(200));
    const unsub = onSnapshot(q, snap => {
      setTopupRequests(snap.docs.map(d => ({ id: d.id, ...d.data() })));
    }, err => console.error("top-up requests listener failed:", err));
    return () => { unsub(); setTopupRequests([]); };
  }, [isAdmin]);

  // Month boundary ticker (1-minute granularity; no-op when month is unchanged)
  useEffect(() => {
    const t = setInterval(() => {
      const key = currentMonthKey();
      setNowMonth(prev => (prev === key ? prev : key));
    }, 60000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    setDropMonth(prev => (prev < nowMonth ? nowMonth : prev));
  }, [nowMonth]);

  // Real-time protection while the Take modal is open:
  // If someone else claims the currently open code before this user taps Claim,
  // auto-switch staff to the next available code (or warn if none left) immediately.
  const takeStatus = useMemo(() => {
    if (!takeModal || revealedCode || claimingId) {
      return { status: "ok", target: takeModal, notice: "", next: null };
    }
    return reconcileTakeTarget(takeModal, codes, nowMonth, isAdmin);
  }, [takeModal, revealedCode, claimingId, codes, nowMonth, isAdmin]);

  useEffect(() => {
    if (!takeModal || revealedCode || claimingId) return;
    if (takeStatus.status === "switched" && takeStatus.target) {
      setTakeModal(takeStatus.target);
      setTakeNotice(takeStatus.notice);
      setTakeError("");
    } else if (takeStatus.status === "taken" || takeStatus.status === "empty") {
      setTakeNotice(takeStatus.notice);
    }
  }, [takeModal, revealedCode, claimingId, takeStatus]);

  // Escape closes whichever lightweight modal is open (CodeManager handles its own Escape)
  const closeTakeModal = useCallback(() => {
    if (claimingId) return;
    setTakeModal(null);
    setRevealedCode(null);
    setTakeError("");
    setTakeNotice("");
  }, [claimingId]);

  useEffect(() => {
    if (codeManager && isAdmin) return;
    const onKey = e => {
      if (e.key !== "Escape") return;
      if (releaseConfirm) setReleaseConfirm(null);
      else if (takeModal || revealedCode) closeTakeModal();
      else if (pinModal) { setPinModal(false); setPin(""); setPinError(""); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [codeManager, isAdmin, releaseConfirm, takeModal, revealedCode, pinModal, closeTakeModal]);

  // ── Actions ──
  const handlePin = () => {
    if (pin === ADMIN_PIN) { setIsAdmin(true); setPinModal(false); setPin(""); setPinError(""); }
    else { setPinError("Incorrect PIN. Try again."); setPin(""); }
  };

  const handleOpenTake = useCallback((id, code) => {
    const remembered = readRememberedStaffName();
    setTakeInitName(suggestDeviceName(getDeviceId(), remembered, codesLatestRef.current));
    setTakeError("");
    setTakeNotice("");
    setRevealedCode(null);
    setTakeModal({ id, code });
  }, []);

  const handleOpenRelease = useCallback((item) => {
    setReleaseConfirm({
      id: item.id,
      code: item.code,
      takenBy: item.takenBy,
      takenAt: item.takenAt,
      takenDevice: item.takenDevice,
    });
  }, []);

  const handleSwitchToNext = useCallback(() => {
    if (!takeStatus.next) return;
    setTakeModal(takeStatus.next);
    setTakeNotice("Switched to the next available code.");
    setTakeError("");
  }, [takeStatus.next]);

  // Server-confirmed claim: never reveal a code until Firestore confirms this user won it,
  // eliminating duplicate code reveals and accidental code reuse during concurrent claims.
  const takeCode = useCallback(async (id, name) => {
    if (pendingClaims.current.has(id)) return;
    if (!navigator.onLine) {
      setTakeError("You're offline. Reconnect to claim this code.");
      return;
    }
    pendingClaims.current.add(id);
    setClaimingId(id);
    setTakeError("");
    setTakeNotice("");
    const deviceId = getDeviceId();

    try {
      const row = codesLatestRef.current.find(c => c.id === id);
      const claimedCode = await claimCode(db, row, name, deviceId, nowMonth, () => {
        setOptimistic(prev => ({
          ...prev,
          [id]: { status: STATUS.TAKEN, takenBy: name, takenAt: Date.now(), takenDevice: deviceId },
        }));
      });
      writeLocal(LS_STAFF_NAME, JSON.stringify({ deviceId, name }));
      setRevealedCode({ id, code: claimedCode, name });
      log("take", name + " took " + claimedCode);
    } catch (err) {
      console.error("Code claim failed:", err);
      if (isContestedClaimError(err)) {
        let fresh = codesLatestRef.current;
        try {
          fresh = await syncFromServer();
        } catch {
          // Fall back to latest snapshot in memory
        }
        const next = findNextAvailableCode(fresh, nowMonth, id);
        if (!isAdmin && next) {
          setTakeModal({ id: next.id, code: next.code });
          setTakeNotice("That code was just claimed by someone else. Ready with the next available code — tap Claim.");
          setTakeError("");
        } else if (next) {
          setTakeError("This code was just claimed by someone else.");
        } else {
          setTakeError("All codes for this month have just been claimed.");
        }
      } else {
        setTakeError("Could not save this claim. Please try again.");
      }
    } finally {
      pendingClaims.current.delete(id);
      setClaimingId(current => (current === id ? null : current));
      setOptimistic(prev => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  }, [nowMonth, isAdmin, syncFromServer]);

  const requestSent = Boolean(lastRequest)
    && lastRequest.monthKey === nowMonth
    && Date.now() - lastRequest.ts < REQUEST_COOLDOWN_MS;

  const requestTopup = async () => {
    if (requestBusy || requestSent) return;
    setRequestBusy(true);
    const entry = { monthKey: nowMonth, ts: Date.now(), deviceId: getDeviceId() };
    try {
      await addDoc(topupReqRef, entry);
      const mine = { monthKey: entry.monthKey, ts: entry.ts };
      setLastRequest(mine);
      writeLocal(LS_REQUEST, JSON.stringify(mine));
    } catch (err) {
      console.error("requestTopup failed:", err);
      alert("Could not send the request. Please try again, or tell an admin directly.");
    } finally {
      setRequestBusy(false);
    }
  };

  const releaseCode = async (id) => {
    const code = releaseConfirm?.code;
    const by = releaseConfirm?.takenBy;
    const takenAt = releaseConfirm?.takenAt;
    const takenDevice = releaseConfirm?.takenDevice;
    setOptimistic(p => ({ ...p, [id]: { status: STATUS.AVAILABLE, takenBy: null, takenAt: null, takenDevice: null } }));
    setReleaseConfirm(null);
    try {
      await updateDoc(doc(db, "codes", id), { status: STATUS.AVAILABLE, takenBy: null, takenAt: null, takenDevice: null });
      if (code) {
        await addDoc(releaseHistRef, {
          code, takenBy: by || "-", takenAt: takenAt || null, takenDevice: takenDevice || null, releasedAt: serverTimestamp(),
        }).catch(err => console.error("release history write failed:", err));
      }
      log("release", `Released ${code}${by ? ` from ${by}` : ""}`);
    } catch (err) {
      console.error("release failed:", err);
      alert("Failed to release code. Please try again.");
    } finally {
      setOptimistic(p => { const n = { ...p }; delete n[id]; return n; });
    }
  };

  // ── Memoized derived state ──
  const { live: liveCodes, staged: stagedCodes, stale: staleCodes, unlabelled: unlabelledCodes } = useMemo(
    () => partitionCodes(codes, nowMonth),
    [codes, nowMonth],
  );

  const stagedDrops = useMemo(() => groupByMonth(stagedCodes, nowMonth), [stagedCodes, nowMonth]);

  const merged = useMemo(() => {
    const hasOpt = Object.keys(optimistic).length > 0;
    if (!hasOpt) return liveCodes;
    return liveCodes.map(c => (optimistic[c.id] ? { ...c, ...optimistic[c.id], _opt: true } : c));
  }, [liveCodes, optimistic]);

  const filtered = useMemo(() => {
    if (filter === "available") return merged.filter(c => c.status === STATUS.AVAILABLE);
    if (filter === "taken") return merged.filter(c => c.status === STATUS.TAKEN);
    return [...merged].sort((a, b) => (toMs(b.takenAt) || b.createdAt || 0) - (toMs(a.takenAt) || a.createdAt || 0));
  }, [merged, filter]);

  const total = merged.length;
  const avail = useMemo(() => {
    let count = 0;
    for (let i = 0; i < merged.length; i++) {
      if (merged[i].status === STATUS.AVAILABLE) count++;
    }
    return count;
  }, [merged]);

  const expiry = useMemo(() => monthExpiry(nowMonth), [nowMonth]);
  const unavailable = unavailableInventory(loading, connError, total);

  const monthRequests = useMemo(
    () => topupRequests.filter(r => r.monthKey === nowMonth),
    [topupRequests, nowMonth],
  );
  const waitingCount = useMemo(
    () => new Set(monthRequests.map(r => r.deviceId || r.id)).size,
    [monthRequests],
  );

  const canRequestTopup = !loading && !connError && !isAdmin && avail === 0;

  const adminAlerts = useMemo(() => {
    if (!isAdmin || loading || connError) return [];
    const alerts = [];
    if (total > 0 && avail === 0) {
      alerts.push({
        key: "out",
        level: "urgent",
        title: `All ${total} codes claimed`,
        sub: `Nothing is left for ${monthLabel(nowMonth)}. Adding more tops up the live pool and deletes nothing.`,
        action: "Add codes",
        dropTo: nowMonth,
      });
    } else if (total > 0 && avail <= LOW_STOCK_THRESHOLD) {
      alerts.push({
        key: "low",
        level: "warn",
        title: `Only ${avail} code${avail === 1 ? "" : "s"} left`,
        sub: `${avail} of ${total} still available for ${monthLabel(nowMonth)}. Top up before it runs dry.`,
        action: "Add codes",
        dropTo: nowMonth,
      });
    }

    const nextMonth = shiftMonthKey(nowMonth, 1);
    const nextMonthStaged = stagedCodes.filter(c => c.monthKey === nextMonth).length;
    if (expiry.days !== null && expiry.days <= STAGE_REMINDER_DAYS && nextMonthStaged === 0) {
      alerts.push({
        key: "unstaged",
        level: "warn",
        title: `Nothing staged for ${monthLabelShort(nextMonth)}`,
        sub: `These codes stop working after ${expiry.label}. Without a staged drop the tracker is empty on the 1st.`,
        action: `Stage ${monthLabelShort(nextMonth)}`,
        dropTo: nextMonth,
      });
    }
    return alerts;
  }, [isAdmin, loading, connError, total, avail, nowMonth, stagedCodes, expiry]);

  const emptyState = useMemo(() => {
    if (unavailable) return { icon: "↻", title: unavailable.title, sub: unavailable.detail };
    if (liveCodes.length === 0) {
      let sub;
      if (stagedDrops.length) {
        const [nextKey, nextCodes] = stagedDrops[0];
        sub = `${nextCodes.length} code(s) ready for ${monthLabel(nextKey)}. They go live on the 1st.`;
      } else if (staleCodes.length) {
        sub = isAdmin
          ? `${staleCodes.length} expired code(s) are hidden because they no longer work. Add this month's codes via Manage Codes.`
          : "Last month's codes have stopped working. Ask an admin to add this month's codes.";
      } else {
        sub = isAdmin ? "Add codes via Manage Codes" : "Ask an admin to add this month's codes";
      }
      return { icon: "📅", title: `No codes for ${monthLabel(nowMonth)}`, sub };
    }
    if (filter === "available") {
      return { icon: "✓", title: "All codes taken", sub: "Every code for this month has been claimed" };
    }
    return { icon: "🔍", title: "No results", sub: "Try changing your filter" };
  }, [unavailable, liveCodes.length, stagedDrops, staleCodes.length, isAdmin, nowMonth, filter]);

  const liveChipState = connError || isStale ? "offline" : isSyncing || loading ? "syncing" : "live";
  const liveChipLabel = connError ? "Reconnect" : isStale ? "Offline" : isSyncing || loading ? "Syncing…" : "Live";

  const handleManualSync = useCallback(() => {
    if (isSyncing) return;
    syncFromServer({ reviveListener: connError || !codesListening.current }).catch(() => {});
  }, [isSyncing, connError, syncFromServer]);

  const closeCodeManager = useCallback(() => setCodeManager(false), []);

  const canClaimTarget = takeStatus.status === "ok" || takeStatus.status === "switched";

  return (
    <>
      <div className="page" ref={pageRef}>
        <div className={`pull-refresh ${pullState !== "idle" ? "visible" : ""} ${pullState === "refreshing" ? "refreshing" : ""}`} role="status" aria-live="polite">
          <span className="pull-refresh-icon" aria-hidden="true"></span>
          <span>
            {pullState === "refreshing" ? "Refreshing..."
              : pullState === "updated" ? "Updated"
                : pullState === "failed" ? "Couldn't refresh. Showing saved codes."
                  : pullState === "ready" ? "Release to refresh"
                    : "Pull down to refresh"}
          </span>
        </div>

        {/* ── HEADER ── */}
        <nav className="topbar">
          <button
            type="button"
            className="logo-wrap"
            onClick={() => isAdmin ? setIsAdmin(false) : setPinModal(true)}
            title={isAdmin ? "Exit Admin" : "Admin Login"}
            aria-label={isAdmin ? "Exit Admin" : "Admin Login"}
          >
            <img src="/singbuild-logo.png" alt="Singbuild" width="682" height="185" className="logo-img" draggable="false" />
          </button>
          <div className="topbar-right">
            <button
              type="button"
              className={`live-chip ${liveChipState}`}
              onClick={handleManualSync}
              disabled={isSyncing}
              title="Tap to refresh latest available codes"
              aria-label={`Sync status: ${liveChipLabel}. Tap to refresh.`}
            >
              <span className="live-dot" aria-hidden="true"></span>
              {liveChipLabel}
            </button>
          </div>
          <div className="brand-meta">
            {isAdmin && (
              <span className="pill admin">Admin</span>
            )}
            {isAdmin && stagedCodes.length > 0 && (
              <span className="pill sched" title={`${stagedCodes.length} code(s) staged for a future month`}>
                <span className="pill-dot"></span>{stagedCodes.length} scheduled
              </span>
            )}
            {isAdmin && waitingCount > 0 && (
              <span className="pill req" title={`${waitingCount} staff member(s) have asked for more codes this month`}>
                <span className="pill-dot"></span>{waitingCount} waiting
              </span>
            )}
          </div>
        </nav>

        {connError && (
          <div className="conn-banner">
            {codes.length ? "Connection lost. Showing last known data." : "Could not connect. Please retry to load your codes."}{" "}
            <button onClick={() => syncFromServer({ reviveListener: true }).catch(() => {})}>Retry</button>
          </div>
        )}
        {!connError && isStale && (
          <div className="conn-banner">
            Offline. Showing last known data. Take may not work until you reconnect.
          </div>
        )}

        <div className="main">
          {/* ── ADMIN ALERTS ── */}
          {adminAlerts.length > 0 && (
            <div className="admin-alerts">
              {adminAlerts.map(a => (
                <div key={a.key} className={`admin-alert ${a.level}`}>
                  <span className="admin-alert-ico">!</span>
                  <div className="admin-alert-main">
                    <div className="admin-alert-title">{a.title}</div>
                    <div className="admin-alert-sub">{a.sub}</div>
                  </div>
                  <button className="admin-alert-btn"
                    onClick={() => { setDropMonth(a.dropTo); setCodeManager(true); }}>
                    {a.action}
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* ── AVAILABILITY ── */}
          <div className="hero">
            <div className="hero-headline">
              <div key={`${avail}-${total}`} className={`hero-num${avail === 0 ? " none" : ""}`}>
                {unavailable ? unavailable.title : total === 0 ? `No codes for ${monthLabel(nowMonth)}` : <>
                  <span className="hero-count">
                    <span className="hero-count-value">{avail}</span>
                    <span className="hero-count-total">of {total}</span>
                  </span>
                  <span className="hero-count-label">{total === 1 ? "code" : "codes"}</span>
                </>}
              </div>
            </div>
            {(total === 0 || canRequestTopup) && (
              <div className="hero-details">
                {total === 0 && (
                  <div className="hero-sub">
                    {unavailable ? unavailable.detail : stagedDrops.length
                      ? `${stagedDrops[0][1].length} ready for ${monthLabel(stagedDrops[0][0])}`
                      : "Waiting for this month's codes"}
                  </div>
                )}
                {canRequestTopup && (
                  <button
                    className={`btn-topup${requestSent ? " sent" : ""}`}
                    onClick={requestTopup}
                    disabled={requestSent || requestBusy}
                  >
                    {requestSent ? "Admin notified ✓" : requestBusy ? "Sending…" : "Tell admin we're out"}
                  </button>
                )}
                {canRequestTopup && requestSent && (
                  <div className="topup-note">More codes get added when the admin sees this.</div>
                )}
              </div>
            )}
          </div>

          {/* ── TOOLBAR ── */}
          <div className="toolbar">
            <div className="seg-ctrl">
              {FILTERS.map(f => (
                <button key={f.k} className={`seg ${filter === f.k ? "active" : ""}`} onClick={() => setFilter(f.k)}>
                  {f.l}
                </button>
              ))}
            </div>
            {isAdmin && (
              <button className="btn-mgr" onClick={() => setCodeManager(true)}>
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                  <circle cx="8" cy="8" r="2" fill="#fff"/>
                  <path d="M8 1v2M8 13v2M1 8h2M13 8h2M2.93 2.93l1.41 1.41M11.66 11.66l1.41 1.41M2.93 13.07l1.41-1.41M11.66 4.34l1.41-1.41" stroke="#fff" strokeWidth="1.5" strokeLinecap="round"/>
                </svg>
                Manage Codes
              </button>
            )}
          </div>

          {/* ── CODE LIST ── */}
          <div className="card">
            <div className="t-body">
              {loading && (
                <div className="t-loading">
                  <div className="spinner"></div>
                  <span className="t-loading-text">Connecting…</span>
                </div>
              )}
              {!loading && filtered.length === 0 && (
                <div className="t-empty">
                  <div className="t-empty-icon">{emptyState.icon}</div>
                  <div className="t-empty-title">{emptyState.title}</div>
                  <div className="t-empty-sub">{emptyState.sub}</div>
                </div>
              )}
              {!loading && filtered.length > 0 && (
                <div className="t-body-inner" key={filter}>
                  {filtered.map(c => (
                    <CodeRow
                      key={c.id}
                      item={c}
                      isAdmin={isAdmin}
                      onTake={handleOpenTake}
                      onRelease={handleOpenRelease}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ── PIN MODAL ── */}
      {pinModal && (
        <div className="overlay" onClick={() => { setPinModal(false); setPin(""); setPinError(""); }}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="m-head">
              <div className="m-title">Admin Login</div>
              <div className="m-sub">Enter your PIN to access admin controls.</div>
            </div>
            <input className="pin-inp" type="password" inputMode="numeric"
              maxLength={6} placeholder="••••" value={pin}
              onChange={e => { setPin(e.target.value); setPinError(""); }}
              onKeyDown={e => e.key === "Enter" && handlePin()} autoFocus />
            <div className="pin-err">{pinError}</div>
            <div className="m-actions">
              <button className="btn-sec" onClick={() => { setPinModal(false); setPin(""); setPinError(""); }}>Cancel</button>
              <button className="btn-pri blue" onClick={handlePin}>Enter</button>
            </div>
          </div>
        </div>
      )}

      {/* ── TAKE MODAL ── */}
      {(takeModal || revealedCode) && (
        <TakeModal
          takeModal={takeModal}
          initialStaffName={takeInitName}
          revealedCode={revealedCode}
          takeError={takeError}
          takeNotice={takeNotice}
          isClaiming={Boolean(claimingId)}
          canClaimTarget={canClaimTarget}
          onClaim={takeCode}
          onSwitchNext={takeStatus.status === "taken" && takeStatus.next ? handleSwitchToNext : null}
          onClose={closeTakeModal}
        />
      )}

      {/* ── RELEASE CONFIRM ── */}
      {releaseConfirm && (
        <div className="overlay" onClick={() => setReleaseConfirm(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="m-head">
              <div className="m-title">Release Code?</div>
              <div className="m-sub">This will make the code available again.</div>
            </div>
            <div className="confirm-chip release">
              <div className="confirm-chip-label">Code to release</div>
              <div className="confirm-chip-code">{releaseConfirm.code}</div>
              {releaseConfirm.takenBy && (
                <div className="confirm-chip-by">Held by <strong>{releaseConfirm.takenBy}</strong></div>
              )}
            </div>
            <div className="m-actions">
              <button className="btn-sec" onClick={() => setReleaseConfirm(null)}>Cancel</button>
              <button className="btn-pri orange" onClick={() => releaseCode(releaseConfirm.id)}>Release</button>
            </div>
          </div>
        </div>
      )}

      {/* ── LAZY-LOADED CODE MANAGER (ADMIN ONLY) ── */}
      {codeManager && isAdmin && (
        <Suspense fallback={
          <div className="overlay">
            <div className="modal" style={{ textAlign: "center", padding: "36px 24px" }}>
              <div className="spinner" style={{ margin: "0 auto 10px" }}></div>
              <div className="t-loading-text">Loading Code Manager…</div>
            </div>
          </div>
        }>
          <CodeManager
            codes={codes}
            liveCodes={liveCodes}
            stagedCodes={stagedCodes}
            staleCodes={staleCodes}
            unlabelledCodes={unlabelledCodes}
            stagedDrops={stagedDrops}
            nowMonth={nowMonth}
            dropMonth={dropMonth}
            setDropMonth={setDropMonth}
            monthRequests={monthRequests}
            waitingCount={waitingCount}
            onClose={closeCodeManager}
          />
        </Suspense>
      )}

      <Analytics />
    </>
  );
}
