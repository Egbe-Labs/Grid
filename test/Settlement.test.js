const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1e6));
const UP = 0, DOWN = 1, FLAT = 2;
const Choice = { None: 0, Reporter: 1, Challenger: 2, Void: 3 };
const MARKET = ethers.id("nikkei-225");
const EVIDENCE = ethers.id("source-record");
const HOUR = 3600;
const BOND = U(100);

async function now() { return (await ethers.provider.getBlock("latest")).timestamp; }
async function increase(s) { await network.provider.send("evm_increaseTime", [s]); await network.provider.send("evm_mine"); }

async function setup() {
  const [owner, reporter, challenger, s1, s2, s3, s4, s5, treasury, a, b, rando] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const list = await (await ethers.getContractFactory("Blocklist")).deploy(owner.address);
  const pool = await (await ethers.getContractFactory("GridPool")).deploy(
    owner.address, await usdc.getAddress(), await list.getAddress(), owner.address, treasury.address, 0);
  const settle = await (await ethers.getContractFactory("Settlement")).deploy(
    owner.address, await pool.getAddress(), await usdc.getAddress(), BOND, U(10_000), 100);
  await pool.setSettlement(await settle.getAddress());
  await settle.setReporter(reporter.address, true);
  await settle.setSigners([s1, s2, s3, s4, s5].map((s) => s.address));
  const poolAddr = await pool.getAddress(), settleAddr = await settle.getAddress();
  for (const s of [reporter, challenger, a, b]) {
    await usdc.mint(s.address, U(100_000));
    await usdc.connect(s).approve(poolAddr, ethers.MaxUint256);
    await usdc.connect(s).approve(settleAddr, ethers.MaxUint256);
  }
  // A round that locks in 1h, closes 10h from now; resultDeadline = close + 48h.
  const t = await now();
  const close = t + 10 * HOUR;
  await pool.createRound(MARKET, t + HOUR, t + 9 * HOUR, close);
  const r = 1;
  await pool.connect(a).stake(r, UP, U(100), 0);
  await pool.connect(b).stake(r, DOWN, U(100), 0);
  return { owner, reporter, challenger, signers: [s1, s2, s3, s4, s5], treasury, a, b, rando, usdc, pool, settle, r, close };
}

async function afterCloseAndDelay(s) { await increase(10 * HOUR + 31 * 60); }

