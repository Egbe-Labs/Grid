const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1e6)); // USDC units
const UP = 0, DOWN = 1, FLAT = 2;
const MARKET = ethers.id("nikkei-225");
const OTHER_MARKET = ethers.id("ftse-100");
const HOUR = 3600;

async function now() { return (await ethers.provider.getBlock("latest")).timestamp; }
async function increase(s) { await network.provider.send("evm_increaseTime", [s]); await network.provider.send("evm_mine"); }

async function setup({ seed = 0 } = {}) {
  const [owner, settle, treasury, board, a, b, c, d, e, f, g] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const list = await (await ethers.getContractFactory("Blocklist")).deploy(owner.address);
  const pool = await (await ethers.getContractFactory("GridPool")).deploy(
    owner.address, await usdc.getAddress(), await list.getAddress(), settle.address, treasury.address, U(seed));
  await pool.setBoard(board.address);
  const poolAddr = await pool.getAddress();
  for (const s of [a, b, c, d, e, f, g, treasury]) {
    await usdc.mint(s.address, U(1_000_000));
    await usdc.connect(s).approve(poolAddr, ethers.MaxUint256);
  }
  async function newRound(lockIn = HOUR) {
    const t = await now();
    await pool.createRound(MARKET, t + lockIn, t + lockIn + 6 * HOUR, t + lockIn + 7 * HOUR); // close; refund deadline = close + 48h
    return await pool.roundCount();
  }
  return { owner, settle, treasury, board, a, b, c, d, e, f, g, usdc, list, pool, poolAddr, newRound };
}

