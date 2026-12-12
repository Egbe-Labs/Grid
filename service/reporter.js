// Reporter service. One class, several roles, so one operator can run them as separate wallets:
//   report    reporter A: reads source A, posts the result with a bond
//   attest    reporter B: reads an independent source B, confirms only when it sees the same values
//   challenge watcher: re-reads the source and disputes a result that gives a different outcome
//   finalize  anyone: finalizes unchallenged results, refunds rounds nobody settled, frees bonds
// It never posts a value it cannot trust: continuity breaks, large moves and source failures stop and alert.
const { ethers } = require("ethers");
const { previousSession } = require("./calendar");
const { toScaled } = require("./sources");
const { marketHash } = require("./scheduler");

const STATUS = { None: 0, Reported: 1, Challenged: 2, Resolved: 3, Attested: 4 };
const REPORT_DELAY = 30 * 60;
const SAFETY = 60; // seconds after the earliest allowed time before acting

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

class Reporter {
  /**
   * @param settlement,pool,usdc  contracts connected to this wallet
   * @param source                price source for this wallet (A, B or watcher's own)
   * @param roles                 subset of ["report","attest","challenge","finalize"]
   * @param opts                  { reportFlagged=false, fromId=1 }
   */
  constructor({ settlement, pool, usdc, source, markets, alerts, roles, opts = {} }) {
    Object.assign(this, { settlement, pool, usdc, source, alerts });
    this.roles = new Set(roles);
    this.byHash = new Map(markets.map((m) => [marketHash(m.id), m]));
    this.opts = { reportFlagged: false, fromId: 1, ...opts };
    this.cursor = this.opts.fromId;
    this.me = null;
  }

  async address() { return (this.me ||= await this.settlement.runner.getAddress()); }

  /** Read both ends of a round from the source and package them with their fingerprint. */
  async read(market, closeTs) {
    const prev = previousSession(market, closeTs);
    if (!prev) throw new Error("no previous session in calendar");
    const [s, c] = await Promise.all([this.source.getClose(market, prev.close), this.source.getClose(market, closeTs)]);
    const start = toScaled(s.value), close = toScaled(c.value);
    const evidence = ethers.keccak256(ethers.toUtf8Bytes(canonical({
      market: market.id, source: this.source.name,
      start: { value: s.value, asOf: s.asOf, ref: s.ref }, close: { value: c.value, asOf: c.asOf, ref: c.ref },
    })));
    return { start, close, evidence, outcome: close > start ? 0 : close < start ? 1 : 2 };
  }

  /** Checks that stop a bad value from being posted. Returns a reason string or null. */
  async preflight(roundId, market, r) {
    if (r.start <= 0n || r.close <= 0n) return "non-positive value";
    const hasLast = await this.settlement.hasLast(marketHash(market.id));
    if (hasLast) {
      const last = await this.settlement.lastClose(marketHash(market.id));
      if (last !== r.start) return `continuity break: onchain last close ${last} but source start is ${r.start}`;
    }
    const mh = marketHash(market.id);
    const limit = BigInt((await this.settlement.maxMoveBps(mh)) || (await this.settlement.defaultMaxMoveBps()));
    const diff = r.close > r.start ? r.close - r.start : r.start - r.close;
    if ((diff * 10_000n) / r.start > limit) return `move of ${(diff * 10_000n) / r.start} bps is above the ${limit} bps guard`;
    return null;
  }

  async ensureBond(roundId) {
    const me = await this.address();
    const bond = await this.settlement.bondFor(roundId);
    const settlementAddr = await this.settlement.getAddress();
    if ((await this.usdc.balanceOf(me)) < bond) throw new Error(`wallet holds less than the ${bond} bond`);
    if ((await this.usdc.allowance(me, settlementAddr)) < bond) await (await this.usdc.approve(settlementAddr, ethers.MaxUint256)).wait();
  }

  async tick(now = Math.floor(Date.now() / 1000)) {
    const count = Number(await this.pool.roundCount());
    let nextCursor = null;
    for (let id = this.cursor; id <= count; id++) {
      let done = false;
      try { done = await this.handle(id, now); } catch (e) {
        await this.alerts.notify("error", `err:${id}:${e.shortMessage || e.message}`, `Round ${id}: ${e.shortMessage || e.message}`);
      }
      if (!done && nextCursor === null) nextCursor = id;
    }
    this.cursor = nextCursor === null ? count + 1 : nextCursor;
  }

