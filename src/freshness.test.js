import test from "node:test";
import assert from "node:assert/strict";
import {
  findNextAvailableCode,
  reconcileTakeTarget,
  isContestedClaimError,
  isCacheOnlySnapshot,
} from "./freshness.js";

const month = "2026-12";
const makeCode = (id, code, overrides = {}) => ({
  id,
  code,
  status: "available",
  monthKey: month,
  createdAt: 1,
  ...overrides,
});

test("findNextAvailableCode skips excluded, taken, staged, and expired codes", () => {
  const codes = [
    makeCode("1", "OLD-1", { monthKey: "2026-11" }),
    makeCode("2", "TAKEN-1", { status: "taken" }),
    makeCode("3", "CURRENT-1"),
    makeCode("4", "STAGED-1", { monthKey: "2027-01" }),
    makeCode("5", "CURRENT-2"),
    makeCode("6", "LEGACY-1", { monthKey: undefined }),
  ];
  assert.equal(findNextAvailableCode(codes, month, "3")?.id, "5");
  assert.equal(findNextAvailableCode(codes, month, "5")?.id, "3");
  assert.equal(findNextAvailableCode([codes[0], codes[1], codes[3], codes[5]], month)?.id, "6");
  assert.equal(findNextAvailableCode([codes[0], codes[1], codes[3]], month), null);
});

test("reconcileTakeTarget keeps an available live code untouched", () => {
  const codes = [makeCode("a", "CODE-A"), makeCode("b", "CODE-B")];
  const res = reconcileTakeTarget({ id: "a", code: "CODE-A" }, codes, month, false);
  assert.equal(res.status, "ok");
  assert.equal(res.target.id, "a");
});

test("reconcileTakeTarget auto-switches staff to the next available code when theirs is taken", () => {
  const codes = [makeCode("a", "CODE-A", { status: "taken" }), makeCode("b", "CODE-B")];
  const res = reconcileTakeTarget({ id: "a", code: "CODE-A" }, codes, month, false);
  assert.equal(res.status, "switched");
  assert.deepEqual(res.target, { id: "b", code: "CODE-B" });
  assert.match(res.notice, /switched to the next available code/i);
});

test("reconcileTakeTarget notifies admin without silently swapping an unmasked code", () => {
  const codes = [makeCode("a", "CODE-A", { status: "taken" }), makeCode("b", "CODE-B")];
  const res = reconcileTakeTarget({ id: "a", code: "CODE-A" }, codes, month, true);
  assert.equal(res.status, "taken");
  assert.equal(res.target.id, "a");
  assert.deepEqual(res.next, { id: "b", code: "CODE-B" });
});

test("reconcileTakeTarget reports empty when the last available code is taken", () => {
  const codes = [makeCode("a", "CODE-A", { status: "taken" })];
  const res = reconcileTakeTarget({ id: "a", code: "CODE-A" }, codes, month, false);
  assert.equal(res.status, "empty");
  assert.match(res.notice, /all codes/i);
});

test("contested claim errors and cache-only snapshots are classified accurately", () => {
  assert.equal(isContestedClaimError({ message: "already_taken" }), true);
  assert.equal(isContestedClaimError({ code: "permission-denied" }), true);
  assert.equal(isContestedClaimError({ code: "unavailable" }), false);
  assert.equal(isCacheOnlySnapshot({ fromCache: true, hasPendingWrites: false }), true);
  assert.equal(isCacheOnlySnapshot({ fromCache: true, hasPendingWrites: true }), false);
  assert.equal(isCacheOnlySnapshot({ fromCache: false, hasPendingWrites: false }), false);
});
