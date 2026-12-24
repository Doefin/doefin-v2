/**
 * SCRUM-492 — the ledger of calls scheduled on the AccessManager (deployments/<network>/governance-operations.json),
 * written by scripts/governance/operation.js and scripts/lib/owner-call.js.
 *
 * Every change goes through updateLedger: it holds an exclusive lock file (`<ledger>.lock`) while it
 * reads the ledger, applies the change and writes it back, with no await in between. Two runs at once
 * therefore never overwrite each other's entries. Writes replace the file by a rename, so a read
 * without the lock (a lookup before sending) sees the ledger either before or after a change, never
 * half of it.
 *
 * The lock holds its run's token, "<host> <pid> <random>", and is created in one step (a hard link of
 * a file already written), so no run ever reads a half-written token. A run releases only a lock that
 * holds its own token.
 *
 * A lock is recovered only when its holder is certainly gone: the token names this host and a process
 * that no longer exists. Age never counts, so a live run is never overtaken, however long it holds
 * the lock. A dead run cannot release, so the lock cannot change between that check and the removal,
 * provided only one run removes: that run must hold the breaker (`<ledger>.lock.break`, created the
 * same way) and the lock must still hold the token it saw. A lock held on another host, or a breaker
 * left by a run that died inside the recovery, is reported for removal by hand, never taken over.
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const LOCK_WAIT_MS = 30_000;
const LOCK_RETRY_MS = 100;
const HOST = os.hostname();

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

const newToken = () => `${HOST} ${process.pid} ${crypto.randomBytes(8).toString("hex")}`;

const readToken = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null; // gone
  }
};

/** Create `file` holding `token` in one step, or false when it exists. */
function createExclusive(file, token) {
  const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, token);
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** True only when the token's run is certainly gone: it ran on this host and its process no longer exists. */
function holderIsGone(token) {
  const [host, pid] = String(token).split(" ");
  if (host !== HOST || !/^\d+$/.test(pid || "")) return false;
  try {
    process.kill(Number(pid), 0);
    return false; // the process exists
  } catch (e) {
    return e.code === "ESRCH"; // EPERM: it exists, under another user
  }
}

function holderOf(token) {
  const [host, pid] = String(token).split(" ");
  return host === HOST ? `pid ${pid}, still running` : `pid ${pid} on host ${host}`;
}

/** Release `file` if it still holds `token`; a lock another run has taken since is left alone. */
function release(file, token) {
  if (readToken(file) === token) fs.rmSync(file, { force: true });
}

/**
 * Take the lock and return this run's token. `hooks.beforeRecover` (tests only) runs when the lock's
 * holder is found gone, before the breaker is tried.
 */
async function acquire(lock, hooks = {}) {
  const token = newToken();
  const breaker = `${lock}.break`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (createExclusive(lock, token)) return token;
    const held = readToken(lock);
    if (held !== null && holderIsGone(held)) {
      if (hooks.beforeRecover) await hooks.beforeRecover();
      if (createExclusive(breaker, token)) {
        try {
          // Its holder is gone and cannot release it, and no other run removes without the breaker:
          // if it still holds the token seen above, it is that lock.
          if (readToken(lock) === held) fs.rmSync(lock, { force: true });
        } finally {
          release(breaker, token);
        }
        continue;
      }
    }
    if (Date.now() > deadline) {
      const brk = readToken(breaker);
      if (brk !== null) throw new Error(`${breaker} was left by a run that died while recovering the lock (${holderOf(brk)}): remove ${breaker} and ${lock} by hand`);
      throw new Error(held === null ? `${lock} could not be taken` : `${lock} is held by another run (${holderOf(held)}): wait for it, or stop it and remove the lock by hand`);
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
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

module.exports = { readLedger, writeLedger, updateLedger, _test: { acquire, release, holderIsGone } };
