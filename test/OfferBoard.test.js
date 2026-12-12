const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1e6));
const UP = 0, DOWN = 1;
const MARKET = ethers.id("nikkei-225");
const HOUR = 3600;

async function now() { return (await ethers.provider.getBlock("latest")).timestamp; }
async function increase(s) { await network.provider.send("evm_increaseTime", [s]); await network.provider.send("evm_mine"); }

async function setup() {
  const [owner, settle, treasury, feeTo, seller, buyer, other, loser] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const list = await (await ethers.getContractFactory("Blocklist")).deploy(owner.address);
  const pool = await (await ethers.getContractFactory("GridPool")).deploy(
    owner.address, await usdc.getAddress(), await list.getAddress(), settle.address, treasury.address, 0);
  const board = await (await ethers.getContractFactory("OfferBoard")).deploy(
    owner.address, await pool.getAddress(), await usdc.getAddress(), feeTo.address);
  await pool.setBoard(await board.getAddress());
  const poolAddr = await pool.getAddress(), boardAddr = await board.getAddress();
  for (const s of [seller, buyer, other, loser]) {
    await usdc.mint(s.address, U(100_000));
    await usdc.connect(s).approve(poolAddr, ethers.MaxUint256);
    await usdc.connect(s).approve(boardAddr, ethers.MaxUint256);
  }
  const t = await now();
  // locks in 1h, trade stop at +7h, close at +8h
  await pool.createRound(MARKET, t + HOUR, t + 7 * HOUR, t + 8 * HOUR);
  const r = 1;
  await pool.connect(seller).stake(r, UP, U(100), 0);
  await pool.connect(loser).stake(r, DOWN, U(100), 0);
  await pool.connect(seller).setApprovalForAll(boardAddr, true);
  const id = await pool.positionId(r, UP);
  return { owner, settle, treasury, feeTo, seller, buyer, other, loser, usdc, list, pool, board, r, id, boardAddr };
}
const expiry = async (h = 5) => (await now()) + h * HOUR;

