/**
 * SCRUM-492 — the ledger of calls scheduled on the AccessManager (deployments/<network>/governance-operations.json),
 * written by scripts/governance/operation.js and scripts/lib/owner-call.js.
 *
 * Every change goes through updateLedger: it holds an exclusive lock file (`<ledger>.lock`, created
 * with O_EXCL and holding the run's own token) while it reads the ledger, applies the change and
 * writes it back, with no await in between. Two runs at once therefore never overwrite each other's
 * entries. Writes replace the file by a rename, so a read without the lock (a lookup before sending)
 * sees the ledger either before or after a change, never half of it.
 *
 * A lock older than a minute was left by a run that died. Only the run that holds the breaker
 * (`<ledger>.lock.break`, also O_EXCL) may remove it, and only if it is still the lock that run saw
 * (same token): two runs recovering at once cannot both end up holding the lock. A run releases only a
 * lock that holds its own token. A breaker is held for microseconds; one left behind (a run that died
 * inside the recovery) is reported for removal by hand, never taken over.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const LOCK_WAIT_MS = 30_000;
const LOCK_STALE_MS = 60_000;
const LOCK_RETRY_MS = 100;

function readLedger(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { operations: [] };
}

/** Write through a temporary file and a rename, so a reader never sees a half-written ledger. */
function writeLedger(file, ledger) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

const readToken = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null; // gone
  }
};

const ageOf = (file) => {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return null; // gone
  }
};

/** Create `file` holding `token`, or false when it exists. */
function createExclusive(file, token) {
  try {
    fs.writeFileSync(file, token, { flag: "wx" });
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
}

/**
 * Take the lock and return this run's token. `hooks.beforeRecover` (tests only) runs when a stale
 * lock is found, before the breaker is tried.
 */
async function acquire(lock, hooks = {}) {
  const token = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const breaker = `${lock}.break`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (createExclusive(lock, token)) return token;
    const held = readToken(lock);
    const age = ageOf(lock);
    if (held !== null && age !== null && age > LOCK_STALE_MS) {
      if (hooks.beforeRecover) await hooks.beforeRecover();
      if (createExclusive(breaker, token)) {
        try {
          // Still the lock this run saw, and still stale: no other run has replaced it.
          if (readToken(lock) === held && ageOf(lock) > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
        } finally {
          fs.rmSync(breaker, { force: true });
        }
        continue;
      }
    }
    if (Date.now() > deadline) {
      const stuck = ageOf(breaker);
      throw new Error(`${lock} is held by another run${stuck !== null && stuck > LOCK_STALE_MS ? `, and ${breaker} was left by a run that died while recovering it: remove both by hand` : ""}`);
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

/** Release the lock if it still holds `token`; a lock another run has taken since is left alone. */
function release(lock, token) {
  if (readToken(lock) === token) fs.rmSync(lock, { force: true });
}

/**
 * Apply `change(ledger)` to the ledger in `file` under its lock. `change` must be synchronous: it runs
 * between the read and the write. The transaction it records has already been sent, so a failure here
 * names what to record by hand.
 */
async function updateLedger(file, change) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  let token;
  try {
    token = await acquire(lock);
  } catch (e) {
    throw new Error(`The transaction was sent, but the ledger was not updated (${e.message}). Add the entry by hand.`);
  }
  try {
    const ledger = readLedger(file);
    change(ledger);
    writeLedger(file, ledger);
    return ledger;
  } finally {
    release(lock, token);
  }
}

module.exports = { readLedger, writeLedger, updateLedger, _test: { acquire, release } };
