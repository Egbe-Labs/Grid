// Scheduler: keeps rounds open for every verified market. Idempotent: safe to run as often as you like.
// For session N: lock = close(N-1) - lead, tradeStop = close(N) - lead, closeTime = close(N).
const { ethers } = require("ethers");
const { sessions } = require("./calendar");

const marketHash = (id) => ethers.id(id);

class Scheduler {
  /**
   * @param pool     GridPool contract connected to the scheduler wallet
   * @param markets  array from markets.json
   * @param opts     { ahead=1, requireSeed=true, allowUnverified=false, fromBlock=0, lockBuffer=60 }
   */
  constructor({ pool, markets, alerts, opts = {} }) {
    this.pool = pool; this.markets = markets; this.alerts = alerts;
    this.opts = { ahead: 1, requireSeed: true, allowUnverified: false, fromBlock: 0, lockBuffer: 60, ...opts };
  }

  /** What should exist for a market right now: the next `ahead` sessions whose lock is still in the future. */
  plan(market, now) {
    const list = sessions(market, now - 8 * 86400, now + 14 * 86400);
    const lead = market.leadMinutes * 60;
    const out = [];
    for (let i = 1; i < list.length && out.length < this.opts.ahead; i++) {
      const lock = list[i - 1].close - lead;
      if (lock <= now + this.opts.lockBuffer) continue;
      out.push({
        market, lock, tradeStop: list[i].close - lead, close: list[i].close,
        verified: list[i - 1].verified && list[i].verified,
      });
    }
    return out;
  }

  async existing() {
    // Public RPCs cap eth_getLogs ranges (Base Sepolia: 200 blocks), so scan in small chunks from fromBlock.
    const filter = this.pool.filters.RoundCreated();
    const latest = await (this.pool.runner.provider || this.pool.runner).getBlockNumber();
    const step = this.opts.logChunk || 100;
    const ev = [];
    for (let from = this.opts.fromBlock || 0; from <= latest; from += step) {
      ev.push(...(await this.pool.queryFilter(filter, from, Math.min(from + step - 1, latest))));
    }
    const set = new Set();
    for (const e of ev) set.add(`${e.args.market}:${Number(e.args.closeTime)}`);
    return set;
  }

  async tick(now = Math.floor(Date.now() / 1000)) {
    const created = [];
    if (await this.pool.paused()) {
      await this.alerts.notify("warn", "pool-paused", "Pool is paused: no new rounds opened.");
      return created;
    }
    const have = await this.existing();
    for (const m of this.markets) {
      for (const p of this.plan(m, now)) {
        const key = `${marketHash(m.id)}:${p.close}`;
        if (have.has(key)) continue;
        if (!p.verified && !this.opts.allowUnverified) {
          await this.alerts.notify("warn", `unverified:${m.id}`, `${m.name}: calendar not verified for ${new Date(p.close * 1000).toISOString().slice(0, 10)}; no round opened.`);
          continue;
        }
        if (this.opts.requireSeed && !(await this.pool.treasuryCanSeed())) {
          await this.alerts.notify("error", "seed-short", "Treasury cannot fund the seeds (balance or allowance too low). No rounds opened until it is topped up.");
          return created;
        }
        try {
          const tx = await this.pool.createRound(marketHash(m.id), p.lock, p.tradeStop, p.close);
          const rc = await tx.wait();
          const ev = rc.logs.map((l) => { try { return this.pool.interface.parseLog(l); } catch (_) { return null; } }).find((x) => x && x.name === "RoundCreated");
          created.push({ market: m.id, roundId: Number(ev.args.roundId), lock: p.lock, close: p.close });
          have.add(key);
        } catch (e) {
          await this.alerts.notify("error", `create-fail:${m.id}:${p.close}`, `${m.name}: createRound failed: ${e.shortMessage || e.message}`);
        }
      }
    }
    return created;
  }
}

module.exports = { Scheduler, marketHash };
