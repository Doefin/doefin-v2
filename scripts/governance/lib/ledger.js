/**
 * SCRUM-492 — the ledger of calls scheduled on the AccessManager (deployments/<network>/governance-operations.json),
 * written by scripts/governance/operation.js and scripts/lib/owner-call.js.
 *
 * Every change goes through updateLedger: it holds an exclusive lock file (`<ledger>.lock`, created
 * with O_EXCL) while it reads the ledger, applies the change and writes it back, with no await in
 * between. Two runs at once therefore never overwrite each other's entries. A lock older than a minute
 * is left by a run that died and is taken over. Writes replace the file by a rename, so a read without
 * the lock (a lookup before sending) sees the ledger either before or after a change, never half of it.
 */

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

async function acquire(lock) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    let age;
    try {
      age = Date.now() - fs.statSync(lock).mtimeMs;
    } catch {
      continue; // released between the open and the stat
    }
    if (age > LOCK_STALE_MS) {
      fs.rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() > deadline) throw new Error(`${lock} is held by another run`);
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
  try {
    await acquire(lock);
  } catch (e) {
    throw new Error(`The transaction was sent, but the ledger was not updated (${e.message}). Remove a stale lock and add the entry by hand.`);
  }
  try {
    const ledger = readLedger(file);
    change(ledger);
    writeLedger(file, ledger);
    return ledger;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

module.exports = { readLedger, writeLedger, updateLedger };
