/* eslint-disable react/prop-types */
import { memo, useState, useEffect, useRef } from "react";

const TakeModal = memo(function TakeModal({
  takeModal,
  initialStaffName,
  revealedCode,
  takeError,
  takeNotice,
  isClaiming,
  canClaimTarget,
  onClaim,
  onSwitchNext,
  onClose,
}) {
  const [staffName, setStaffName] = useState(initialStaffName);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef(null);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const copyRevealedCode = async (code) => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const ta = document.createElement("textarea");
        ta.value = code;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, code.length);
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        if (!ok) throw new Error("copy_failed");
      }
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard write blocked (rare): fail silently, code is still visible on screen
    }
  };

  const trimmed = staffName.trim();
  const submitClaim = () => {
    if (!trimmed || isClaiming || !canClaimTarget || !takeModal) return;
    onClaim(takeModal.id, trimmed);
  };

  const handleOverlayClose = () => {
    if (isClaiming) return;
    onClose();
  };

  return (
    <div className="overlay" onClick={handleOverlayClose}>
      <div className={`modal${revealedCode ? " reveal-modal" : ""}`} onClick={e => e.stopPropagation()}>
        {revealedCode ? (
          <div className="reveal-screen">
            <div className="reveal-label">Your Code</div>
            <div className="reveal-code">{revealedCode.code}</div>
            <div className="reveal-sub">Assigned to <strong>{revealedCode.name}</strong>.</div>
            <div className="m-actions">
              <button
                type="button"
                className={`btn-sec btn-3d reveal-btn btn-copy${copied ? " copied" : ""}`}
                onClick={() => copyRevealedCode(revealedCode.code)}
              >
                <span className={`btn-copy-layer${copied ? " is-hidden" : ""}`} aria-hidden={copied}>
                  <svg className="btn-copy-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="5.5" y="5.5" width="8" height="8" rx="1.8" />
                    <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
                  </svg>
                  Copy Code
                </span>
                <span className={`btn-copy-layer${copied ? "" : " is-hidden"}`} aria-hidden={!copied}>
                  <span className="btn-copy-badge" aria-hidden="true">
                    <svg viewBox="0 0 12 12" fill="none" stroke="#fff" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                      <path className="btn-copy-check" d="M2.2 6.3L4.8 8.9L9.8 3.5" />
                    </svg>
                  </span>
                  Copied
                </span>
                <span className="sr-only" role="status" aria-live="polite">
                  {copied ? "Code copied to clipboard" : ""}
                </span>
              </button>
              <button className="btn-pri btn-3d-green reveal-btn" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="m-head">
              <div className="m-title">Take Code</div>
              <div className="m-sub">Enter your name to claim this code.</div>
            </div>
            <div className="code-chip">Reveal on confirm</div>
            <label className="f-label">Your Name</label>
            <input
              className="f-input"
              type="text"
              autoComplete="name"
              maxLength={60}
              placeholder="e.g. Kimtong, Sothea, Hongsrun…"
              value={staffName}
              disabled={isClaiming}
              onChange={e => setStaffName(e.target.value)}
              onKeyDown={e => e.key === "Enter" && submitClaim()}
              autoFocus={!initialStaffName}
            />
            {takeNotice && (
              <div className="take-notice" role="status">{takeNotice}</div>
            )}
            {takeError && (
              <div className="take-error" role="alert">{takeError}</div>
            )}
            <div className="m-actions">
              <button className="btn-sec btn-3d" disabled={isClaiming} onClick={onClose}>Cancel</button>
              {!canClaimTarget && onSwitchNext ? (
                <button className="btn-pri btn-3d-green" onClick={onSwitchNext}>
                  Use Next Code
                </button>
              ) : (
                <button
                  className="btn-pri btn-3d-green"
                  disabled={!trimmed || isClaiming || !canClaimTarget}
                  onClick={submitClaim}
                >
                  {isClaiming ? (
                    <span className="btn-claim-inner">
                      <span className="btn-claim-spin" aria-hidden="true"></span>
                      Claiming…
                    </span>
                  ) : "Claim"}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
});

export default TakeModal;
