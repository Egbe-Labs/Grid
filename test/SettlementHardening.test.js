const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1e6));
const UP = 0, DOWN = 1, FLAT = 2;
const Choice = { None: 0, Reporter: 1, Challenger: 2, Void: 3 };
const Status = { None: 0, Reported: 1, Challenged: 2, Resolved: 3, Attested: 4 };
const MARKET = ethers.id("nikkei-225");
const EVIDENCE = ethers.id("source-record");
const HOUR = 3600;
const BOND = U(100);

async function now() { return (await ethers.provider.getBlock("latest")).timestamp; }
async function increase(s) { await network.provider.send("evm_increaseTime", [s]); await network.provider.send("evm_mine"); }

// Two rounds on one market: round 1 closes 10h from now, round 2 closes a day after that.
async function setup({ two = false } = {}) {
  const [owner, rep1, rep2, challenger, s1, s2, s3, s4, s5, treasury, a, b] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const list = await (await ethers.getContractFactory("Blocklist")).deploy(owner.address);
  const pool = await (await ethers.getContractFactory("GridPool")).deploy(
    owner.address, await usdc.getAddress(), await list.getAddress(), owner.address, treasury.address, 0);
  const settle = await (await ethers.getContractFactory("Settlement")).deploy(
    owner.address, await pool.getAddress(), await usdc.getAddress(), BOND, U(10_000), 100);
  await pool.setSettlement(await settle.getAddress());
  await settle.setReporter(rep1.address, true);
  await settle.setReporter(rep2.address, true);
  await settle.setSigners([s1, s2, s3, s4, s5].map((x) => x.address));
  if (two) await settle.setAttestationsRequired(2);
  const poolAddr = await pool.getAddress(), settleAddr = await settle.getAddress();
  for (const x of [rep1, rep2, challenger, a, b]) {
    await usdc.mint(x.address, U(100_000));
    await usdc.connect(x).approve(poolAddr, ethers.MaxUint256);
    await usdc.connect(x).approve(settleAddr, ethers.MaxUint256);
  }
  const t = await now();
  await pool.createRound(MARKET, t + HOUR, t + 9 * HOUR, t + 10 * HOUR);
  await pool.createRound(MARKET, t + 2 * HOUR, t + 33 * HOUR, t + 34 * HOUR);
  for (const r of [1, 2]) {
    await pool.connect(a).stake(r, UP, U(100), 0);
    await pool.connect(b).stake(r, DOWN, U(100), 0);
  }
  return { owner, rep1, rep2, challenger, signers: [s1, s2, s3, s4, s5], treasury, a, b, usdc, pool, settle, settleAddr };
}
const toRound1Report = () => increase(10 * HOUR + 31 * 60);
const approveWith = async (s, r, choice, n = 3) => { for (const sg of s.signers.slice(0, n)) await s.settle.connect(sg).vote(r, choice); };