describe("GridPool", () => {
  describe("entry and withdrawal", () => {
    it("takes stakes and mints position tokens, then lets players withdraw until lock", async () => {
      const { pool, usdc, a, newRound } = await setup();
      const r = await newRound();
      const before = await usdc.balanceOf(a.address);
      await pool.connect(a).stake(r, UP, U(100), 0);
      expect(await pool.balanceOf(a.address, await pool.positionId(r, UP))).to.equal(U(100));
      expect(await usdc.balanceOf(a.address)).to.equal(before - U(100));
      await pool.connect(a).withdraw(r, UP, U(40));
      await pool.connect(a).withdraw(r, UP, U(60));
      expect(await usdc.balanceOf(a.address)).to.equal(before);
      expect(await pool.balanceOf(a.address, await pool.positionId(r, UP))).to.equal(0);
    });

    it("rejects entry and withdrawal at or after lock, and stakes below 1 USDC", async () => {
      const { pool, a, newRound } = await setup();
      const r = await newRound();
      await expect(pool.connect(a).stake(r, UP, U(0.5), 0)).to.be.revertedWithCustomError(pool, "BadAmount");
      await pool.connect(a).stake(r, UP, U(10), 0);
      await increase(HOUR);
      await expect(pool.connect(a).stake(r, UP, U(10), 0)).to.be.revertedWithCustomError(pool, "TooLate");
      await expect(pool.connect(a).withdraw(r, UP, U(10))).to.be.revertedWithCustomError(pool, "TooLate");
    });

    it("blocks ineligible wallets from staking", async () => {
      const { pool, list, a, newRound } = await setup();
      const r = await newRound();
      await list.setBlocked(a.address, true);
      await expect(pool.connect(a).stake(r, UP, U(10), 0)).to.be.revertedWithCustomError(pool, "NotEligible");
    });

    it("pause blocks new entries but not withdrawals", async () => {
      const { pool, a, b, newRound } = await setup();
      const r = await newRound();
      await pool.connect(a).stake(r, UP, U(10), 0);
      await pool.pause();
      await expect(pool.connect(b).stake(r, UP, U(10), 0)).to.be.revertedWithCustomError(pool, "EnforcedPause");
      await pool.connect(a).withdraw(r, UP, U(10));
    });
  });

  describe("payouts", () => {
    it("matches the PRD example: 600 UP vs 400 DOWN, 100 stake returns 163.33 or 242.50", async () => {
      for (const [winner, who, expected] of [[UP, "a", 163_333_333n], [DOWN, "b", 242_500_000n]]) {
        const s = await setup();
        const r = await s.newRound();
        await s.pool.connect(s.a).stake(r, UP, U(100), 0);
        await s.pool.connect(s.c).stake(r, UP, U(500), 0);
        await s.pool.connect(s.b).stake(r, DOWN, U(100), 0);
        await s.pool.connect(s.d).stake(r, DOWN, U(300), 0);
        await increase(HOUR);
        await s.pool.connect(s.settle).finalize(r, winner);
        const w = s[who];
        const before = await s.usdc.balanceOf(w.address);
        await s.pool.connect(w).redeem(r, winner, U(100));
        expect((await s.usdc.balanceOf(w.address)) - before).to.equal(expected);
      }
    });

    it("pays nothing to losing tokens", async () => {
      const { pool, settle, a, b, newRound } = await setup();
      const r = await newRound();
      await pool.connect(a).stake(r, UP, U(100), 0);
      await pool.connect(b).stake(r, DOWN, U(100), 0);
      await increase(HOUR);
      await pool.connect(settle).finalize(r, UP);
      await expect(pool.connect(b).redeem(r, DOWN, U(100))).to.be.revertedWithCustomError(pool, "WrongState");
    });

    it("refunds everyone 1:1 on a flat close, including the platform seed", async () => {
      const { pool, usdc, settle, treasury, a, b, newRound } = await setup({ seed: 50 });
      const r = await newRound();
      const tBefore = await usdc.balanceOf(treasury.address);
      await pool.connect(a).stake(r, UP, U(100), 0);
      await pool.connect(b).stake(r, DOWN, U(30), 0);
      await increase(HOUR);
      await pool.connect(settle).finalize(r, FLAT);
      const aBefore = await usdc.balanceOf(a.address);
      await pool.connect(a).redeem(r, UP, U(100));
      await pool.connect(b).redeem(r, DOWN, U(30));
      await pool.connect(treasury).redeem(r, UP, U(50));
      await pool.connect(treasury).redeem(r, DOWN, U(50));
      expect((await usdc.balanceOf(a.address)) - aBefore).to.equal(U(100));
      expect(await usdc.balanceOf(treasury.address)).to.equal(tBefore);
      expect(await usdc.balanceOf(await pool.getAddress())).to.equal(0);
    });

    it("refunds when the winning side has no stake at all", async () => {
      const { pool, usdc, settle, a, newRound } = await setup();
      const r = await newRound();
      await pool.connect(a).stake(r, UP, U(100), 0);
      await increase(HOUR);
      await pool.connect(settle).finalize(r, DOWN);
      expect((await pool.round(r)).state).to.equal(2); // Void
      await pool.connect(a).redeem(r, UP, U(100));
    });
  });

  describe("settlement rules and idempotency", () => {
    it("only the settlement address can finalize, only after lock, only once", async () => {
      const { pool, settle, a, b, newRound } = await setup();
      const r = await newRound();
      await pool.connect(a).stake(r, UP, U(10), 0);
      await pool.connect(b).stake(r, DOWN, U(10), 0);
      await expect(pool.connect(a).finalize(r, UP)).to.be.revertedWithCustomError(pool, "NotAllowed");
      await expect(pool.connect(settle).finalize(r, UP)).to.be.revertedWithCustomError(pool, "TooEarly");
      await increase(HOUR);
      await pool.connect(settle).finalize(r, UP);
      await expect(pool.connect(settle).finalize(r, DOWN)).to.be.revertedWithCustomError(pool, "WrongState");
    });

    it("redeeming twice cannot pay twice", async () => {
      const { pool, settle, a, b, newRound } = await setup();
      const r = await newRound();
      await pool.connect(a).stake(r, UP, U(10), 0);
      await pool.connect(b).stake(r, DOWN, U(10), 0);
      await increase(HOUR);
      await pool.connect(settle).finalize(r, UP);
      await pool.connect(a).redeem(r, UP, U(10));
      await expect(pool.connect(a).redeem(r, UP, U(10))).to.be.reverted;
    });

    it("anyone can refund a round once the 48 hour deadline passes with no result", async () => {
      const { pool, usdc, a, b, newRound } = await setup();
      const r = await newRound();
      await pool.connect(a).stake(r, UP, U(70), 0);
      await pool.connect(b).stake(r, DOWN, U(30), 0);
      await increase(HOUR + 47 * HOUR);
      await expect(pool.connect(b).refundRound(r)).to.be.revertedWithCustomError(pool, "TooEarly");
      await increase(10 * HOUR);
      await pool.connect(b).refundRound(r);
      const before = await usdc.balanceOf(a.address);
      await pool.connect(a).redeem(r, UP, U(70));
      expect((await usdc.balanceOf(a.address)) - before).to.equal(U(70));
    });

    it("a result cannot be finalized after a refund", async () => {
      const { pool, settle, a, newRound } = await setup();
      const r = await newRound();
      await pool.connect(a).stake(r, UP, U(10), 0);
      await increase(60 * HOUR);
      await pool.refundRound(r);
      await expect(pool.connect(settle).finalize(r, UP)).to.be.revertedWithCustomError(pool, "WrongState");
    });
  });

  describe("position transfers", () => {
    async function locked() {
      const s = await setup();
      const r = await s.newRound();
      await s.pool.connect(s.a).stake(r, UP, U(100), 0);
      await s.pool.connect(s.b).stake(r, DOWN, U(100), 0);
      const id = await s.pool.positionId(r, UP);
      await s.pool.connect(s.a).setApprovalForAll(s.board.address, true);
      return { ...s, r, id };
    }

    it("direct wallet-to-wallet transfers are refused", async () => {
      const s = await locked();
      await increase(HOUR);
      await expect(s.pool.connect(s.a).safeTransferFrom(s.a.address, s.c.address, s.id, U(10), "0x"))
        .to.be.revertedWithCustomError(s.pool, "NotAllowed");
    });

    it("the Offer Board can move positions after lock, not before", async () => {
      const s = await locked();
      await expect(s.pool.connect(s.board).safeTransferFrom(s.a.address, s.c.address, s.id, U(10), "0x"))
        .to.be.revertedWithCustomError(s.pool, "NotAllowed");
      await increase(HOUR + 60);
      await s.pool.connect(s.board).safeTransferFrom(s.a.address, s.c.address, s.id, U(10), "0x");
      expect(await s.pool.balanceOf(s.c.address, s.id)).to.equal(U(10));
    });

    it("the Offer Board cannot move positions after trade stop", async () => {
      const s = await locked();
      await increase(HOUR + 6 * HOUR + 60);
      await expect(s.pool.connect(s.board).safeTransferFrom(s.a.address, s.c.address, s.id, U(10), "0x"))
        .to.be.revertedWithCustomError(s.pool, "NotAllowed");
    });

    it("refuses sales to ineligible buyers", async () => {
      const s = await locked();
      await s.list.setBlocked(s.c.address, true);
      await increase(HOUR + 60);
      await expect(s.pool.connect(s.board).safeTransferFrom(s.a.address, s.c.address, s.id, U(10), "0x"))
        .to.be.revertedWithCustomError(s.pool, "NotEligible");
    });

    it("a buyer redeems the winning payout, whatever they paid", async () => {
      const s = await locked();
      await increase(HOUR + 60);
      await s.pool.connect(s.board).safeTransferFrom(s.a.address, s.c.address, s.id, U(100), "0x");
      await s.pool.connect(s.settle).finalize(s.r, UP);
      const before = await s.usdc.balanceOf(s.c.address);
      await s.pool.connect(s.c).redeem(s.r, UP, U(100));
      expect((await s.usdc.balanceOf(s.c.address)) - before).to.equal(U(195)); // 100 + 95
    });

    it("open transfers are a one-way switch that only the owner can use", async () => {
      const s = await locked();
      await expect(s.pool.connect(s.a).enableOpenTransfers()).to.be.reverted;
      await s.pool.enableOpenTransfers();
      await increase(HOUR + 60);
      await s.pool.connect(s.a).safeTransferFrom(s.a.address, s.c.address, s.id, U(10), "0x");
      expect(await s.pool.openTransfers()).to.equal(true);
    });
  });

  describe("memes and creator rewards", () => {
    it("rejects entries through a meme with the wrong side or market, or an unknown or hidden meme", async () => {
      const { pool, a, b, c, newRound } = await setup();
      const r = await newRound();
      await pool.connect(c).registerMeme(MARKET, UP);
      await pool.connect(c).registerMeme(OTHER_MARKET, UP);
      await expect(pool.connect(a).stake(r, DOWN, U(10), 1)).to.be.revertedWithCustomError(pool, "NotAllowed");
      await expect(pool.connect(a).stake(r, UP, U(10), 2)).to.be.revertedWithCustomError(pool, "NotAllowed");
      await expect(pool.connect(a).stake(r, UP, U(10), 99)).to.be.revertedWithCustomError(pool, "UnknownMeme");
      await pool.hideMeme(1, true);
      await expect(pool.connect(a).stake(r, UP, U(10), 1)).to.be.revertedWithCustomError(pool, "NotAllowed");
      await pool.hideMeme(1, false);
      await pool.connect(a).stake(r, UP, U(10), 1);
      await pool.connect(b).stake(r, UP, U(10), 0);
    });

    it("ties a wallet's stake on one side of a round to one meme", async () => {
      const { pool, a, c, newRound } = await setup();
      const r = await newRound();
      await pool.connect(c).registerMeme(MARKET, UP);
      await pool.connect(c).registerMeme(MARKET, UP);
      await pool.connect(a).stake(r, UP, U(10), 1);
      await expect(pool.connect(a).stake(r, UP, U(10), 2)).to.be.revertedWithCustomError(pool, "NotAllowed");
      await expect(pool.connect(a).stake(r, UP, U(10), 0)).to.be.revertedWithCustomError(pool, "NotAllowed");
      await pool.connect(a).stake(r, UP, U(5), 1);
    });

    it("pays a creator 4.80 in the PRD example, and nothing for their own stake or the seed", async () => {
      const { pool, usdc, settle, treasury, a, b, c, d, e, f, g, newRound } = await setup({ seed: 50 });
      const r = await newRound();
      await pool.connect(g).registerMeme(MARKET, UP); // g is the creator, meme 1
      for (const w of [a, b, d]) await pool.connect(w).stake(r, UP, U(150), 1);   // 450 through the meme
      await pool.connect(g).stake(r, UP, U(50), 1);                               // creator's own: earns nothing
      await pool.connect(c).stake(r, UP, U(250), 0);                              // UP player stakes total 750
      await pool.connect(e).stake(r, DOWN, U(750), 0);                            // DOWN player stakes 750
      await increase(HOUR);
      await pool.connect(settle).finalize(r, DOWN);                               // UP pool 800 loses, fee 40
      expect((await pool.round(r)).fee).to.equal(U(40));
      const before = await usdc.balanceOf(g.address);
      await pool.connect(g).claimCreator(r, 1);
      // creator pool 16, meme stake 450 of 1,500 player stakes -> 4.80
      expect((await usdc.balanceOf(g.address)) - before).to.equal((U(16) * U(450)) / U(1500));
      await expect(pool.connect(g).claimCreator(r, 1)).to.be.revertedWithCustomError(pool, "WrongState");
      expect(await pool.memeBackers(r, 1)).to.equal(3);
      expect(await pool.memeStake(r, 1)).to.equal(U(450));
    });

    it("pays nothing to a meme with fewer than three other backers", async () => {
      const { pool, settle, a, b, e, g, newRound } = await setup();
      const r = await newRound();
      await pool.connect(g).registerMeme(MARKET, UP);
      await pool.connect(a).stake(r, UP, U(100), 1);
      await pool.connect(b).stake(r, UP, U(100), 1);
      await pool.connect(e).stake(r, DOWN, U(200), 0);
      await increase(HOUR);
      await pool.connect(settle).finalize(r, DOWN);
      await expect(pool.connect(g).claimCreator(r, 1)).to.be.revertedWithCustomError(pool, "NotAllowed");
    });

    it("only the creator can claim, and flat or void rounds pay creators nothing", async () => {
      const { pool, settle, a, b, d, e, g, newRound } = await setup();
      const r = await newRound();
      await pool.connect(g).registerMeme(MARKET, UP);
      for (const w of [a, b, d]) await pool.connect(w).stake(r, UP, U(100), 1);
      await pool.connect(e).stake(r, DOWN, U(300), 0);
      await increase(HOUR);
      await pool.connect(settle).finalize(r, FLAT);
      await expect(pool.connect(g).claimCreator(r, 1)).to.be.revertedWithCustomError(pool, "WrongState");
    });

    it("a withdrawal removes the backer and the stake from the meme's count", async () => {
      const { pool, a, b, g, newRound } = await setup();
      const r = await newRound();
      await pool.connect(g).registerMeme(MARKET, UP);
      await pool.connect(a).stake(r, UP, U(100), 1);
      await pool.connect(b).stake(r, UP, U(100), 1);
      await pool.connect(a).withdraw(r, UP, U(100));
      expect(await pool.memeBackers(r, 1)).to.equal(1);
      expect(await pool.memeStake(r, 1)).to.equal(U(100));
    });
  });

  describe("reconciliation", () => {
    it("every round pays out exactly what came in: stakes = payouts + fee + remainder", async () => {
      // Deterministic pseudo-random rounds; every holder redeems and every claim is made.
      let seedNum = 12345;
      const rand = () => (seedNum = (seedNum * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      for (let round = 0; round < 6; round++) {
        const s = await setup({ seed: 50 });
        const r = await s.newRound();
        await s.pool.connect(s.g).registerMeme(MARKET, round % 2);
        const players = [s.a, s.b, s.c, s.d, s.e, s.f];
        const staked = [];
        for (const p of players) {
          const side = rand() < 0.5 ? UP : DOWN;
          const amount = U(1 + Math.floor(rand() * 500) + rand());
          const meme = side === (round % 2) && rand() < 0.7 ? 1 : 0;
          await s.pool.connect(p).stake(r, side, amount, meme);
          staked.push({ p, side, amount });
        }
        await increase(HOUR);
        const outcome = [UP, DOWN, FLAT][round % 3];
        await s.pool.connect(s.settle).finalize(r, outcome);
        const state = (await s.pool.round(r)).state;
        for (const { p, side, amount } of staked) {
          if (state === 2n || BigInt(side) === (await s.pool.round(r)).outcome) await s.pool.connect(p).redeem(r, side, amount);
        }
        for (const side of [UP, DOWN]) {
          if (state === 2n || BigInt(side) === (await s.pool.round(r)).outcome) await s.pool.connect(s.treasury).redeem(r, side, U(50));
        }
        if (state === 1n) {
          if ((await s.pool.memeBackers(r, 1)) >= 3n) await s.pool.connect(s.g).claimCreator(r, 1);
          await s.pool.claimPlatform(r);
          await increase(31 * 24 * HOUR);
          await s.pool.sweepCreatorRemainder(r);
          await s.pool.sweepDust(r);
        }
        expect(await s.usdc.balanceOf(s.poolAddr)).to.equal(0);
      }
    });
  });

  describe("protections", () => {
    it("fixes the refund deadline at close + 48 hours and rejects a close before trade stop", async () => {
      const { pool, newRound, owner } = await setup();
      const r = await newRound();
      const info = await pool.roundInfo(r);
      expect(info.resultDeadline - info.closeTime).to.equal(48n * 3600n);
      const t = await now();
      await expect(pool.createRound(MARKET, t + HOUR, t + 2 * HOUR, t + 2 * HOUR)).to.be.revertedWith("bad times");
    });

    it("an empty or underfunded treasury never blocks a player: the round runs unseeded and still refunds", async () => {
      const { pool, usdc, settle, treasury, a, b, newRound } = await setup({ seed: 50 });
      await usdc.connect(treasury).approve(await pool.getAddress(), 0);
      expect(await pool.treasuryCanSeed()).to.equal(false);
      const r = await newRound();
      await expect(pool.connect(a).stake(r, UP, U(100), 0)).to.emit(pool, "SeedSkipped").withArgs(r);
      await pool.connect(b).stake(r, DOWN, U(100), 0);
      expect((await pool.pools(r)).up).to.equal(U(100));
      await increase(HOUR);
      await pool.connect(settle).finalize(r, UP);
      const before = await usdc.balanceOf(a.address);
      await pool.connect(a).redeem(r, UP, U(100));
      expect((await usdc.balanceOf(a.address)) - before).to.equal(U(195));
    });

    it("winners are never swept: dust waits until every winning token is redeemed", async () => {
      const { pool, usdc, settle, treasury, a, b, c, newRound } = await setup();
      const r = await newRound();
      await pool.connect(a).stake(r, UP, U(1), 0);
      await pool.connect(c).stake(r, UP, U(2), 0);
      await pool.connect(b).stake(r, DOWN, U(1.000001), 0);
      await increase(HOUR);
      await pool.connect(settle).finalize(r, UP);
      await pool.claimPlatform(r);
      await increase(31 * 24 * HOUR);
      await pool.sweepCreatorRemainder(r);
      await expect(pool.sweepDust(r)).to.be.revertedWithCustomError(pool, "TooEarly");
      await pool.connect(a).redeem(r, UP, U(1));
      await expect(pool.sweepDust(r)).to.be.revertedWithCustomError(pool, "TooEarly");
      await pool.connect(c).redeem(r, UP, U(2)); // a very late winner still gets paid in full
      await pool.sweepDust(r);
      expect(await usdc.balanceOf(await pool.getAddress())).to.equal(0);
      await expect(pool.connect(c).sweepDust(r)).not.to.be.reverted; // second call pays 0
    });

    it("the creator remainder cannot be swept early and closes later claims", async () => {
      const { pool, settle, a, b, d, e, g, newRound } = await setup();
      const r = await newRound();
      await pool.connect(g).registerMeme(MARKET, UP);
      for (const w of [a, b, d]) await pool.connect(w).stake(r, UP, U(100), 1);
      await pool.connect(e).stake(r, DOWN, U(300), 0);
      await increase(HOUR);
      await pool.connect(settle).finalize(r, DOWN);
      await expect(pool.sweepCreatorRemainder(r)).to.be.revertedWithCustomError(pool, "TooEarly");
      await increase(31 * 24 * HOUR);
      await pool.sweepCreatorRemainder(r);
      await expect(pool.connect(g).claimCreator(r, 1)).to.be.revertedWithCustomError(pool, "TooLate");
    });
  });
});