  /** Returns true when nothing more will ever be needed for this round. */
  async handle(id, now) {
    const [state, , , close, deadline] = await this.pool.roundInfo(id);
    const closeTs = Number(close);
    const k = await this.settlement.getCase(id);
    const status = Number(k.status);
    const market = this.byHash.get(await this.pool.marketOf(id));
    const fin = this.roles.has("finalize");

    if (Number(state) !== 0) { // pool already final or void
      if (status !== STATUS.None && status !== STATUS.Resolved) {
        if (fin) await (await this.settlement.release(id)).wait(); // free any bonds still held
        return !fin;
      }
      return true;
    }
    if (!market) return false; // a market this service does not know; leave it to someone else

    if (now >= Number(deadline)) { // nobody settled in 48 hours: refund everyone
      if (fin) {
        await this.alerts.notify("error", `refund:${id}`, `Round ${id} (${market.name}) was not settled in time: refunding all players.`);
        await (await this.pool.refundRound(id)).wait();
        if (status !== STATUS.None) await (await this.settlement.release(id)).wait();
      }
      return false;
    }
    if (now < closeTs + REPORT_DELAY + SAFETY) return false;

    if (status === STATUS.None) {
      if (this.roles.has("report")) await this.doReport(id, market, closeTs);
      return false;
    }
    if (status === STATUS.Reported || status === STATUS.Attested) {
      const windowEnd = Number(k.windowEnd);
      if (status === STATUS.Reported && k.needsAttest && this.roles.has("attest") && now < windowEnd && k.reporter !== (await this.address())) {
        await this.doAttest(id, market, closeTs, k);
      }
      if (this.roles.has("challenge") && now < windowEnd && k.reporter !== (await this.address())) {
        await this.doChallenge(id, market, closeTs, k);
      }
      const clean = Number(k.flagReason) === 0;
      const ready = status === STATUS.Attested || !k.needsAttest;
      if (fin && now >= windowEnd + SAFETY) {
        if (clean && ready) await (await this.settlement.finalizeUnchallenged(id)).wait();
        else if (!clean) await this.alerts.notify("error", `flag:${id}`, `Round ${id} (${market.name}) result is flagged (reason ${k.flagReason}). Signers must approve or void it.`);
        else await this.alerts.notify("error", `noattest:${id}`, `Round ${id} (${market.name}) got no second source in time. Signers must approve or void it.`);
      }
      return false;
    }
    if (status === STATUS.Challenged) {
      await this.alerts.notify("error", `dispute:${id}`, `Round ${id} (${market.name}) is in dispute. Signers must vote (3 of 5).`);
    }
    return false;
  }

  async doReport(id, market, closeTs) {
    let r;
    try { r = await this.read(market, closeTs); } catch (e) {
      await this.alerts.notify("warn", `src:${id}:${e.message}`, `Round ${id} (${market.name}): source not ready: ${e.message}. Will retry.`);
      return;
    }
    const bad = await this.preflight(id, market, r);
    if (bad && !this.opts.reportFlagged) {
      await this.alerts.notify("error", `hold:${id}`, `Round ${id} (${market.name}) NOT reported: ${bad}. A human must decide.`);
      return;
    }
    await this.ensureBond(id);
    await (await this.settlement.report(id, r.start, r.close, r.evidence)).wait();
  }

  async doAttest(id, market, closeTs, k) {
    let r;
    try { r = await this.read(market, closeTs); } catch (e) {
      await this.alerts.notify("warn", `srcB:${id}:${e.message}`, `Round ${id} (${market.name}): second source not ready: ${e.message}. Will retry.`);
      return;
    }
    const a = k.reporterClaim;
    if (r.outcome === Number(a.outcome) && !(r.start === a.startValue && r.close === a.closeValue)) {
      // Same direction, different numbers: confirming would bless values we do not hold. Leave it to the signers.
      await this.alerts.notify("error", `valdiff:${id}`, `Round ${id} (${market.name}): sources agree on the outcome but not the values (A ${a.startValue}->${a.closeValue}, B ${r.start}->${r.close}). Not attesting.`);
      return;
    }
    await this.ensureBond(id);
    if (r.outcome !== Number(a.outcome)) {
      await this.alerts.notify("error", `disagree:${id}`, `Round ${id} (${market.name}): second source DISAGREES on the outcome. Opening a dispute.`);
    }
    await (await this.settlement.attest(id, r.start, r.close, r.evidence)).wait();
  }

  async doChallenge(id, market, closeTs, k) {
    let r;
    try { r = await this.read(market, closeTs); } catch (_) { return; } // a watcher that cannot read stays quiet
    if (r.outcome === Number(k.reporterClaim.outcome)) return;
    await this.alerts.notify("error", `challenge:${id}`, `Round ${id} (${market.name}): reported outcome ${k.reporterClaim.outcome} but our source says ${r.outcome}. Challenging.`);
    await this.ensureBond(id);
    await (await this.settlement.challenge(id, r.start, r.close, r.evidence)).wait();
  }
}

module.exports = { Reporter, canonical, STATUS };
