/* eslint-disable react/prop-types */
import { useState, useEffect, useMemo, useCallback } from "react";
import {
  addDoc, deleteDoc, doc, onSnapshot, query, orderBy, limit, where,
  getDocs, writeBatch, Timestamp,
} from "firebase/firestore";
import { db, codesRef, logsRef, releaseHistRef, topupReqRef, log } from "./firebase.js";
import { toMs, csvSafe } from "./security.js";
import {
  STATUS,
  formatTime,
  formatTimeShort,
  monthLabel,
  monthLabelShort,
  shiftMonthKey,
  describeDrops,
} from "./formatters.js";

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

async function deleteIdsIn(collName, ids) {
  for (let i = 0; i < ids.length; i += 400) {
    const batch = writeBatch(db);
    ids.slice(i, i + 400).forEach(id => batch.delete(doc(db, collName, id)));
    await batch.commit();
  }
}

async function deleteDocsInChunks(docsToDelete) {
  for (let i = 0; i < docsToDelete.length; i += 400) {
    const batch = writeBatch(db);
    docsToDelete.slice(i, i + 400).forEach(d => batch.delete(d.ref));
    await batch.commit();
  }
  return docsToDelete.length;
}

export default function CodeManager({
  codes,
  liveCodes,
  stagedCodes,
  staleCodes,
  unlabelledCodes,
  stagedDrops,
  nowMonth,
  dropMonth,
  setDropMonth,
  monthRequests,
  waitingCount,
  onClose,
}) {
  const [mgrScreen, setMgrScreen] = useState(null);
  const [newCode, setNewCode] = useState("");
  const [bulkText, setBulkText] = useState("");
  const [selectedCodes, setSelectedCodes] = useState(() => new Set());
  const [bulkDelConfirm, setBulkDelConfirm] = useState(false);
  const [mgrCodeFilter, setMgrCodeFilter] = useState("all");
  const [dropDelConfirm, setDropDelConfirm] = useState(null);
  const [releaseHistory, setReleaseHistory] = useState([]);
  const [actLog, setActLog] = useState([]);

  // Lazy Firestore listeners: only active while Code Manager is mounted.
  useEffect(() => {
    const cutoff = Date.now() - MONTH_MS;
    const q = query(logsRef, where("ts", ">", cutoff), orderBy("ts", "desc"), limit(200));
    const unsub = onSnapshot(q, snap => {
      setActLog(snap.docs.map(d => ({ id: d.id, ...d.data() })));
    }, err => console.error("activity log listener failed:", err));
    return () => unsub();
  }, []);

  useEffect(() => {
    const cutoff = Date.now() - MONTH_MS;
    const q = query(releaseHistRef, where("releasedAt", ">", Timestamp.fromMillis(cutoff)), orderBy("releasedAt", "desc"), limit(200));
    const unsub = onSnapshot(q, snap => {
      setReleaseHistory(snap.docs.map(d => ({ id: d.id, ...d.data() })));
    }, err => console.error("release history listener failed:", err));
    return () => unsub();
  }, []);

  // Escape backs out of confirmations -> sub-screen -> closes Code Manager.
  useEffect(() => {
    const onKey = e => {
      if (e.key !== "Escape") return;
      if (dropDelConfirm) setDropDelConfirm(null);
      else if (bulkDelConfirm) setBulkDelConfirm(false);
      else if (mgrScreen) setMgrScreen(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dropDelConfirm, bulkDelConfirm, mgrScreen, onClose]);

  const monthOptions = useMemo(() => [0, 1].map(n => shiftMonthKey(nowMonth, n)), [nowMonth]);

  const managerCodes = useMemo(() => [...codes].sort((a, b) => {
    const ka = a.monthKey || "", kb = b.monthKey || "";
    if (ka !== kb) return ka < kb ? -1 : 1;
    return (a.createdAt || 0) - (b.createdAt || 0);
  }), [codes]);

  const liveIds = useMemo(() => new Set(liveCodes.map(c => c.id)), [liveCodes]);
  const stagedIds = useMemo(() => new Set(stagedCodes.map(c => c.id)), [stagedCodes]);

  const visibleManagerCodes = useMemo(
    () => mgrCodeFilter === "all" ? managerCodes : managerCodes.filter(c => c.status === mgrCodeFilter),
    [managerCodes, mgrCodeFilter],
  );

  const selectedCodeItems = useMemo(
    () => bulkDelConfirm ? codes.filter(c => selectedCodes.has(c.id)) : [],
    [bulkDelConfirm, codes, selectedCodes],
  );

  const addCode = async () => {
    const t = newCode.trim().toUpperCase();
    const month = dropMonth;
    if (!t || codes.some(c => c.code === t && (c.monthKey || nowMonth) === month)) { setNewCode(""); return; }
    setNewCode("");
    try {
      await addDoc(codesRef, {
        code: t, status: STATUS.AVAILABLE, takenBy: null, takenAt: null,
        createdAt: Date.now(), monthKey: month,
      });
      if (month === nowMonth) log("add", `${t} added`);
      else log("schedule", `${t} scheduled for ${monthLabelShort(month)}`);
    } catch (err) {
      console.error("addCode failed:", err);
      setNewCode(t);
      alert("Failed to add code. Please try again.");
    }
  };

  const addBulk = async () => {
    const month = dropMonth;
    const lines = bulkText.split(/[\n,]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
    const existing = new Set(codes.filter(c => (c.monthKey || nowMonth) === month).map(c => c.code));
    const toAdd = [...new Set(lines)].filter(c => !existing.has(c));
    if (!toAdd.length) { setBulkText(""); return; }
    setBulkText("");
    try {
      const base = Date.now();
      for (let i = 0; i < toAdd.length; i += 400) {
        const batch = writeBatch(db);
        toAdd.slice(i, i + 400).forEach((code, j) => {
          batch.set(doc(codesRef), {
            code, status: STATUS.AVAILABLE, takenBy: null, takenAt: null,
            createdAt: base + i + j,
            monthKey: month,
          });
        });
        await batch.commit();
      }
      if (month === nowMonth) log("bulk", `${toAdd.length} code(s) bulk-added`);
      else log("schedule", `${toAdd.length} code(s) scheduled for ${monthLabelShort(month)}`);
    } catch (err) {
      console.error("addBulk failed:", err);
      setBulkText(toAdd.join("\n"));
      alert("Failed to add codes. Please try again.");
    }
  };

  const clearTopupRequests = async () => {
    const ids = monthRequests.map(r => r.id);
    if (!ids.length) return;
    if (!confirm(`Clear ${ids.length} top-up request(s) for ${monthLabel(nowMonth)}?`)) return;
    try {
      await deleteIdsIn("topupRequests", ids);
      log("request", `Cleared ${ids.length} top-up request(s) for ${monthLabelShort(nowMonth)}`);
    } catch (err) {
      console.error("clearTopupRequests failed:", err);
      alert("Failed to clear the requests. Please try again.");
    }
  };

  const deleteCode = async (id) => {
    const c = codes.find(x => x.id === id);
    setSelectedCodes(p => { const n = new Set(p); n.delete(id); return n; });
    try {
      await deleteDoc(doc(db, "codes", id));
      if (c) log("delete", `Deleted ${c.code}`);
    } catch (err) {
      console.error("deleteCode failed:", err);
      alert("Failed to delete code. Please try again.");
    }
  };

  const bulkDelete = async () => {
    const ids = [...selectedCodes];
    const idSet = new Set(ids);
    const names = codes.filter(c => idSet.has(c.id)).map(c => c.code);
    const preview = names.slice(0, 5).join(", ") + (names.length > 5 ? ` +${names.length - 5} more` : "");
    setSelectedCodes(new Set());
    setBulkDelConfirm(false);
    try {
      await deleteIdsIn("codes", ids);
      log("bulk", `Deleted ${ids.length} code(s): ${preview}`);
    } catch (err) {
      console.error("bulkDelete failed:", err);
      alert("Failed to delete some codes. Please refresh and try again.");
    }
  };

  const clearStale = async () => {
    const ids = staleCodes.map(c => c.id);
    if (!ids.length) return;
    const from = describeDrops(staleCodes);
    if (!confirm(`Remove ${ids.length} expired code(s) from ${from}? They no longer work. This cannot be undone.`)) return;
    try {
      await deleteIdsIn("codes", ids);
      log("expire", `Cleared ${ids.length} expired code(s) from ${from}`);
      alert(`✓ Removed ${ids.length} expired code(s).`);
    } catch (err) {
      console.error("clearStale failed:", err);
      alert("Failed to remove expired codes. Please try again.");
    }
  };

  const labelUnlabelled = async () => {
    const targets = unlabelledCodes;
    if (!targets.length) return;
    if (!confirm(`Assign ${targets.length} code(s) to ${monthLabel(nowMonth)}? They stay live for the rest of the month, then get removed automatically when it ends.`)) return;
    try {
      for (let i = 0; i < targets.length; i += 400) {
        const batch = writeBatch(db);
        targets.slice(i, i + 400).forEach(c => batch.update(doc(db, "codes", c.id), { monthKey: nowMonth }));
        await batch.commit();
      }
      log("schedule", `Assigned ${targets.length} existing code(s) to ${monthLabelShort(nowMonth)}`);
      alert(`✓ ${targets.length} code(s) assigned to ${monthLabel(nowMonth)}.`);
    } catch (err) {
      console.error("labelUnlabelled failed:", err);
      alert("Failed to assign a month to those codes. Please try again.");
    }
  };

  const removeUnlabelled = async () => {
    const ids = unlabelledCodes.map(c => c.id);
    if (!ids.length) return;
    if (!confirm(`Remove ${ids.length} code(s) that have no drop month? This cannot be undone.`)) return;
    try {
      await deleteIdsIn("codes", ids);
      log("delete", `Removed ${ids.length} code(s) with no drop month`);
      alert(`✓ Removed ${ids.length} code(s).`);
    } catch (err) {
      console.error("removeUnlabelled failed:", err);
      alert("Failed to remove those codes. Please try again.");
    }
  };

  const deleteDrop = async () => {
    const { monthKey, ids } = dropDelConfirm || {};
    if (!ids || !ids.length) { setDropDelConfirm(null); return; }
    setDropDelConfirm(null);
    setSelectedCodes(prev => { const n = new Set(prev); ids.forEach(id => n.delete(id)); return n; });
    try {
      await deleteIdsIn("codes", ids);
      log("delete", `Deleted scheduled drop for ${monthLabelShort(monthKey)}: ${ids.length} code(s)`);
    } catch (err) {
      console.error("deleteDrop failed:", err);
      alert("Failed to delete the scheduled drop. Please try again.");
    }
  };

  const toggleSel = useCallback(id => {
    setSelectedCodes(p => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; });
  }, []);
  const selAll = () => setSelectedCodes(new Set(codes.map(c => c.id)));
  const selAvail = () => setSelectedCodes(new Set(codes.filter(c => c.status === STATUS.AVAILABLE).map(c => c.id)));
  const selTaken = () => setSelectedCodes(new Set(codes.filter(c => c.status === STATUS.TAKEN).map(c => c.id)));
  const selNone = () => setSelectedCodes(new Set());

  const clearOldLogs = async () => {
    if (!confirm("Delete all activity logs, release history, and top-up requests older than 30 days? This cannot be undone.")) return;
    const cutoff = Date.now() - MONTH_MS;
    try {
      const logSnap = await getDocs(query(logsRef, where("ts", "<", cutoff)));
      const logCount = await deleteDocsInChunks(logSnap.docs);

      const relSnap = await getDocs(query(releaseHistRef, where("releasedAt", "<", Timestamp.fromMillis(cutoff))));
      const relCount = await deleteDocsInChunks(relSnap.docs);

      const reqSnap = await getDocs(query(topupReqRef, where("ts", "<", cutoff)));
      const reqCount = await deleteDocsInChunks(reqSnap.docs);

      log("delete", `Cleared ${logCount} old log entry(ies), ${relCount} old release record(s), and ${reqCount} old top-up request(s), older than 30 days`);
      alert(`✓ Deleted ${logCount} old log entries, ${relCount} old release records, and ${reqCount} old top-up requests.`);
    } catch (err) {
      console.error("Clear logs failed:", err);
      alert("Failed to clear logs. Try again.");
    }
  };

  const exportCSV = () => {
    const rows = [["Code", "Drop", "Drop Status", "Status", "Taken By", "Taken At", "Released At"]];
    codes.forEach(c => {
      rows.push([
        csvSafe(c.code),
        c.monthKey || "",
        liveIds.has(c.id) ? "live" : stagedIds.has(c.id) ? "scheduled" : "old",
        c.status,
        csvSafe(c.takenBy || ""),
        toMs(c.takenAt) ? new Date(toMs(c.takenAt)).toISOString() : "",
        "",
      ]);
    });
    if (releaseHistory.length) {
      rows.push([]);
      rows.push(["--- Release History ---"]);
      rows.push(["Code", "Taken By", "Taken At", "Released At"]);
      releaseHistory.forEach(r => {
        rows.push([
          csvSafe(r.code),
          csvSafe(r.takenBy),
          toMs(r.takenAt) ? new Date(toMs(r.takenAt)).toISOString() : "",
          toMs(r.releasedAt) ? new Date(toMs(r.releasedAt)).toISOString() : "",
        ]);
      });
    }
    const csv = rows.map(r => r.map(v => `"${csvSafe(v).replace(/"/g, '""')}"`).join(",")).join("\n");
    try {
      const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `codes-export-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      log("export", `CSV exported: ${codes.length} codes`);
    } catch (err) {
      console.error("CSV export failed:", err);
      alert("Failed to export CSV. Please try again.");
    }
  };

  return (
    <>
      <div className="overlay" onClick={onClose}>
        <div className="modal wide" onClick={e => e.stopPropagation()}>
          {!mgrScreen && (
            <>
              <div className="m-head">
                <div className="m-title">Code Manager</div>
                <div className="m-sub">Add, schedule, review, and remove codes.</div>
              </div>

              {monthRequests.length > 0 && (
                <div className="mgr-list">
                  <div className="mgr-alert-row">
                    <div className="mgr-alert-ico">!</div>
                    <div className="mgr-alert-main">
                      <div className="mgr-alert-title">
                        {waitingCount === 1
                          ? "1 person is waiting for a code"
                          : `${waitingCount} people are waiting for a code`}
                      </div>
                      <div className="mgr-alert-sub">
                        {`Last asked ${formatTimeShort(monthRequests[0].ts)}. `}
                        {`Add codes for ${monthLabel(nowMonth)} below, then clear this.`}
                      </div>
                    </div>
                    <button className="mgr-alert-btn" onClick={clearTopupRequests}>Clear</button>
                  </div>
                </div>
              )}

              <div className="mgr-label">Drop Month</div>
              <div className="mgr-list">
                <div className="mgr-row-static">
                  <select className="f-select" value={dropMonth} onChange={e => setDropMonth(e.target.value)}>
                    {monthOptions.map(key => (
                      <option key={key} value={key}>
                        {monthLabel(key)}{key === nowMonth ? " (live now)" : ""}
                      </option>
                    ))}
                  </select>
                  <div className={`drop-note${dropMonth === nowMonth ? "" : " sched"}`}>
                    {dropMonth === nowMonth
                      ? "Codes added below go live straight away, alongside the ones already there."
                      : `Codes added below stay hidden until 1 ${monthLabel(dropMonth)}, when they take over and this month's codes are removed automatically.`}
                  </div>
                </div>
              </div>

              {stagedDrops.length > 0 && (
                <div className="mgr-list">
                  {stagedDrops.map(([key, list]) => (
                    <div key={key} className="mgr-row-static">
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <span className="bdg sched"><span className="bdg-dot"></span>Staged</span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div className="sched-month">{monthLabel(key)}</div>
                          <div className="sched-meta">
                            {`${list.length} code(s) · goes live 1 ${monthLabel(key)}`}
                          </div>
                        </div>
                        <button className="btn-del"
                          onClick={() => setDropDelConfirm({ monthKey: key, ids: list.map(c => c.id) })}>
                          Delete
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="mgr-label">Add Codes</div>
              <div className="mgr-list">
                <div className="mgr-row-static">
                  <div className="mgr-inline-add">
                    <input className="f-input" type="text" placeholder="e.g. SB-001"
                      value={newCode} onChange={e => setNewCode(e.target.value)}
                      onKeyDown={e => e.key === "Enter" && addCode()} />
                    <button className="btn-add" onClick={addCode}>Add</button>
                  </div>
                </div>
                <button className="mgr-row" onClick={() => setMgrScreen("bulk")}>
                  <span className="mgr-row-title">Bulk Add Codes</span>
                  <span className="mgr-chevron">
                    <svg width="8" height="13" viewBox="0 0 8 13" fill="none">
                      <path d="M1 1l5.5 5.5L1 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                  </span>
                </button>
              </div>

              {staleCodes.length > 0 && (
                <div className="mgr-list">
                  <div className="mgr-alert-row muted">
                    <div className="mgr-alert-ico muted">i</div>
                    <div className="mgr-alert-main">
                      <div className="mgr-alert-title muted">{describeDrops(staleCodes)}</div>
                      <div className="mgr-alert-sub">
                        {"Hidden from staff already. "}
                        {liveCodes.length === 0
                          ? "Removed automatically once this month has codes."
                          : "Cleanup runs automatically. Use this if it hasn't caught up."}
                      </div>
                    </div>
                    <button className="mgr-alert-btn" onClick={clearStale}>Clear Now</button>
                  </div>
                </div>
              )}

              {unlabelledCodes.length > 0 && (
                <div className="mgr-list">
                  <div className="mgr-alert-row muted">
                    <div className="mgr-alert-ico muted">?</div>
                    <div className="mgr-alert-main">
                      <div className="mgr-alert-title muted">{unlabelledCodes.length} code(s) with no drop month</div>
                      <div className="mgr-alert-sub">
                        {"Treated as live and never auto-removed. Assign if these are this month's, or remove if leftovers."}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                      <button className="mgr-alert-btn" onClick={labelUnlabelled}>
                        Assign to {monthLabelShort(nowMonth)}
                      </button>
                      <button className="mgr-alert-btn" onClick={removeUnlabelled}>Remove</button>
                    </div>
                  </div>
                </div>
              )}

              <div className="mgr-label">Code Inventory</div>
              <div className="mgr-list">
                <button className="mgr-row" onClick={() => setMgrScreen("codes")}>
                  <span className="mgr-row-title">All Codes</span>
                  <span className="mgr-row-trail">
                    {codes.length}
                    <span className="mgr-chevron">
                      <svg width="8" height="13" viewBox="0 0 8 13" fill="none">
                        <path d="M1 1l5.5 5.5L1 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    </span>
                  </span>
                </button>
              </div>

              <div className="mgr-label">History</div>
              <div className="mgr-list">
                <button className="mgr-row" onClick={() => setMgrScreen("activity")}>
                  <span className="mgr-row-title">Activity Log</span>
                  <span className="mgr-row-trail">
                    {actLog.length}
                    <span className="mgr-chevron">
                      <svg width="8" height="13" viewBox="0 0 8 13" fill="none">
                        <path d="M1 1l5.5 5.5L1 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    </span>
                  </span>
                </button>
                <button className="mgr-row" onClick={() => setMgrScreen("history")}>
                  <span className="mgr-row-title">Release History</span>
                  <span className="mgr-row-trail">
                    {releaseHistory.length}
                    <span className="mgr-chevron">
                      <svg width="8" height="13" viewBox="0 0 8 13" fill="none">
                        <path d="M1 1l5.5 5.5L1 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    </span>
                  </span>
                </button>
              </div>

              <button className="btn-export-csv" onClick={exportCSV}>
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                  <path d="M8 1v9M8 10l-3-3M8 10l3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                  <path d="M2 12h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                </svg>
                Export CSV
              </button>

              <button className="btn-clear-logs" onClick={clearOldLogs}>
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                  <path d="M2 4h12M6.5 7v5M9.5 7v5M3 4l1 10a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1l1-10M7 4V3a1 1 0 0 1 1-1h1a1 1 0 0 1 1 1v1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                Clear Old Logs (30d+)
              </button>

              <button className="btn-sec" style={{ width: "100%", padding: 11, borderRadius: "var(--r-sm)", marginTop: 8 }}
                onClick={onClose}>
                Close
              </button>
            </>
          )}

          {mgrScreen === "bulk" && (
            <>
              <button className="mgr-back" onClick={() => setMgrScreen(null)}>
                <svg width="8" height="13" viewBox="0 0 8 13" fill="none">
                  <path d="M7 1L1.5 6.5L7 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                Code Manager
              </button>
              <div className="m-head">
                <div className="m-title">Bulk Add</div>
                <div className="m-sub">One code per line or comma-separated. Duplicates skipped.</div>
              </div>
              <textarea className="bulk-ta" placeholder={"SB-001\nSB-002\nSB-003"}
                value={bulkText} onChange={e => setBulkText(e.target.value)} autoFocus />
              <button className="btn-bulk" disabled={!bulkText.trim()} onClick={() => { addBulk(); setMgrScreen(null); }}>
                Add All Codes
              </button>
            </>
          )}

          {mgrScreen === "codes" && (
            <>
              <button className="mgr-back" onClick={() => setMgrScreen(null)}>
                <svg width="8" height="13" viewBox="0 0 8 13" fill="none">
                  <path d="M7 1L1.5 6.5L7 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                Code Manager
              </button>
              <div className="m-head">
                <div className="m-title">All Codes</div>
                <div className="m-sub">{codes.length} code(s) total.</div>
              </div>

              <div className="seg-ctrl">
                <button className={mgrCodeFilter === "all" ? "active" : ""} onClick={() => setMgrCodeFilter("all")}>All</button>
                <button className={mgrCodeFilter === "available" ? "active" : ""} onClick={() => setMgrCodeFilter("available")}>Available</button>
                <button className={mgrCodeFilter === "taken" ? "active" : ""} onClick={() => setMgrCodeFilter("taken")}>Taken</button>
              </div>

              {selectedCodes.size > 0 && (
                <div className="sel-toolbar">
                  <span className="sel-count">{selectedCodes.size} selected</span>
                  <div className="sel-toolbar-actions">
                    <button className="btn-textlink" onClick={selNone}>Clear</button>
                    <button className="btn-del-sel" onClick={() => setBulkDelConfirm(true)}>
                      Delete
                    </button>
                  </div>
                </div>
              )}
              <div className="sel-quick-row">
                <button className="btn-textlink" onClick={selAll}>Select All</button>
                <button className="btn-textlink" onClick={selAvail}>Select Available</button>
                <button className="btn-textlink" onClick={selTaken}>Select Taken</button>
              </div>

              {codes.length === 0
                ? <div className="list-empty">No codes yet.</div>
                : (
                  <div className="code-list">
                    {visibleManagerCodes.map(c => {
                      const state = liveIds.has(c.id) ? "" : stagedIds.has(c.id) ? "sched" : "exp";
                      const isTaken = c.status === STATUS.TAKEN;
                      return (
                        <div key={c.id} className={`cl-item ${selectedCodes.has(c.id) ? "sel" : ""}`}
                          onClick={() => toggleSel(c.id)}>
                          <div className="cl-check">
                            <svg className="cl-check-ico" width="10" height="10" viewBox="0 0 10 10" fill="none">
                              <path d="M2 5L4.2 7.5L8 3" stroke="white" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                            </svg>
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div className="cl-name-row">
                              <span className="cl-name">{c.code}</span>
                              {state && (
                                <span className={`cl-tag ${state}`}>{state === "sched" ? "Staged" : "Old"}</span>
                              )}
                            </div>
                            <div className="cl-meta">
                              {c.monthKey ? monthLabelShort(c.monthKey) : "No drop month"}
                              {" · "}
                              {isTaken ? `Taken by ${c.takenBy || "-"} · ${formatTime(c.takenAt)}` : "Available"}
                            </div>
                          </div>
                          <span className={`cl-status ${isTaken ? "taken" : "avail"}`}>
                            <span className="cl-status-dot"></span>
                            {isTaken ? "Taken" : "Free"}
                          </span>
                          <button className="btn-del" onClick={e => { e.stopPropagation(); deleteCode(c.id); }}>Delete</button>
                        </div>
                      );
                    })}
                  </div>
                )
              }
            </>
          )}

          {mgrScreen === "activity" && (
            <>
              <button className="mgr-back" onClick={() => setMgrScreen(null)}>
                <svg width="8" height="13" viewBox="0 0 8 13" fill="none">
                  <path d="M7 1L1.5 6.5L7 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                Code Manager
              </button>
              <div className="m-head">
                <div className="m-title">Activity Log</div>
                <div className="m-sub">Last 200 entries, 30 days.</div>
              </div>
              {actLog.length === 0
                ? <div className="act-empty">No activity yet.</div>
                : (
                  <div className="act-log tall">
                    {actLog.map(a => (
                      <div key={a.id} className="act-item">
                        <span className={`act-dot ${a.type}`}></span>
                        <span className="act-text">{a.text}</span>
                        <span className="act-time">{formatTimeShort(a.ts)}</span>
                      </div>
                    ))}
                  </div>
                )
              }
            </>
          )}

          {mgrScreen === "history" && (
            <>
              <button className="mgr-back" onClick={() => setMgrScreen(null)}>
                <svg width="8" height="13" viewBox="0 0 8 13" fill="none">
                  <path d="M7 1L1.5 6.5L7 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                Code Manager
              </button>
              <div className="m-head">
                <div className="m-title">Release History</div>
                <div className="m-sub">Past 30 days.</div>
              </div>
              {releaseHistory.length === 0
                ? <div className="act-empty">No releases in the past 30 days.</div>
                : (
                  <div className="act-log tall">
                    {releaseHistory.map(r => {
                      const durMs = r.takenAt ? toMs(r.releasedAt) - toMs(r.takenAt) : null;
                      const durH = durMs ? Math.floor(durMs / (1000 * 60 * 60)) : 0;
                      const durM = durMs ? Math.floor((durMs % (1000 * 60 * 60)) / (1000 * 60)) : 0;
                      const durStr = durMs ? (durH > 0 ? ` · held ${durH}h ${durM}m` : ` · held ${durM}m`) : "";
                      return (
                        <div key={r.id} className="act-item">
                          <span className="act-dot release"></span>
                          <span className="act-text">
                            <strong>{r.code}</strong> held by <strong>{r.takenBy}</strong>
                            {r.takenAt && ` · took ${formatTime(r.takenAt)}`}
                            {durStr}
                            {typeof r.takenDevice === "string" && r.takenDevice && <span className="act-device" title={r.takenDevice}> · dev {r.takenDevice.slice(-6)}</span>}
                          </span>
                          <span className="act-time">{formatTimeShort(r.releasedAt)}</span>
                        </div>
                      );
                    })}
                  </div>
                )
              }
            </>
          )}
        </div>
      </div>

      {bulkDelConfirm && (
        <div className="overlay" onClick={() => setBulkDelConfirm(false)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="m-head">
              <div className="m-title">Delete {selectedCodes.size} Code{selectedCodes.size > 1 ? "s" : ""}?</div>
              <div className="m-sub">This cannot be undone.</div>
            </div>
            <div className="bdc-list">
              {selectedCodeItems.map(c => (
                <div key={c.id} className="bdc-item">
                  <span className="bdc-code">{c.code}</span>
                  <span className="bdc-status">{c.status === STATUS.TAKEN ? `Taken · ${c.takenBy}` : "Available"}</span>
                </div>
              ))}
            </div>
            <div className="m-actions">
              <button className="btn-sec" onClick={() => setBulkDelConfirm(false)}>Cancel</button>
              <button className="btn-pri red" onClick={bulkDelete}>Delete All</button>
            </div>
          </div>
        </div>
      )}

      {dropDelConfirm && (
        <div className="overlay" onClick={() => setDropDelConfirm(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="m-head">
              <div className="m-title">Delete {monthLabel(dropDelConfirm.monthKey)} Drop?</div>
              <div className="m-sub">This cannot be undone.</div>
            </div>
            <div className="confirm-chip">
              <div className="confirm-chip-label">Staged codes to remove</div>
              <div className="confirm-chip-code">{dropDelConfirm.ids.length}</div>
              <div className="confirm-chip-by">
                Nothing live is affected. These codes have not gone out yet.
              </div>
            </div>
            <div className="m-actions">
              <button className="btn-sec" onClick={() => setDropDelConfirm(null)}>Cancel</button>
              <button className="btn-pri red" onClick={deleteDrop}>Delete Drop</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
