const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { sessions, previousSession, localToUtc } = require("../service/calendar");
const { Scheduler, marketHash } = require("../service/scheduler");
const { Reporter, canonical } = require("../service/reporter");
const { MockSource, toScaled } = require("../service/sources");
const { Alerts } = require("../service/alerts");
const ALL = require("../service/markets.json").markets;

const U = (n) => BigInt(Math.round(n * 1e6));
const iso = (s) => Date.parse(s) / 1000;
const byId = (id) => ALL.find((m) => m.id === id);
const NASDAQ = byId("nasdaq-100");
const HOUR = 3600;
const quiet = () => new Alerts({ log: () => {} });
const chainNow = async () => (await ethers.provider.getBlock("latest")).timestamp;
async function goto(ts) { await network.provider.send("evm_setNextBlockTimestamp", [ts]); await network.provider.send("evm_mine"); }

describe("Service: calendar", () => {
  it("Nasdaq closes at 21:00 UTC in winter, early on Christmas Eve, and skips Christmas Day and the weekend", () => {
    const list = sessions(NASDAQ, iso("2026-12-22T00:00:00Z"), iso("2026-12-30T00:00:00Z"));
    const closes = Object.fromEntries(list.map((s) => [s.date, new Date(s.close * 1000).toISOString()]));
    expect(closes["2026-12-23"]).to.equal("2026-12-23T21:00:00.000Z");
    expect(closes["2026-12-24"]).to.equal("2026-12-24T18:00:00.000Z"); // 13:00 New York
    expect(closes["2026-12-25"]).to.equal(undefined);
    expect(closes["2026-12-26"]).to.equal(undefined);
    expect(closes["2026-12-28"]).to.equal("2026-12-28T21:00:00.000Z");
    expect(list.every((s) => s.verified)).to.equal(true);
  });

  it("follows daylight saving: London 15:00 is 15:00 UTC in winter and 14:00 UTC in summer", () => {
    expect(localToUtc("2026-12-10", "15:00", "Europe/London")).to.equal(iso("2026-12-10T15:00:00Z"));
    expect(localToUtc("2026-07-01", "15:00", "Europe/London")).to.equal(iso("2026-07-01T14:00:00Z"));
    expect(localToUtc("2026-07-01", "16:00", "America/New_York")).to.equal(iso("2026-07-01T20:00:00Z"));
  });

  it("uses each market's own week: Saudi trades Sunday to Thursday, Japan Monday to Friday", () => {
    const dates = (m) => sessions(m, iso("2026-12-10T00:00:00Z"), iso("2026-12-17T00:00:00Z")).map((s) => s.date);
    const tasi = dates(byId("tasi"));
    expect(tasi).to.include("2026-12-13");       // Sunday
    expect(tasi).to.not.include("2026-12-11");   // Friday
    expect(tasi).to.not.include("2026-12-12");   // Saturday
    const nk = dates(byId("nikkei-225"));
    expect(nk).to.include("2026-12-11");
    expect(nk).to.not.include("2026-12-13");
    expect(new Date(sessions(byId("nikkei-225"), iso("2026-12-10T00:00:00Z"), iso("2026-12-12T00:00:00Z"))[0].close * 1000).toISOString().slice(11, 16)).to.equal("06:30");
  });

  it("marks markets without a verified calendar as unverified", () => {
    const s = sessions(byId("gold"), iso("2026-12-10T00:00:00Z"), iso("2026-12-14T00:00:00Z"));
    expect(s.length).to.be.gt(0);
    expect(s.every((x) => x.verified === false)).to.equal(true);
    expect(previousSession(NASDAQ, iso("2026-12-28T21:00:00Z")).date).to.equal("2026-12-24");
  });
});