describe("Settlement", () => {
  describe("reporting", () => {
    it("derives the result from the values: higher is UP, lower is DOWN, equal is FLAT", async () => {
      for (const [start, close, expected] of [[100n, 101n, UP], [100n, 99n, DOWN], [100n, 100n, FLAT]]) {
        const s = await setup();
        await afterCloseAndDelay(s);
        await s.settle.connect(s.reporter).report(s.r, start, close, EVIDENCE);
        expect((await s.settle.getCase(s.r)).reporterClaim.outcome).to.equal(expected);
      }
    });

    it("only approved reporters, only after close plus 30 minutes, only once, with a bond", async () => {
      const s = await setup();
      await expect(s.settle.connect(s.rando).report(s.r, 1, 2, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "NotAllowed");
      await increase(10 * HOUR); // right at the close
      await expect(s.settle.connect(s.reporter).report(s.r, 1, 2, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "TooEarly");
      await increase(31 * 60);
      const before = await s.usdc.balanceOf(s.reporter.address);
      await s.settle.connect(s.reporter).report(s.r, 1, 2, EVIDENCE);
      expect(before - (await s.usdc.balanceOf(s.reporter.address))).to.equal(BOND);
      await expect(s.settle.connect(s.reporter).report(s.r, 1, 2, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "WrongStatus");
    });

    it("supports publishing only the result and a fingerprint", async () => {
      const s = await setup();
      await afterCloseAndDelay(s);
      await s.settle.connect(s.reporter).reportOutcome(s.r, DOWN, EVIDENCE);
      const c = await s.settle.getCase(s.r);
      expect(c.reporterClaim.outcome).to.equal(DOWN);
      expect(c.reporterClaim.startValue).to.equal(0);
      expect(c.reporterClaim.evidence).to.equal(EVIDENCE);
    });
  });

  describe("unchallenged results", () => {
    it("become final after 2 hours, return the bond and let winners redeem", async () => {
      const s = await setup();
      await afterCloseAndDelay(s);
      const before = await s.usdc.balanceOf(s.reporter.address);
      await s.settle.connect(s.reporter).report(s.r, 100, 101, EVIDENCE);
      await increase(HOUR);
      await expect(s.settle.finalizeUnchallenged(s.r)).to.be.revertedWithCustomError(s.settle, "TooEarly");
      await increase(HOUR + 1);
      await s.settle.connect(s.rando).finalizeUnchallenged(s.r);
      expect(await s.usdc.balanceOf(s.reporter.address)).to.equal(before);
      const aBefore = await s.usdc.balanceOf(s.a.address);
      await s.pool.connect(s.a).redeem(s.r, UP, U(100));
      expect((await s.usdc.balanceOf(s.a.address)) - aBefore).to.equal(U(195));
      await expect(s.settle.finalizeUnchallenged(s.r)).to.be.revertedWithCustomError(s.settle, "WrongStatus");
    });

    it("a FLAT result refunds everyone through the pool", async () => {
      const s = await setup();
      await afterCloseAndDelay(s);
      await s.settle.connect(s.reporter).report(s.r, 100, 100, EVIDENCE);
      await increase(2 * HOUR + 1);
      await s.settle.finalizeUnchallenged(s.r);
      const bBefore = await s.usdc.balanceOf(s.b.address);
      await s.pool.connect(s.b).redeem(s.r, DOWN, U(100));
      expect((await s.usdc.balanceOf(s.b.address)) - bBefore).to.equal(U(100));
    });
  });

  describe("challenges", () => {
    async function reported(outcomeUp = true) {
      const s = await setup();
      await afterCloseAndDelay(s);
      await s.settle.connect(s.reporter).report(s.r, 100, outcomeUp ? 101 : 99, EVIDENCE);
      return s;
    }

    it("anyone can challenge within 2 hours with a matching bond and a different result", async () => {
      const s = await reported();
      const before = await s.usdc.balanceOf(s.challenger.address);
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      expect(before - (await s.usdc.balanceOf(s.challenger.address))).to.equal(BOND);
      expect((await s.settle.getCase(s.r)).status).to.equal(2);
    });

    it("rejects a challenge that does not change the result, or arrives late, or twice", async () => {
      const s = await reported();
      await expect(s.settle.connect(s.challenger).challenge(s.r, 100, 150, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "BadOutcome");
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      await expect(s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "WrongStatus");
      const s2 = await reported();
      await increase(2 * HOUR + 1);
      await expect(s2.settle.connect(s2.challenger).challenge(s2.r, 100, 99, EVIDENCE)).to.be.revertedWithCustomError(s2.settle, "TooLate");
    });

    it("a challenged result cannot be finalized without the signers", async () => {
      const s = await reported();
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      await increase(3 * HOUR);
      await expect(s.settle.finalizeUnchallenged(s.r)).to.be.revertedWithCustomError(s.settle, "WrongStatus");
    });

    it("3 of 5 signers upholding the reporter pays both bonds to the reporter", async () => {
      const s = await reported();
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      const before = await s.usdc.balanceOf(s.reporter.address);
      await s.settle.connect(s.signers[0]).vote(s.r, Choice.Reporter);
      await s.settle.connect(s.signers[1]).vote(s.r, Choice.Reporter);
      expect((await s.settle.getCase(s.r)).status).to.equal(2); // two votes are not enough
      await s.settle.connect(s.signers[2]).vote(s.r, Choice.Reporter);
      expect((await s.usdc.balanceOf(s.reporter.address)) - before).to.equal(2n * BOND);
      await s.pool.connect(s.a).redeem(s.r, UP, U(100)); // result: UP
    });

    it("3 of 5 signers upholding the challenger pays both bonds to the challenger and sets their result", async () => {
      const s = await reported();
      const cBefore = await s.usdc.balanceOf(s.challenger.address);
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      for (const sg of s.signers.slice(0, 3)) await s.settle.connect(sg).vote(s.r, Choice.Challenger);
      expect((await s.usdc.balanceOf(s.challenger.address)) - cBefore).to.equal(BOND); // net: won the reporter's bond
      const bBefore = await s.usdc.balanceOf(s.b.address);
      await s.pool.connect(s.b).redeem(s.r, DOWN, U(100)); // result: DOWN
      expect((await s.usdc.balanceOf(s.b.address)) - bBefore).to.equal(U(195));
    });

    it("a Void decision returns both bonds and refunds every player", async () => {
      const s = await reported();
      const rBefore = await s.usdc.balanceOf(s.reporter.address);
      const cBefore = await s.usdc.balanceOf(s.challenger.address);
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      for (const sg of s.signers.slice(2)) await s.settle.connect(sg).vote(s.r, Choice.Void);
      expect(await s.usdc.balanceOf(s.reporter.address)).to.equal(rBefore + BOND); // bond back, plus nothing lost
      expect(await s.usdc.balanceOf(s.challenger.address)).to.equal(cBefore);
      const aBefore = await s.usdc.balanceOf(s.a.address);
      await s.pool.connect(s.a).redeem(s.r, UP, U(100));
      expect((await s.usdc.balanceOf(s.a.address)) - aBefore).to.equal(U(100));
    });

    it("non-signers cannot vote, and signers vote only once", async () => {
      const s = await reported();
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      await expect(s.settle.connect(s.rando).vote(s.r, Choice.Void)).to.be.revertedWithCustomError(s.settle, "NotAllowed");
      await s.settle.connect(s.signers[0]).vote(s.r, Choice.Void);
      await expect(s.settle.connect(s.signers[0]).vote(s.r, Choice.Void)).to.be.revertedWithCustomError(s.settle, "NotAllowed");
    });

    it("a split vote resolves nothing, and the pool deadline refund still protects players", async () => {
      const s = await reported();
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      await s.settle.connect(s.signers[0]).vote(s.r, Choice.Reporter);
      await s.settle.connect(s.signers[1]).vote(s.r, Choice.Reporter);
      await s.settle.connect(s.signers[2]).vote(s.r, Choice.Challenger);
      await s.settle.connect(s.signers[3]).vote(s.r, Choice.Challenger);
      await s.settle.connect(s.signers[4]).vote(s.r, Choice.Void);
      expect((await s.settle.getCase(s.r)).status).to.equal(2);
      await increase(49 * HOUR);
      await s.pool.refundRound(s.r);
      const rBefore = await s.usdc.balanceOf(s.reporter.address);
      const cBefore = await s.usdc.balanceOf(s.challenger.address);
      await s.settle.release(s.r);
      expect((await s.usdc.balanceOf(s.reporter.address)) - rBefore).to.equal(BOND);
      expect((await s.usdc.balanceOf(s.challenger.address)) - cBefore).to.equal(BOND);
      await s.pool.connect(s.a).redeem(s.r, UP, U(100));
    });
  });

  describe("missing results and the 48 hour timeout", () => {
    it("lets a signer propose a result after 24 hours, and 3 signers accept it with no bonds", async () => {
      const s = await setup();
      await increase(10 * HOUR + 23 * HOUR);
      await expect(s.settle.connect(s.signers[0]).proposeManual(s.r, UP, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "TooEarly");
      await increase(2 * HOUR);
      await expect(s.settle.connect(s.rando).proposeManual(s.r, UP, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "NotAllowed");
      await s.settle.connect(s.signers[0]).proposeManual(s.r, UP, EVIDENCE);
      await expect(s.settle.connect(s.signers[0]).vote(s.r, Choice.Challenger)).to.be.revertedWithCustomError(s.settle, "BadOutcome");
      for (const sg of s.signers.slice(0, 3)) await s.settle.connect(sg).vote(s.r, Choice.Reporter);
      await s.pool.connect(s.a).redeem(s.r, UP, U(100));
      expect(await s.usdc.balanceOf(await s.settle.getAddress())).to.equal(0);
    });

    it("signers cannot override a result that was reported", async () => {
      const s = await setup();
      await afterCloseAndDelay(s);
      await s.settle.connect(s.reporter).report(s.r, 1, 2, EVIDENCE);
      await increase(24 * HOUR);
      await expect(s.settle.connect(s.signers[0]).proposeManual(s.r, DOWN, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "WrongStatus");
    });

    it("with no report and no vote, anyone refunds everyone at 48 hours", async () => {
      const s = await setup();
      await increase(10 * HOUR + 47 * HOUR);
      await expect(s.pool.refundRound(s.r)).to.be.revertedWithCustomError(s.pool, "TooEarly");
      await increase(2 * HOUR);
      await s.pool.refundRound(s.r);
      const bBefore = await s.usdc.balanceOf(s.b.address);
      await s.pool.connect(s.b).redeem(s.r, DOWN, U(100));
      expect((await s.usdc.balanceOf(s.b.address)) - bBefore).to.equal(U(100));
    });

    it("a result reported near the deadline cannot trap the reporter's bond", async () => {
      const s = await setup();
      await increase(10 * HOUR + 47 * HOUR + 30 * 60);
      await s.settle.connect(s.reporter).report(s.r, 100, 101, EVIDENCE);
      await increase(HOUR + 31 * 60); // deadline passes during the challenge window
      await s.pool.refundRound(s.r);
      await expect(s.settle.finalizeUnchallenged(s.r)).to.be.reverted;
      const before = await s.usdc.balanceOf(s.reporter.address);
      await s.settle.release(s.r);
      expect((await s.usdc.balanceOf(s.reporter.address)) - before).to.equal(BOND);
      await expect(s.settle.release(s.r)).to.be.revertedWithCustomError(s.settle, "WrongStatus");
    });

    it("release is refused while the round is still open", async () => {
      const s = await setup();
      await afterCloseAndDelay(s);
      await s.settle.connect(s.reporter).report(s.r, 100, 101, EVIDENCE);
      await expect(s.settle.release(s.r)).to.be.revertedWithCustomError(s.settle, "TooEarly");
    });
  });

  describe("admin", () => {
    it("requires exactly five distinct signers and an owner", async () => {
      const s = await setup();
      const addrs = s.signers.map((x) => x.address);
      await expect(s.settle.setSigners(addrs)).to.be.revertedWith("already set");
      await expect(s.settle.queueSigners(addrs.slice(0, 4))).to.be.revertedWith("need 5 signers");
      await expect(s.settle.queueSigners([...addrs.slice(0, 4), addrs[0]])).to.be.revertedWith("bad signer");
      await expect(s.settle.connect(s.rando).queueSigners(addrs)).to.be.reverted;
      await expect(s.settle.connect(s.rando).setReporter(s.rando.address, true)).to.be.reverted;
    });

    it("holds no funds once every case is resolved", async () => {
      const s = await setup();
      await afterCloseAndDelay(s);
      await s.settle.connect(s.reporter).report(s.r, 100, 101, EVIDENCE);
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      for (const sg of s.signers.slice(0, 3)) await s.settle.connect(sg).vote(s.r, Choice.Challenger);
      expect(await s.usdc.balanceOf(await s.settle.getAddress())).to.equal(0);
    });
  });

  describe("protections", () => {
    it("the bond scales with the pool, between the minimum and the cap", async () => {
      const s = await setup();
      expect(await s.settle.bondFor(s.r)).to.equal(BOND); // 200 USDC pool: 1% is below the 100 minimum
      await s.pool.connect(s.a).stake(s.r, UP, U(50_000), 0);
      expect(await s.settle.bondFor(s.r)).to.equal(U(502)); // 50,200 USDC pool: 1% = 502
      await s.settle.setBond(U(100), U(300), 100);
      expect(await s.settle.bondFor(s.r)).to.equal(U(300)); // capped
      await expect(s.settle.setBond(U(100), U(50), 100)).to.be.revertedWith("bad bond");
      await expect(s.settle.connect(s.rando).setBond(1, 2, 3)).to.be.reverted;
    });

    it("the reporter and challenger post the scaled bond, fixed when the result was reported", async () => {
      const s = await setup();
      await s.pool.connect(s.a).stake(s.r, UP, U(50_000), 0);
      await afterCloseAndDelay(s);
      const before = await s.usdc.balanceOf(s.reporter.address);
      await s.settle.connect(s.reporter).report(s.r, 100, 101, EVIDENCE);
      const bond = (await s.settle.getCase(s.r)).bond;
      expect(before - (await s.usdc.balanceOf(s.reporter.address))).to.equal(bond);
      await s.settle.setBond(U(1), U(2), 1); // later changes do not touch the open case
      const cBefore = await s.usdc.balanceOf(s.challenger.address);
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      expect(cBefore - (await s.usdc.balanceOf(s.challenger.address))).to.equal(bond);
    });

    it("3 signers can veto a reported result inside the window, and the reporter gets the bond back", async () => {
      const s = await setup();
      await afterCloseAndDelay(s);
      const before = await s.usdc.balanceOf(s.reporter.address);
      await s.settle.connect(s.reporter).report(s.r, 100, 101, EVIDENCE);
      await expect(s.settle.connect(s.signers[0]).vote(s.r, Choice.Reporter)).to.be.revertedWithCustomError(s.settle, "BadOutcome");
      for (const sg of s.signers.slice(0, 3)) await s.settle.connect(sg).vote(s.r, Choice.Void);
      expect(await s.usdc.balanceOf(s.reporter.address)).to.equal(before);
      const aBefore = await s.usdc.balanceOf(s.a.address);
      await s.pool.connect(s.a).redeem(s.r, UP, U(100));
      expect((await s.usdc.balanceOf(s.a.address)) - aBefore).to.equal(U(100)); // refunded, not paid
      expect(await s.usdc.balanceOf(await s.settle.getAddress())).to.equal(0);
    });

    it("signers cannot veto after the challenge window", async () => {
      const s = await setup();
      await afterCloseAndDelay(s);
      await s.settle.connect(s.reporter).report(s.r, 100, 101, EVIDENCE);
      await increase(2 * HOUR + 1);
      await expect(s.settle.connect(s.signers[0]).vote(s.r, Choice.Void)).to.be.revertedWithCustomError(s.settle, "TooLate");
    });

    it("a new signer group is announced, waits 48 hours, then takes over", async () => {
      const s = await setup();
      const next = [s.a, s.b, s.rando, s.treasury, s.challenger].map((x) => x.address);
      await s.settle.queueSigners(next);
      await expect(s.settle.applySigners()).to.be.revertedWithCustomError(s.settle, "TooEarly");
      await increase(48 * HOUR + 1);
      await s.settle.applySigners();
      expect(await s.settle.isSigner(next[0])).to.equal(true);
      expect(await s.settle.isSigner(s.signers[0].address)).to.equal(false);
      await expect(s.settle.applySigners()).to.be.revertedWith("nothing queued");
    });

    it("a queued change can be cancelled, and nothing changes in the meantime", async () => {
      const s = await setup();
      await s.settle.queueSigners([s.a, s.b, s.rando, s.treasury, s.challenger].map((x) => x.address));
      await s.settle.cancelSigners();
      await increase(49 * HOUR);
      await expect(s.settle.applySigners()).to.be.revertedWith("nothing queued");
      expect(await s.settle.isSigner(s.signers[0].address)).to.equal(true);
    });

    it("signer changes are frozen while a dispute is open, and unfreeze once it resolves", async () => {
      const s = await setup();
      await afterCloseAndDelay(s);
      await s.settle.connect(s.reporter).report(s.r, 100, 101, EVIDENCE);
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      expect(await s.settle.openDisputes()).to.equal(1);
      await s.settle.queueSigners([s.a, s.b, s.rando, s.treasury, s.challenger].map((x) => x.address));
      await increase(49 * HOUR); // also past the pool deadline
      await expect(s.settle.applySigners()).to.be.revertedWith("dispute open");
      await s.pool.refundRound(s.r);
      await s.settle.release(s.r);
      expect(await s.settle.openDisputes()).to.equal(0);
      await s.settle.applySigners();
    });

    it("the dispute counter also clears when signers decide", async () => {
      const s = await setup();
      await afterCloseAndDelay(s);
      await s.settle.connect(s.reporter).report(s.r, 100, 101, EVIDENCE);
      await s.settle.connect(s.challenger).challenge(s.r, 100, 99, EVIDENCE);
      for (const sg of s.signers.slice(0, 3)) await s.settle.connect(sg).vote(s.r, Choice.Void);
      expect(await s.settle.openDisputes()).to.equal(0);
    });

    it("reporting time follows the round's own close time", async () => {
      const s = await setup();
      expect(await s.pool.roundInfo(s.r).then((i) => i.closeTime)).to.equal(s.close);
      await increase(10 * HOUR - 60);
      await expect(s.settle.connect(s.reporter).report(s.r, 1, 2, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "TooEarly");
    });
  });
});
