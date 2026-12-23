/**
 * SCRUM-492 — the governance ledger's lock (scripts/governance/lib/ledger.js), written by
 * scripts/governance/operation.js and scripts/lib/owner-call.js. Two runs must never both hold the
 * lock, also while they recover one left by a run that died (CodeRabbit, PR #44).
 */
const { expect } = require("chai");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { updateLedger, readLedger, _test } = require("../../scripts/governance/lib/ledger.js");

const LEDGER = path.join(__dirname, "../../scripts/governance/lib/ledger.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MINUTES_AGO = (m) => (Date.now() - m * 60_000) / 1000;

/** A lock left by a run that died: its own token, written two minutes ago. */
function staleLock(lock) {
  fs.writeFileSync(lock, "dead-run");
  fs.utimesSync(lock, MINUTES_AGO(2), MINUTES_AGO(2));
}

/** Settles to "pending" when `p` has not settled within `ms`. */
const within = (p, ms) => Promise.race([p.then(() => "settled"), sleep(ms).then(() => "pending")]);

describe("Governance ledger lock (scripts/governance/lib/ledger.js)", function () {
  let dir;
  let file;
  let lock;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-lock-"));
    file = path.join(dir, "governance-operations.json");
    lock = `${file}.lock`;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("CONTROL — a free lock is taken at once and released after the change", async function () {
    await updateLedger(file, (l) => l.operations.push({ operationId: "a" }));
    expect(readLedger(file).operations.map((o) => o.operationId)).to.deep.equal(["a"]);
    expect(fs.readdirSync(dir)).to.deep.equal(["governance-operations.json"]);
  });

  it("a held lock makes a second run wait until it is released", async function () {
    const first = await _test.acquire(lock);
    const second = _test.acquire(lock);
    expect(await within(second, 300)).to.equal("pending");
    _test.release(lock, first);
    expect(await within(second, 1000)).to.equal("settled");
    _test.release(lock, await second);
  });

  it("ATTACK BLOCKED — two runs recovering the same stale lock at once: only one holds it [pre-fix: both did]", async function () {
    staleLock(lock);
    // Both runs see the stale lock before either recovers it: the interleaving that lost records.
    let seen = 0;
    let bothSaw;
    const bothSeen = new Promise((resolve) => (bothSaw = resolve));
    const hooks = {
      beforeRecover: async () => {
        if (++seen === 2) bothSaw();
        await bothSeen;
      },
    };
    const a = _test.acquire(lock, hooks);
    const b = _test.acquire(lock, hooks);
    const tokens = [];
    a.then((t) => tokens.push(t));
    b.then((t) => tokens.push(t));
    await within(Promise.race([a, b]), 2000);
    await sleep(300);
    expect(tokens.length, "both runs hold the lock").to.equal(1);
    _test.release(lock, tokens[0]);
    await within(Promise.all([a, b]), 2000);
    expect(tokens.length, "the other run takes it once released").to.equal(2);
    _test.release(lock, tokens[1]);
    expect(fs.existsSync(lock)).to.equal(false);
  });

  it("a run releases only its own lock, never one a later run holds", async function () {
    const mine = await _test.acquire(lock);
    fs.rmSync(lock); // as if a recovery had taken it over
    const theirs = await _test.acquire(lock);
    _test.release(lock, mine);
    expect(fs.existsSync(lock) && fs.readFileSync(lock, "utf8") === theirs).to.equal(true);
    _test.release(lock, theirs);
  });

  it("eight processes recovering a stale lock at once keep every entry, and leave no lock", async function () {
    this.timeout(60_000);
    const worker = path.join(dir, "worker.js");
    fs.writeFileSync(
      worker,
      `const { updateLedger } = require(${JSON.stringify(LEDGER)});
       const [file, id, n] = process.argv.slice(2);
       (async () => { for (let i = 0; i < Number(n); i++) await updateLedger(file, (l) => l.operations.push({ operationId: id + "-" + i })); })()
         .catch((e) => { console.error(e.message); process.exit(1); });`
    );
    for (let round = 0; round < 3; round++) {
      fs.rmSync(file, { force: true });
      staleLock(lock);
      const runs = Array.from({ length: 8 }, (_, k) => new Promise((resolve, reject) => {
        spawn(process.execPath, [worker, file, `p${k}`, "10"], { stdio: ["ignore", "ignore", "inherit"] }).on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker ${k} exited ${code}`))));
      }));
      await Promise.all(runs);
      expect(readLedger(file).operations.length, `round ${round}`).to.equal(80);
      expect(fs.readdirSync(dir).sort()).to.deep.equal(["governance-operations.json", "worker.js"]);
    }
  });
});
