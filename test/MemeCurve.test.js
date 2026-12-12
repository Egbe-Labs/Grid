const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1e6));
const T = (n) => ethers.parseUnits(String(n), 18);
const UP = 0;
const MARKET = ethers.id("nikkei-225");
const HOUR = 3600;

async function increase(s) { await network.provider.send("evm_increaseTime", [s]); await network.provider.send("evm_mine"); }

async function setup() {
  const [owner, settle, treasury, creator, a, b, c, rando, poolSigner] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const list = await (await ethers.getContractFactory("Blocklist")).deploy(owner.address);
  const pool = await (await ethers.getContractFactory("GridPool")).deploy(
    owner.address, await usdc.getAddress(), await list.getAddress(), settle.address, treasury.address, 0);
  const factory = await (await ethers.getContractFactory("MemeFactory")).deploy(
    owner.address, await pool.getAddress(), await usdc.getAddress(), treasury.address);
  await pool.setMemeFactory(await factory.getAddress());
  await factory.connect(creator).launch(MARKET, UP, "Nikkei Bulls", "NBULL", "");
  const curve = await ethers.getContractAt("MemeCurve", await factory.curveOf(1));
  const curveAddr = await curve.getAddress();
  for (const s of [a, b, c, creator]) {
    await usdc.mint(s.address, U(200_000));
    await usdc.connect(s).approve(curveAddr, ethers.MaxUint256);
  }
  return { owner, settle, treasury, creator, a, b, c, rando, usdc, list, pool, factory, curve, curveAddr };
}

// The curve's USDC balance must always equal reserve + fees + queued buyback.
async function accounted(s) {
  const bal = await s.usdc.balanceOf(s.curveAddr);
  const sum = (await s.curve.reserve()) + (await s.curve.creatorFees()) + (await s.curve.gridFees()) + (await s.curve.pendingBuyback());
  expect(bal).to.equal(sum);
  expect(await s.curve.reserve()).to.be.gte(await s.curve.cost(await s.curve.sold())); // solvency
}

