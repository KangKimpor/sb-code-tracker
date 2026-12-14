/* eslint-disable react/prop-types */
import { memo } from "react";
import { STATUS, formatTime, maskCode } from "./formatters.js";

const CodeRow = memo(function CodeRow({ item, isAdmin, onTake, onRelease }) {
  const isAvailable = item.status === STATUS.AVAILABLE;
  const isTaken = item.status === STATUS.TAKEN;

  return (
    <div className={`t-row${isTaken ? " is-taken" : ""}${item._opt ? " is-optimistic" : ""}`}>
      {isAvailable && !isAdmin
        ? <span className="t-code-masked">{maskCode(item.code)}</span>
        : <span className="t-code">{item.code}</span>
      }
      {isTaken && (
        <div className="t-meta">
          <span className="t-staff">{item.takenBy || "-"}</span>
          {item.takenAt && <span className="t-time">{formatTime(item.takenAt)}</span>}
          {isAdmin && (
            <span className="t-device" title={item.takenDevice || "no device id (taken before this feature)"}>
              dev {typeof item.takenDevice === "string" && item.takenDevice ? item.takenDevice.slice(-6) : "none"}
            </span>
          )}
        </div>
      )}
      <div className="t-act">
        {isAvailable
          ? <button className="btn-take" onClick={() => onTake(item.id, item.code)}>Take</button>
          : isAdmin
            ? <button className="btn-release" onClick={() => onRelease(item)}>Release</button>
            : <span className="btn-taken-lock">Taken</span>
        }
      </div>
    </div>
  );
});

export default CodeRow;