describe("Service: values and fingerprints", () => {
  it("scales decimals to integers and rounds half up at four decimals", () => {
    expect(toScaled("12345.67")).to.equal(123456700n);
    expect(toScaled("1.00005")).to.equal(10001n);
    expect(toScaled("0.99994")).to.equal(9999n);
    expect(toScaled("7")).to.equal(70000n);
    expect(() => toScaled("1,000")).to.throw();
    expect(() => toScaled("-5")).to.throw();
  });
  it("canonical JSON ignores key order", () => {
    expect(canonical({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).to.equal(canonical({ a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 }));
    expect(canonical({ b: 1, a: 2 })).to.equal('{"a":2,"b":1}');
  });
});

describe("Service: scheduler", () => {
  async function stack({ fund = true } = {}) {
    await network.provider.send("hardhat_reset");
    const [owner, sched, treasury, stranger] = await ethers.getSigners();
    const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    const list = await (await ethers.getContractFactory("Blocklist")).deploy(owner.address);
    const pool = await (await ethers.getContractFactory("GridPool")).deploy(
      owner.address, await usdc.getAddress(), await list.getAddress(), owner.address, treasury.address, 0);
    await pool.setSeed(U(50));
    await pool.setScheduler(sched.address);
    if (fund) { await usdc.mint(treasury.address, U(10_000)); await usdc.connect(treasury).approve(await pool.getAddress(), ethers.MaxUint256); }
    return { owner, sched, treasury, stranger, usdc, pool };
  }
  const make = (s, opts = {}, markets = ALL) => {
    const alerts = quiet();
    return { alerts, sch: new Scheduler({ pool: s.pool.connect(s.sched), markets, alerts, opts }) };
  };

  it("only the owner or the scheduler key can open rounds", async () => {
    const s = await stack();
    const t = await chainNow();
    await expect(s.pool.connect(s.stranger).createRound(marketHash("x"), t + 100, t + 200, t + 300)).to.be.revertedWith("not scheduler");
    await s.pool.connect(s.sched).createRound(marketHash("x"), t + 100, t + 200, t + 300);
    await s.pool.setScheduler(ethers.ZeroAddress);
    await expect(s.pool.connect(s.sched).createRound(marketHash("x"), t + 100, t + 200, t + 300)).to.be.revertedWith("not scheduler");
  });

  it("opens rounds only for verified calendars, with lock and stop one lead before the closes", async () => {
    const s = await stack();
    const { alerts, sch } = make(s);
    const created = await sch.tick(await chainNow());
    const verified = ALL.filter((m) => m.verifiedThrough).map((m) => m.id).sort();
    expect(created.map((c) => c.market).sort()).to.deep.equal(verified); // Nasdaq-100 and the ten Nasdaq-listed stocks
    expect(verified).to.include("nasdaq-100"); expect(verified.length).to.equal(11);
    const nasdaqRound = created.find((c) => c.market === "nasdaq-100").roundId;
    const [, lock, stop, close] = await s.pool.roundInfo(nasdaqRound);
    expect(new Date(Number(lock) * 1000).toISOString()).to.equal("2026-12-10T20:55:00.000Z"); // today's close minus 5 min
    expect(new Date(Number(stop) * 1000).toISOString()).to.equal("2026-12-11T20:55:00.000Z");
    expect(new Date(Number(close) * 1000).toISOString()).to.equal("2026-12-11T21:00:00.000Z");
    expect(alerts.has("unverified:gold")).to.equal(true);
  });

  it("is idempotent, and opens the next round once the previous one has locked", async () => {
    const s = await stack();
    const { sch } = make(s);
    await sch.tick(await chainNow());
    expect((await sch.tick(await chainNow())).length).to.equal(0);
    const V = ALL.filter((m) => m.verifiedThrough).length;
    expect(Number(await s.pool.roundCount())).to.equal(V);
    await goto(iso("2026-12-10T21:00:00Z"));
    const next = await sch.tick(await chainNow());
    expect(next.length).to.equal(V);
    const [, , , close] = await s.pool.roundInfo(V + 1);
    expect(new Date(Number(close) * 1000).toISOString()).to.equal("2026-12-14T21:00:00.000Z"); // Friday's round closes Monday
    expect((await sch.tick(await chainNow())).length).to.equal(0);
  });

  it("plans around Christmas: the 24th closes early, the 25th and the weekend are skipped", async () => {
    const s = await stack();
    const { sch } = make(s);
    const p = sch.plan(NASDAQ, iso("2026-12-24T10:00:00Z"))[0];
    expect(new Date(p.close * 1000).toISOString()).to.equal("2026-12-28T21:00:00.000Z");
    expect(new Date(p.lock * 1000).toISOString()).to.equal("2026-12-24T17:55:00.000Z");
    expect(new Date(p.tradeStop * 1000).toISOString()).to.equal("2026-12-28T20:55:00.000Z");
    const early = sch.plan(NASDAQ, iso("2026-12-23T10:00:00Z"))[0]; // the round that closes at 13:00 New York
    expect(new Date(early.close * 1000).toISOString()).to.equal("2026-12-24T18:00:00.000Z");
  });

  it("uses a longer lead for Brent and Ibovespa", async () => {
    const s = await stack();
    const { sch } = make(s);
    const b = sch.plan(byId("brent"), iso("2026-12-10T10:00:00Z"))[0];
    expect(b.close - b.tradeStop).to.equal(600);
    const f = sch.plan(byId("ftse-100"), iso("2026-12-10T10:00:00Z"))[0];
    expect(f.close - f.tradeStop).to.equal(300);
  });

  it("with the testnet switch it opens a round for every market", async () => {
    const s = await stack();
    const { sch } = make(s, { allowUnverified: true });
    const created = await sch.tick(await chainNow());
    expect(created.length).to.equal(ALL.length);
    expect(new Set(created.map((c) => c.market)).size).to.equal(ALL.length);
  });

  it("opens nothing, and says so, when the treasury cannot fund the seeds or the pool is paused", async () => {
    const s = await stack({ fund: false });
    const a = make(s);
    expect((await a.sch.tick(await chainNow())).length).to.equal(0);
    expect(a.alerts.has("seed-short")).to.equal(true);
    const s2 = await stack();
    await s2.pool.pause();
    const b = make(s2);
    expect((await b.sch.tick(await chainNow())).length).to.equal(0);
    expect(b.alerts.has("pool-paused")).to.equal(true);
  });
});

describe("Service: reporter", () => {
  const A_UP = ["20000.00", "20100.00"];   // start, close

  async function world(required = 1, opts = {}) {
    await network.provider.send("hardhat_reset");
    const [owner, sched, treasury, pa, pb, repA, repB, watcher, fin, stranger, s1, s2, s3, s4, s5] = await ethers.getSigners();
    const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    const list = await (await ethers.getContractFactory("Blocklist")).deploy(owner.address);
    const pool = await (await ethers.getContractFactory("GridPool")).deploy(
      owner.address, await usdc.getAddress(), await list.getAddress(), owner.address, treasury.address, 0);
    const settle = await (await ethers.getContractFactory("Settlement")).deploy(
      owner.address, await pool.getAddress(), await usdc.getAddress(), U(100), U(10_000), 100);
    await pool.setSettlement(await settle.getAddress());
    await pool.setScheduler(sched.address);
    await settle.setAttestationsRequired(required);
    await settle.setReporter(repA.address, true);
    await settle.setReporter(repB.address, true);
    await settle.setReporter(watcher.address, true);
    await settle.setSigners([s1, s2, s3, s4, s5].map((x) => x.address));
    for (const w of [repA, repB, watcher, fin, pa, pb]) {
      await usdc.mint(w.address, U(10_000));
      await usdc.connect(w).approve(await pool.getAddress(), ethers.MaxUint256);
    }
    const alerts = quiet();
    const sch = new Scheduler({ pool: pool.connect(sched), markets: [NASDAQ], alerts });
    await sch.tick(await chainNow());
    // two players, so the round has money in it
    await pool.connect(pa).stake(1, 0, U(100), 0);
    await pool.connect(pb).stake(1, 1, U(100), 0);
    const [, , , closeBn] = await pool.roundInfo(1);
    const close = Number(closeBn);
    const prev = previousSession(NASDAQ, close).close;

    const srcA = new MockSource("supplier-A"), srcB = new MockSource("supplier-B"), srcW = new MockSource("supplier-W");
    const feed = (src, [start, end], c = close, p = prev) => src.set(NASDAQ.id, p, start).set(NASDAQ.id, c, end);
    const mk = (signer, source, roles, o = {}) => new Reporter({
      settlement: settle.connect(signer), pool: pool.connect(signer), usdc: usdc.connect(signer),
      source, markets: [NASDAQ], alerts, roles, opts: o,
    });
    return {
      owner, sched, sch, pool, settle, usdc, alerts, close, prev, srcA, srcB, srcW, feed, repA, repB, watcher, fin, mk,
      A: mk(repA, srcA, ["report"], opts), B: mk(repB, srcB, ["attest"]), W: mk(watcher, srcW, ["challenge"]), F: mk(fin, null, ["finalize"]),
    };
  }
  const afterClose = (w, extra = 0) => goto(w.close + 30 * 60 + 120 + extra);

  it("two sources agree: A reports, B attests, the window passes, anyone finalizes, bonds come back", async () => {
    const w = await world(2);
    w.feed(w.srcA, ["20000.00", "20100.00"]); w.feed(w.srcB, ["20000.00", "20100.00"]);
    const before = await w.usdc.balanceOf(w.repA.address);
    await afterClose(w);
    await w.A.tick(await chainNow());
    expect(Number((await w.settle.getCase(1)).status)).to.equal(1); // Reported
    expect(await w.usdc.balanceOf(w.repA.address)).to.equal(before - U(100));
    await w.B.tick(await chainNow());
    expect(Number((await w.settle.getCase(1)).status)).to.equal(4); // Attested
    await w.F.tick(await chainNow());                               // window still open
    expect(Number((await w.pool.roundInfo(1))[0])).to.equal(0);
    await goto((await chainNow()) + 2 * HOUR + 120);
    await w.F.tick(await chainNow());
    expect(Number((await w.pool.roundInfo(1))[0])).to.equal(1);     // Final
    expect(await w.settle.lastClose(marketHash(NASDAQ.id))).to.equal(toScaled("20100.00"));
    expect(await w.usdc.balanceOf(w.repA.address)).to.equal(before);
    expect(w.alerts.events.filter((e) => e.level === "error")).to.have.length(0);
  });

  it("the evidence posted is the fingerprint of what the source returned", async () => {
    const w = await world(1);
    w.feed(w.srcA, A_UP);
    await afterClose(w);
    await w.A.tick(await chainNow());
    const r = await w.A.read(NASDAQ, w.close);
    expect((await w.settle.getCase(1)).reporterClaim.evidence).to.equal(r.evidence);
    w.feed(w.srcA, ["20000.00", "20100.01"]);
    expect((await w.A.read(NASDAQ, w.close)).evidence).to.not.equal(r.evidence);
  });

  it("a second source that sees the opposite outcome opens a dispute at once, with an alert", async () => {
    const w = await world(2);
    w.feed(w.srcA, ["20000.00", "20100.00"]); w.feed(w.srcB, ["20000.00", "19900.00"]);
    await afterClose(w);
    await w.A.tick(await chainNow());
    await w.B.tick(await chainNow());
    expect(Number((await w.settle.getCase(1)).status)).to.equal(2); // Challenged
    expect(w.alerts.has("disagree:1")).to.equal(true);
    await w.F.tick(await chainNow());
    expect(w.alerts.has("dispute:1")).to.equal(true);
  });

  it("same direction but different numbers: B does not attest, and says why", async () => {
    const w = await world(2);
    w.feed(w.srcA, ["20000.00", "20100.00"]); w.feed(w.srcB, ["20000.00", "20100.50"]);
    await afterClose(w);
    await w.A.tick(await chainNow());
    await w.B.tick(await chainNow());
    expect(Number((await w.settle.getCase(1)).status)).to.equal(1); // still Reported
    expect(w.alerts.has("valdiff:1")).to.equal(true);
  });

  it("a watcher disputes a wrong single-source result with its own bond", async () => {
    const w = await world(1);
    w.feed(w.srcA, ["20000.00", "20100.00"]);   // A says UP
    w.feed(w.srcW, ["20000.00", "19950.00"]);   // watcher's supplier says DOWN
    await afterClose(w);
    await w.A.tick(await chainNow());
    await w.W.tick(await chainNow());
    const k = await w.settle.getCase(1);
    expect(Number(k.status)).to.equal(2);
    expect(k.challenger).to.equal(w.watcher.address);
    expect(w.alerts.has("challenge:1")).to.equal(true);
  });

  it("a watcher whose source agrees stays quiet", async () => {
    const w = await world(1);
    w.feed(w.srcA, A_UP); w.feed(w.srcW, A_UP);
    await afterClose(w);
    await w.A.tick(await chainNow());
    await w.W.tick(await chainNow());
    expect(Number((await w.settle.getCase(1)).status)).to.equal(1);
  });

  it("holds a report when the source's start differs from the last finalized close (continuity)", async () => {
    const w = await world(1);
    w.feed(w.srcA, A_UP);
    await w.sch.tick(await chainNow()); // already there; no-op
    await goto(iso("2026-12-10T21:00:00Z"));
    await w.sch.tick(await chainNow()); // opens round 2, which closes Monday the 14th
    await afterClose(w);
    await w.A.tick(await chainNow());
    await goto((await chainNow()) + 2 * HOUR + 120);
    await w.F.tick(await chainNow());
    expect(Number((await w.pool.roundInfo(1))[0])).to.equal(1);

    const [, , , close2] = await w.pool.roundInfo(2);
    w.srcA.set(NASDAQ.id, w.close, "20123.00");                // the supplier restates Friday's close
    w.srcA.set(NASDAQ.id, Number(close2), "20300.00");
    await goto(Number(close2) + 30 * 60 + 120);
    await w.A.tick(await chainNow());
    expect(Number((await w.settle.getCase(2)).status)).to.equal(0); // nothing posted
    expect(w.alerts.has("hold:2")).to.equal(true);
    expect(w.alerts.events.find((e) => e.key === "hold:2").message).to.match(/continuity break/);
  });

  it("holds a report that moves more than the guard allows", async () => {
    const w = await world(1);
    w.feed(w.srcA, ["20000.00", "30000.00"]); // +50%
    await afterClose(w);
    await w.A.tick(await chainNow());
    expect(Number((await w.settle.getCase(1)).status)).to.equal(0);
    expect(w.alerts.events.find((e) => e.key === "hold:1").message).to.match(/above the 2000 bps guard/);
  });

  it("with reportFlagged on, the same move is posted, flagged, and then waits for the signers", async () => {
    const w = await world(1, { reportFlagged: true });
    w.feed(w.srcA, ["20000.00", "30000.00"]);
    await afterClose(w);
    await w.A.tick(await chainNow());
    const k = await w.settle.getCase(1);
    expect(Number(k.status)).to.equal(1);
    expect(Number(k.flagReason)).to.equal(2);
    await goto((await chainNow()) + 2 * HOUR + 120);
    await w.F.tick(await chainNow());
    expect(Number((await w.pool.roundInfo(1))[0])).to.equal(0); // not finalized
    expect(w.alerts.has("flag:1")).to.equal(true);
  });

  it("a source that is down or not ready is retried later, never guessed", async () => {
    const w = await world(1);
    w.srcA.fail(NASDAQ.id, w.close);
    await afterClose(w);
    await w.A.tick(await chainNow());
    expect(Number((await w.settle.getCase(1)).status)).to.equal(0);
    w.srcA.failures.clear();
    w.feed(w.srcA, A_UP);
    await w.A.tick(await chainNow());
    expect(Number((await w.settle.getCase(1)).status)).to.equal(1);
  });

  it("if nobody settles in 48 hours the round is refunded and every held bond comes back", async () => {
    const w = await world(2);
    w.feed(w.srcA, A_UP); // B never attests
    const before = await w.usdc.balanceOf(w.repA.address);
    await afterClose(w);
    await w.A.tick(await chainNow());
    await goto((await chainNow()) + 3 * HOUR + 120);
    await w.F.tick(await chainNow());
    expect(w.alerts.has("noattest:1")).to.equal(true);
    await goto(w.close + 48 * HOUR + 60);
    await w.F.tick(await chainNow());
    expect(Number((await w.pool.roundInfo(1))[0])).to.equal(2);        // Void
    expect(Number((await w.settle.getCase(1)).status)).to.equal(3);    // Resolved: bond released
    expect(await w.usdc.balanceOf(w.repA.address)).to.equal(before);
    expect(w.alerts.has("refund:1")).to.equal(true);
  });

  it("a round with no report at all is refunded after 48 hours", async () => {
    const w = await world(1);
    await goto(w.close + 48 * HOUR + 60);
    await w.F.tick(await chainNow());
    expect(Number((await w.pool.roundInfo(1))[0])).to.equal(2);
  });
});