describe("Settlement hardening", () => {
  describe("continuity: a round must start where the last one ended", () => {
    async function afterRound1(s, close = 101) {
      await toRound1Report();
      await s.settle.connect(s.rep1).report(1, 100, close, EVIDENCE);
      await increase(2 * HOUR + 1);
      await s.settle.finalizeUnchallenged(1);
      await increase(24 * HOUR); // on to round 2's close
    }

    it("a matching start passes without a flag", async () => {
      const s = await setup();
      await afterRound1(s);
      expect(await s.settle.lastClose(MARKET)).to.equal(101);
      await s.settle.connect(s.rep1).report(2, 101, 102, EVIDENCE);
      expect((await s.settle.getCase(2)).flagReason).to.equal(0);
    });

    it("a different start is flagged, cannot finalize on the clock, and needs signer approval", async () => {
      const s = await setup();
      await afterRound1(s);
      await s.settle.connect(s.rep1).report(2, 100, 102, EVIDENCE); // should have started at 101
      expect((await s.settle.getCase(2)).flagReason).to.equal(1);
      await increase(2 * HOUR + 1);
      await expect(s.settle.finalizeUnchallenged(2)).to.be.revertedWithCustomError(s.settle, "NotAllowed");
      await approveWith(s, 2, Choice.Reporter);
      const aBefore = await s.usdc.balanceOf(s.a.address);
      await s.pool.connect(s.a).redeem(2, UP, U(100));
      expect((await s.usdc.balanceOf(s.a.address)) - aBefore).to.equal(U(195));
    });

    it("a void clears the anchor, so the next start is not compared with an unknown close", async () => {
      const s = await setup();
      await afterRound1(s);
      expect(await s.settle.hasLast(MARKET)).to.equal(true);
      await s.settle.connect(s.rep1).report(2, 101, 102, EVIDENCE);
      await approveWith(s, 2, Choice.Void); // veto inside the window
      expect(await s.settle.hasLast(MARKET)).to.equal(false);
    });
  });

  describe("large-move guard", () => {
    it("flags a move above 20% and holds it for the signers", async () => {
      const s = await setup();
      await toRound1Report();
      await s.settle.connect(s.rep1).report(1, 100, 150, EVIDENCE);
      expect((await s.settle.getCase(1)).flagReason).to.equal(2);
      await expect(s.settle.connect(s.signers[0]).vote(1, Choice.Reporter)).to.be.revertedWithCustomError(s.settle, "TooEarly");
      await increase(2 * HOUR + 1);
      await expect(s.settle.finalizeUnchallenged(1)).to.be.revertedWithCustomError(s.settle, "NotAllowed");
      await approveWith(s, 1, Choice.Reporter);
      await s.pool.connect(s.a).redeem(1, UP, U(100));
      expect(await s.usdc.balanceOf(s.settleAddr)).to.equal(0);
    });

    it("signers can reject a flagged result by voiding, even after its window", async () => {
      const s = await setup();
      await toRound1Report();
      await s.settle.connect(s.rep1).report(1, 100, 150, EVIDENCE);
      await increase(5 * HOUR);
      await approveWith(s, 1, Choice.Void);
      const aBefore = await s.usdc.balanceOf(s.a.address);
      await s.pool.connect(s.a).redeem(1, UP, U(100));
      expect((await s.usdc.balanceOf(s.a.address)) - aBefore).to.equal(U(100));
    });

    it("the limit can be raised for one market, and a start of zero or less is always flagged", async () => {
      const s = await setup();
      await s.settle.setMaxMove(MARKET, 6000);
      await toRound1Report();
      await s.settle.connect(s.rep1).report(1, 100, 150, EVIDENCE);
      expect((await s.settle.getCase(1)).flagReason).to.equal(0);
      const s2 = await setup();
      await toRound1Report();
      await s2.settle.connect(s2.rep1).report(1, -5, 5, EVIDENCE);
      expect((await s2.settle.getCase(1)).flagReason).to.equal(2);
      await expect(s2.settle.setMaxMove(MARKET, 10_001)).to.be.revertedWith("bps");
      await expect(s2.settle.connect(s2.a).setMaxMove(MARKET, 1)).to.be.reverted;
    });

    it("rejects absurd values", async () => {
      const s = await setup();
      await toRound1Report();
      await expect(s.settle.connect(s.rep1).report(1, 1, ethers.MaxInt256, EVIDENCE)).to.be.revertedWith("value range");
    });
  });

  describe("result-only reports", () => {
    it("are flagged when there is no second source, and not when two sources are required", async () => {
      const s = await setup();
      await toRound1Report();
      await s.settle.connect(s.rep1).reportOutcome(1, UP, EVIDENCE);
      expect((await s.settle.getCase(1)).flagReason).to.equal(3);
      const s2 = await setup({ two: true });
      await toRound1Report();
      await s2.settle.connect(s2.rep1).reportOutcome(1, UP, EVIDENCE);
      expect((await s2.settle.getCase(1)).flagReason).to.equal(0);
    });

    it("do not anchor the next round's start", async () => {
      const s = await setup({ two: true });
      await toRound1Report();
      await s.settle.connect(s.rep1).reportOutcome(1, UP, EVIDENCE);
      await s.settle.connect(s.rep2).attestOutcome(1, UP, EVIDENCE);
      await increase(2 * HOUR + 1);
      await s.settle.finalizeUnchallenged(1);
      expect(await s.settle.hasLast(MARKET)).to.equal(false);
    });
  });

  describe("two independent sources", () => {
    it("a single report cannot finalize when two are required", async () => {
      const s = await setup({ two: true });
      await toRound1Report();
      await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
      await increase(10 * HOUR);
      await expect(s.settle.finalizeUnchallenged(1)).to.be.revertedWithCustomError(s.settle, "WrongStatus");
    });

    it("a matching attestation opens the challenge window; then the result finalizes and both bonds return", async () => {
      const s = await setup({ two: true });
      await toRound1Report();
      const [b1, b2] = await Promise.all([s.rep1, s.rep2].map((x) => s.usdc.balanceOf(x.address)));
      await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
      await increase(HOUR);
      await s.settle.connect(s.rep2).attest(1, 100, 101, ethers.id("other-source"));
      expect((await s.settle.getCase(1)).status).to.equal(Status.Attested);
      await increase(HOUR);
      await expect(s.settle.finalizeUnchallenged(1)).to.be.revertedWithCustomError(s.settle, "TooEarly");
      await increase(HOUR + 1);
      await s.settle.finalizeUnchallenged(1);
      expect(await s.usdc.balanceOf(s.rep1.address)).to.equal(b1);
      expect(await s.usdc.balanceOf(s.rep2.address)).to.equal(b2);
      expect(await s.usdc.balanceOf(s.settleAddr)).to.equal(0);
    });

    it("only a different approved reporter can attest, inside the 3 hour window", async () => {
      const s = await setup({ two: true });
      await toRound1Report();
      await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
      await expect(s.settle.connect(s.rep1).attest(1, 100, 101, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "NotAllowed");
      await expect(s.settle.connect(s.challenger).attest(1, 100, 101, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "NotAllowed");
      await increase(3 * HOUR + 1);
      await expect(s.settle.connect(s.rep2).attest(1, 100, 101, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "TooLate");
    });

    it("attest is refused when a single source was enough for that report", async () => {
      const s = await setup();
      await toRound1Report();
      await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
      await expect(s.settle.connect(s.rep2).attest(1, 100, 101, EVIDENCE)).to.be.revertedWithCustomError(s.settle, "WrongStatus");
    });

    it("a disagreeing second source opens a dispute at once, with no outside challenger", async () => {
      const s = await setup({ two: true });
      await toRound1Report();
      await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
      await s.settle.connect(s.rep2).attest(1, 100, 99, EVIDENCE); // sources disagree on the direction
      const c = await s.settle.getCase(1);
      expect(c.status).to.equal(Status.Challenged);
      expect(c.challenger).to.equal(s.rep2.address);
      expect(await s.settle.openDisputes()).to.equal(1);
    });

    it("when the disagreeing source is right, the first reporter loses the bond and the allowlist spot", async () => {
      const s = await setup({ two: true });
      await toRound1Report();
      const r2Before = await s.usdc.balanceOf(s.rep2.address);
      await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
      await s.settle.connect(s.rep2).attest(1, 100, 99, EVIDENCE);
      await approveWith(s, 1, Choice.Challenger);
      expect((await s.usdc.balanceOf(s.rep2.address)) - r2Before).to.equal(BOND);
      expect(await s.settle.isReporter(s.rep1.address)).to.equal(false);
      expect(await s.settle.isReporter(s.rep2.address)).to.equal(true);
      const bBefore = await s.usdc.balanceOf(s.b.address);
      await s.pool.connect(s.b).redeem(1, DOWN, U(100));
      expect((await s.usdc.balanceOf(s.b.address)) - bBefore).to.equal(U(195));
      expect(await s.usdc.balanceOf(s.settleAddr)).to.equal(0);
    });

    it("an attested result can still be challenged, and if the challenger is right both reporters are slashed", async () => {
      const s = await setup({ two: true });
      await toRound1Report();
      const cBefore = await s.usdc.balanceOf(s.challenger.address);
      await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
      await s.settle.connect(s.rep2).attest(1, 100, 101, EVIDENCE);
      await s.settle.connect(s.challenger).challenge(1, 100, 99, EVIDENCE);
      await approveWith(s, 1, Choice.Challenger);
      expect((await s.usdc.balanceOf(s.challenger.address)) - cBefore).to.equal(2n * BOND); // net: both reporters' bonds
      expect(await s.settle.isReporter(s.rep1.address)).to.equal(false);
      expect(await s.settle.isReporter(s.rep2.address)).to.equal(false);
      expect(await s.settle.openDisputes()).to.equal(0);
      expect(await s.usdc.balanceOf(s.settleAddr)).to.equal(0);
    });

    it("an attested result upheld in a dispute splits the challenger's bond between the two reporters", async () => {
      const s = await setup({ two: true });
      await toRound1Report();
      const [b1, b2] = await Promise.all([s.rep1, s.rep2].map((x) => s.usdc.balanceOf(x.address)));
      await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
      await s.settle.connect(s.rep2).attest(1, 100, 101, EVIDENCE);
      await s.settle.connect(s.challenger).challenge(1, 100, 99, EVIDENCE);
      await approveWith(s, 1, Choice.Reporter);
      expect((await s.usdc.balanceOf(s.rep1.address)) - b1).to.equal(BOND / 2n);
      expect((await s.usdc.balanceOf(s.rep2.address)) - b2).to.equal(BOND / 2n);
      expect(await s.settle.isReporter(s.rep1.address)).to.equal(true);
    });

    it("with no second source in time, only the signers can move the result: approve or void", async () => {
      for (const choice of [Choice.Reporter, Choice.Void]) {
        const s = await setup({ two: true });
        await toRound1Report();
        await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
        expect(await s.settle.needsApproval(1)).to.equal(false);
        await increase(3 * HOUR + 1);
        expect(await s.settle.needsApproval(1)).to.equal(true);
        await expect(s.settle.finalizeUnchallenged(1)).to.be.revertedWithCustomError(s.settle, "WrongStatus");
        await approveWith(s, 1, choice);
        expect(await s.usdc.balanceOf(s.settleAddr)).to.equal(0);
      }
    });

    it("signers can veto an attested result inside its challenge window", async () => {
      const s = await setup({ two: true });
      await toRound1Report();
      await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
      await s.settle.connect(s.rep2).attest(1, 100, 101, EVIDENCE);
      await approveWith(s, 1, Choice.Void);
      const aBefore = await s.usdc.balanceOf(s.a.address);
      await s.pool.connect(s.a).redeem(1, UP, U(100));
      expect((await s.usdc.balanceOf(s.a.address)) - aBefore).to.equal(U(100));
      expect(await s.usdc.balanceOf(s.settleAddr)).to.equal(0);
    });

    it("the 48 hour refund still frees every bond when nothing resolves", async () => {
      const s = await setup({ two: true });
      await toRound1Report();
      await s.settle.connect(s.rep1).report(1, 100, 101, EVIDENCE);
      await s.settle.connect(s.rep2).attest(1, 100, 101, EVIDENCE);
      await s.settle.connect(s.challenger).challenge(1, 100, 99, EVIDENCE);
      await increase(49 * HOUR);
      await s.pool.refundRound(1);
      await s.settle.release(1);
      expect(await s.usdc.balanceOf(s.settleAddr)).to.equal(0);
      expect(await s.settle.openDisputes()).to.equal(0);
      expect(await s.settle.hasLast(MARKET)).to.equal(false);
    });

    it("requires 1 or 2 sources, set by the owner", async () => {
      const s = await setup();
      await expect(s.settle.setAttestationsRequired(3)).to.be.revertedWith("1 or 2");
      await expect(s.settle.connect(s.a).setAttestationsRequired(2)).to.be.reverted;
    });
  });
});