describe("OfferBoard", () => {
  describe("listing", () => {
    it("lists after lock with approval and balance, and caps expiry at trade stop", async () => {
      const s = await setup();
      await expect(s.board.connect(s.seller).list(s.r, UP, U(50), U(1.1), await expiry())).to.be.revertedWithCustomError(s.board, "OutsideWindow");
      await increase(HOUR + 60);
      await s.board.connect(s.seller).list(s.r, UP, U(50), U(1.1), (await now()) + 100 * HOUR);
      const o = await s.board.offers(1);
      expect(o.units).to.equal(U(50));
      expect(o.price).to.equal(U(1.1));
      const info = await s.pool.roundInfo(s.r);
      expect(o.expiry).to.equal(info.tradeStop);
    });

    it("rejects zero units or price, a bad side, no approval, too few tokens, and ineligible sellers", async () => {
      const s = await setup();
      await increase(HOUR + 60);
      const e = await expiry();
      await expect(s.board.connect(s.seller).list(s.r, UP, 0, U(1), e)).to.be.revertedWithCustomError(s.board, "BadOffer");
      await expect(s.board.connect(s.seller).list(s.r, UP, U(1), 0, e)).to.be.revertedWithCustomError(s.board, "BadOffer");
      await expect(s.board.connect(s.seller).list(s.r, 2, U(1), U(1), e)).to.be.revertedWithCustomError(s.board, "BadOffer");
      await expect(s.board.connect(s.seller).list(s.r, UP, U(101), U(1), e)).to.be.revertedWithCustomError(s.board, "BadOffer");
      await expect(s.board.connect(s.seller).list(s.r, UP, U(1), U(1), (await now()) - 1)).to.be.revertedWithCustomError(s.board, "BadOffer");
      await s.pool.connect(s.buyer).setApprovalForAll(s.boardAddr, true);
      await expect(s.board.connect(s.buyer).list(s.r, UP, U(1), U(1), e)).to.be.revertedWithCustomError(s.board, "BadOffer"); // approved, but holds no tokens
      await s.pool.connect(s.seller).setApprovalForAll(s.boardAddr, false);
      await expect(s.board.connect(s.seller).list(s.r, UP, U(1), U(1), e)).to.be.revertedWithCustomError(s.board, "NotAllowed");
      await s.pool.connect(s.seller).setApprovalForAll(s.boardAddr, true);
      await s.list.setBlocked(s.seller.address, true);
      await expect(s.board.connect(s.seller).list(s.r, UP, U(1), U(1), e)).to.be.revertedWithCustomError(s.board, "NotEligible");
    });

    it("cannot list after trade stop", async () => {
      const s = await setup();
      await increase(HOUR + 6 * HOUR + 60);
      await expect(s.board.connect(s.seller).list(s.r, UP, U(1), U(1), (await now()) + HOUR)).to.be.revertedWithCustomError(s.board, "OutsideWindow");
    });
  });

  describe("buying", () => {
    async function listed(price = 1.1, units = 100) {
      const s = await setup();
      await increase(HOUR + 60);
      await s.board.connect(s.seller).list(s.r, UP, U(units), U(price), await expiry());
      return s;
    }

    it("moves tokens and money: buyer pays 110, the board takes 1%, the seller keeps 108.90", async () => {
      const s = await listed();
      const [sellerBefore, buyerBefore, feeBefore] = await Promise.all([s.seller.address, s.buyer.address, s.feeTo.address].map((a) => s.usdc.balanceOf(a)));
      await s.board.connect(s.buyer).buy(1, U(100), U(110));
      expect(buyerBefore - (await s.usdc.balanceOf(s.buyer.address))).to.equal(U(110));
      expect((await s.usdc.balanceOf(s.seller.address)) - sellerBefore).to.equal(U(108.9));
      expect((await s.usdc.balanceOf(s.feeTo.address)) - feeBefore).to.equal(U(1.1));
      expect(await s.pool.balanceOf(s.buyer.address, s.id)).to.equal(U(100));
      expect(await s.pool.balanceOf(s.seller.address, s.id)).to.equal(0);
      expect(await s.usdc.balanceOf(s.boardAddr)).to.equal(0); // the board never holds funds
      expect((await s.board.offers(1)).active).to.equal(false);
    });

    it("supports partial fills, and rounds the cost up in the seller's favour", async () => {
      const s = await listed(1.1);
      await s.board.connect(s.buyer).buy(1, U(30), U(33));
      expect((await s.board.offers(1)).units).to.equal(U(70));
      expect((await s.board.offers(1)).active).to.equal(true);
      const [cost] = await s.board.quote(1, 1n); // 1 micro-unit at 1.1 USDC: 1.1 rounds up to 2
      expect(cost).to.equal(2n);
      await s.board.connect(s.other).buy(1, U(70), U(77));
      expect(await s.pool.balanceOf(s.other.address, s.id)).to.equal(U(70));
      await expect(s.board.connect(s.other).buy(1, 1, U(1))).to.be.revertedWithCustomError(s.board, "BadOffer");
    });

    it("refuses a buy above the buyer's maximum cost", async () => {
      const s = await listed();
      await expect(s.board.connect(s.buyer).buy(1, U(100), U(109))).to.be.revertedWithCustomError(s.board, "TooExpensive");
    });

    it("refuses expired, cancelled, over-sized and self-bought offers", async () => {
      const s = await listed();
      await expect(s.board.connect(s.seller).buy(1, U(10), U(20))).to.be.revertedWithCustomError(s.board, "NotAllowed");
      await expect(s.board.connect(s.buyer).buy(1, U(101), U(200))).to.be.revertedWithCustomError(s.board, "BadOffer");
      await expect(s.board.connect(s.buyer).buy(1, 0, U(200))).to.be.revertedWithCustomError(s.board, "BadOffer");
      await expect(s.board.connect(s.buyer).cancel(1)).to.be.revertedWithCustomError(s.board, "NotAllowed");
      await s.board.connect(s.seller).cancel(1);
      await expect(s.board.connect(s.buyer).buy(1, U(10), U(20))).to.be.revertedWithCustomError(s.board, "BadOffer");
      await expect(s.board.connect(s.seller).cancel(1)).to.be.revertedWithCustomError(s.board, "NotAllowed");
      await s.board.connect(s.seller).list(s.r, UP, U(10), U(1), (await now()) + HOUR);
      await increase(HOUR + 1);
      await expect(s.board.connect(s.buyer).buy(2, U(10), U(20))).to.be.revertedWithCustomError(s.board, "OutsideWindow");
    });

    it("refuses buys after trade stop even if the offer has not expired", async () => {
      const s = await listed();
      await increase(7 * HOUR);
      await expect(s.board.connect(s.buyer).buy(1, U(10), U(20))).to.be.revertedWithCustomError(s.board, "OutsideWindow");
    });

    it("refuses ineligible buyers and sellers", async () => {
      const s = await listed();
      await s.list.setBlocked(s.buyer.address, true);
      await expect(s.board.connect(s.buyer).buy(1, U(10), U(20))).to.be.revertedWithCustomError(s.board, "NotEligible");
      await s.list.setBlocked(s.buyer.address, false);
      await s.list.setBlocked(s.seller.address, true);
      await expect(s.board.connect(s.buyer).buy(1, U(10), U(20))).to.be.revertedWithCustomError(s.board, "NotEligible");
    });

    it("two offers over the same tokens cannot both fill: the second reverts safely and charges nothing", async () => {
      const s = await listed(1.0, 100);
      await s.board.connect(s.seller).list(s.r, UP, U(100), U(1.5), await expiry());
      await s.board.connect(s.buyer).buy(1, U(100), U(100));
      const before = await s.usdc.balanceOf(s.other.address);
      await expect(s.board.connect(s.other).buy(2, U(100), U(150))).to.be.reverted;
      expect(await s.usdc.balanceOf(s.other.address)).to.equal(before);
    });

    it("pause stops listing and buying, but sellers can still cancel", async () => {
      const s = await listed();
      await s.board.pause();
      await expect(s.board.connect(s.buyer).buy(1, U(10), U(20))).to.be.revertedWithCustomError(s.board, "EnforcedPause");
      await expect(s.board.connect(s.seller).list(s.r, UP, U(1), U(1), await expiry())).to.be.revertedWithCustomError(s.board, "EnforcedPause");
      await s.board.connect(s.seller).cancel(1);
      await s.board.unpause();
    });

    it("the board has no way around the pool's rules: nobody else can move positions directly", async () => {
      const s = await listed();
      await expect(s.pool.connect(s.buyer).safeTransferFrom(s.seller.address, s.buyer.address, s.id, U(10), "0x")).to.be.reverted;
      await expect(s.pool.connect(s.seller).safeTransferFrom(s.seller.address, s.buyer.address, s.id, U(10), "0x"))
        .to.be.revertedWithCustomError(s.pool, "NotAllowed");
    });
  });

  describe("fees and the whole flow", () => {
    it("the fee is capped at 5% and only the owner sets it", async () => {
      const s = await setup();
      await expect(s.board.setFee(501, s.feeTo.address)).to.be.revertedWith("bad fee");
      await expect(s.board.setFee(100, ethers.ZeroAddress)).to.be.revertedWith("bad fee");
      await expect(s.board.connect(s.buyer).setFee(100, s.feeTo.address)).to.be.reverted;
      await s.board.setFee(0, s.feeTo.address);
      await increase(HOUR + 60);
      await s.board.connect(s.seller).list(s.r, UP, U(10), U(2), await expiry());
      const feeBefore = await s.usdc.balanceOf(s.feeTo.address);
      await s.board.connect(s.buyer).buy(1, U(10), U(20));
      expect(await s.usdc.balanceOf(s.feeTo.address)).to.equal(feeBefore);
    });

    it("a buyer who wins redeems the full payout; a buyer of the losing side gets nothing", async () => {
      for (const winner of [UP, DOWN]) {
        const s = await setup();
        await increase(HOUR + 60);
        await s.board.connect(s.seller).list(s.r, UP, U(100), U(1.2), await expiry());
        await s.board.connect(s.buyer).buy(1, U(100), U(120));
        await s.pool.connect(s.settle).finalize(s.r, winner);
        if (winner === UP) {
          const before = await s.usdc.balanceOf(s.buyer.address);
          await s.pool.connect(s.buyer).redeem(s.r, UP, U(100));
          expect((await s.usdc.balanceOf(s.buyer.address)) - before).to.equal(U(195));
        } else {
          await expect(s.pool.connect(s.buyer).redeem(s.r, UP, U(100))).to.be.revertedWithCustomError(s.pool, "WrongState");
        }
      }
    });

    it("a refunded round pays the buyer 1:1 whatever they paid", async () => {
      const s = await setup();
      await increase(HOUR + 60);
      await s.board.connect(s.seller).list(s.r, UP, U(100), U(0.4), await expiry());
      await s.board.connect(s.buyer).buy(1, U(100), U(40));
      await increase(60 * HOUR);
      await s.pool.refundRound(s.r);
      const before = await s.usdc.balanceOf(s.buyer.address);
      await s.pool.connect(s.buyer).redeem(s.r, UP, U(100));
      expect((await s.usdc.balanceOf(s.buyer.address)) - before).to.equal(U(100));
    });
  });
});