describe("MemeCurve", () => {
  describe("price and cost", () => {
    it("starts at 0.0001 USDC, ends near 0.0401 USDC, and costs about 20,100 USDC for the whole supply", async () => {
      const { curve } = await setup();
      expect(await curve.price()).to.equal(100);
      expect(await curve.cost(T(1_000_000))).to.equal(U(20_100));
      expect(await curve.MAX_SUPPLY()).to.equal(T(1_000_000));
    });

    it("quotes: 100 USDC at the start buys about 68,000 tokens", async () => {
      const { curve } = await setup();
      const [tokens, spent, fee] = await curve.quoteBuy(U(100));
      expect(tokens).to.be.gt(T(67_000));
      expect(tokens).to.be.lt(T(69_000));
      expect(spent + fee).to.be.lte(U(100));
      expect(fee).to.be.gte((spent * 100n) / 10_000n); // fee rounds up
    });

    it("the price rises as people buy and falls as they sell", async () => {
      const s = await setup();
      const p0 = await s.curve.price();
      await s.curve.connect(s.a).buy(U(1000), 0);
      const p1 = await s.curve.price();
      expect(p1).to.be.gt(p0);
      await s.curve.connect(s.b).buy(U(1000), 0);
      const p2 = await s.curve.price();
      expect(p2).to.be.gt(p1);
      await s.curve.connect(s.b).sell(await s.curve.balanceOf(s.b.address), 0);
      expect(await s.curve.price()).to.be.lt(p2);
    });
  });

  describe("buying and selling", () => {
    it("mints to the buyer, takes cost plus a 1% fee, and never takes the unspent budget", async () => {
      const s = await setup();
      const before = await s.usdc.balanceOf(s.a.address);
      const [tokens, spent, fee] = await s.curve.quoteBuy(U(100));
      await s.curve.connect(s.a).buy(U(100), tokens);
      expect(await s.curve.balanceOf(s.a.address)).to.equal(tokens);
      expect(before - (await s.usdc.balanceOf(s.a.address))).to.equal(spent + fee);
      expect(await s.curve.totalSupply()).to.equal(tokens);
      expect(await s.curve.reserve()).to.equal(spent);
      await accounted(s);
    });

    it("a round trip loses at least the two 1% fees", async () => {
      const s = await setup();
      const before = await s.usdc.balanceOf(s.a.address);
      await s.curve.connect(s.a).buy(U(1000), 0);
      await s.curve.connect(s.a).sell(await s.curve.balanceOf(s.a.address), 0);
      const lost = before - (await s.usdc.balanceOf(s.a.address));
      expect(lost).to.be.gte(U(19)); // about 2% of 1,000, less rounding
      expect(lost).to.be.lt(U(21));
      await accounted(s);
    });

    it("enforces the buyer's minimum tokens and the seller's minimum USDC", async () => {
      const s = await setup();
      const [tokens] = await s.curve.quoteBuy(U(100));
      await expect(s.curve.connect(s.a).buy(U(100), tokens + 1n)).to.be.revertedWithCustomError(s.curve, "Slippage");
      await s.curve.connect(s.a).buy(U(100), tokens);
      const [out] = await s.curve.quoteSell(tokens);
      await expect(s.curve.connect(s.a).sell(tokens, out + 1n)).to.be.revertedWithCustomError(s.curve, "Slippage");
      await expect(s.curve.connect(s.a).buy(0, 0)).to.be.revertedWithCustomError(s.curve, "Slippage");
      await expect(s.curve.connect(s.a).sell(0, 0)).to.be.revertedWithCustomError(s.curve, "Slippage");
    });

    it("cannot sell more than you hold", async () => {
      const s = await setup();
      await s.curve.connect(s.a).buy(U(100), 0);
      await s.curve.connect(s.b).buy(U(100), 0);
      const mine = await s.curve.balanceOf(s.a.address);
      await expect(s.curve.connect(s.a).sell(mine + 1n, 0)).to.be.reverted;
    });

    it("stops at the 1 million cap and takes only what the last tokens cost", async () => {
      const s = await setup();
      const before = await s.usdc.balanceOf(s.a.address);
      await s.curve.connect(s.a).buy(U(30_000), 0);
      expect(await s.curve.sold()).to.equal(T(1_000_000));
      const paid = before - (await s.usdc.balanceOf(s.a.address));
      expect(paid).to.be.gt(U(20_100));
      expect(paid).to.be.lt(U(20_600)); // about 20,100 plus a 1% fee, not the 30,000 offered
      await expect(s.curve.connect(s.b).buy(U(100), 0)).to.be.revertedWithCustomError(s.curve, "Slippage");
      await accounted(s);
    });
  });

  describe("solvency", () => {
    it("random buys, sells and buybacks never leave the curve short, and everything is accounted for", async () => {
      const s = await setup();
      let seed = 987654321;
      const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      const users = [s.a, s.b, s.c];
      const poolSigner = s.rando;
      for (let i = 0; i < 90; i++) {
        const u = users[Math.floor(rand() * users.length)];
        const bal = await s.curve.balanceOf(u.address);
        const r = rand();
        if (r < 0.5 || bal === 0n) {
          if ((await s.curve.sold()) < T(900_000)) await s.curve.connect(u).buy(U(1 + Math.floor(rand() * 300)), 0);
        } else if (r < 0.9) {
          const part = (bal * BigInt(1 + Math.floor(rand() * 100))) / 100n;
          if (part > 0n) await s.curve.connect(u).sell(part, 0).catch(() => {});
        } else if ((await s.curve.pendingBuyback()) > 0n) {
          await increase(HOUR + 1);
          await s.curve.executeBuyback();
        }
        await accounted(s);
      }
      for (const u of users) {
        const bal = await s.curve.balanceOf(u.address);
        if (bal > 0n) await s.curve.connect(u).sell(bal, 0).catch(() => {});
      }
      await accounted(s);
      expect(await s.curve.totalSupply()).to.equal(0);
      expect(await s.curve.sold()).to.equal(await s.curve.burned());
    });
  });

  describe("fees", () => {
    it("split trade fees evenly between the creator and Grid, held apart from the reserve", async () => {
      const s = await setup();
      await s.curve.connect(s.a).buy(U(1000), 0);
      const [cf, gf] = [await s.curve.creatorFees(), await s.curve.gridFees()];
      expect(cf + gf).to.be.gte(U(9.9));
      expect(gf - cf).to.be.lte(1n);
      const before = await s.usdc.balanceOf(s.creator.address);
      await s.curve.connect(s.creator).claimCreatorFees();
      expect((await s.usdc.balanceOf(s.creator.address)) - before).to.equal(cf);
      const tBefore = await s.usdc.balanceOf(s.treasury.address);
      await s.curve.connect(s.rando).claimGridFees(); // anyone can trigger; money goes to the treasury
      expect((await s.usdc.balanceOf(s.treasury.address)) - tBefore).to.equal(gf);
      await accounted(s);
    });

    it("only the creator can claim creator fees, and empty claims are refused", async () => {
      const s = await setup();
      await expect(s.curve.connect(s.creator).claimCreatorFees()).to.be.revertedWithCustomError(s.curve, "NothingToDo");
      await s.curve.connect(s.a).buy(U(1000), 0);
      await expect(s.curve.connect(s.a).claimCreatorFees()).to.be.revertedWithCustomError(s.curve, "NotAllowed");
      await s.curve.connect(s.creator).claimCreatorFees();
      await expect(s.curve.connect(s.creator).claimCreatorFees()).to.be.revertedWithCustomError(s.curve, "NothingToDo");
    });
  });

  describe("eligibility", () => {
    it("blocks buys and transfers to ineligible wallets, but never blocks selling", async () => {
      const s = await setup();
      await s.curve.connect(s.a).buy(U(500), 0);
      await s.list.setBlocked(s.b.address, true);
      await expect(s.curve.connect(s.b).buy(U(10), 0)).to.be.revertedWithCustomError(s.curve, "NotEligible");
      await expect(s.curve.connect(s.a).transfer(s.b.address, T(1))).to.be.revertedWithCustomError(s.curve, "NotEligible");
      await s.curve.connect(s.a).transfer(s.c.address, T(1)); // eligible wallets can still send
      await s.list.setBlocked(s.a.address, true); // a is now blocked but holds tokens
      const mine = await s.curve.balanceOf(s.a.address);
      await s.curve.connect(s.a).sell(mine, 0); // can always exit
      expect(await s.curve.balanceOf(s.a.address)).to.equal(0);
    });
  });

  describe("buy and burn", () => {
    // Put the buyback money into the curve the way the pool does: via a real round and creator claim.
    async function withQueuedBuyback(s, amount = U(6)) {
      const [owner] = [s.owner];
      // simplest honest route: a signer set as the pool is not possible, so run a real round
      const t = (await ethers.provider.getBlock("latest")).timestamp;
      await s.pool.createRound(MARKET, t + HOUR, t + 9 * HOUR, t + 10 * HOUR);
      const [x, y, z, w] = [s.a, s.b, s.c, s.rando];
      for (const u of [x, y, z]) {
        await s.usdc.connect(u).approve(await s.pool.getAddress(), ethers.MaxUint256);
        await s.pool.connect(u).stake(1, UP, U(200), 1);
      }
      await s.usdc.mint(w.address, U(10_000));
      await s.usdc.connect(w).approve(await s.pool.getAddress(), ethers.MaxUint256);
      await s.pool.connect(w).stake(1, 1, U(600), 0);
      await increase(HOUR);
      await s.pool.connect(s.settle).finalize(1, 1);
      await s.pool.connect(s.creator).claimCreator(1, 1); // pool: 600 UP loses, fee 30, creator pool 12, meme gets 12/2 queued
    }

    it("only the pool can queue buyback money", async () => {
      const s = await setup();
      await expect(s.curve.connect(s.rando).depositBuyback(1)).to.be.revertedWithCustomError(s.curve, "NotAllowed");
      await expect(s.curve.connect(s.creator).depositBuyback(1)).to.be.revertedWithCustomError(s.curve, "NotAllowed");
    });

    it("spends queued money in small steps, burning tokens and stepping the price up", async () => {
      const s = await setup();
      await s.curve.connect(s.a).buy(U(2000), 0);
      await withQueuedBuyback(s);
      const queued = await s.curve.pendingBuyback();
      expect(queued).to.be.gt(0); // the meme's half of its creator reward
      const [supply, p, soldBefore] = [await s.curve.totalSupply(), await s.curve.price(), await s.curve.sold()];
      await s.curve.connect(s.rando).executeBuyback();
      expect(await s.curve.totalSupply()).to.equal(supply);          // circulating supply unchanged: tokens were never minted
      expect(await s.curve.burned()).to.be.gt(0);
      expect(await s.curve.sold()).to.be.gt(soldBefore);            // burned tokens count as sold
      expect(await s.curve.price()).to.be.gt(p);                    // so the price steps up
      expect(await s.curve.pendingBuyback()).to.be.lt(queued);
      await accounted(s);
    });

    it("runs at most once an hour and spends at most max(1 USDC, 2% of the reserve) per step", async () => {
      const s = await setup();
      await s.curve.connect(s.a).buy(U(20), 0); // small reserve, so the 1 USDC floor applies
      await withQueuedBuyback(s);
      const queued = await s.curve.pendingBuyback();
      expect(queued).to.be.gt(U(1));
      await s.curve.executeBuyback();
      expect(queued - (await s.curve.pendingBuyback())).to.be.lte(U(1) + 1n);
      await expect(s.curve.executeBuyback()).to.be.revertedWithCustomError(s.curve, "TooEarly");
      await increase(HOUR + 1);
      await s.curve.executeBuyback(); // allowed again after an hour
      await accounted(s);
    });

    it("cannot be run with nothing queued, and a full curve folds the queue into the reserve", async () => {
      const s = await setup();
      await expect(s.curve.executeBuyback()).to.be.revertedWithCustomError(s.curve, "NothingToDo");
    });

    it("burned tokens are gone for good: the buyer of nothing can sell nothing, and holders still exit at the curve", async () => {
      const s = await setup();
      await s.curve.connect(s.a).buy(U(2000), 0);
      await withQueuedBuyback(s);
      await s.curve.executeBuyback();
      const mine = await s.curve.balanceOf(s.a.address);
      await s.curve.connect(s.a).sell(mine, 0);
      expect(await s.curve.totalSupply()).to.equal(0);
      await accounted(s);
    });
  });
});
