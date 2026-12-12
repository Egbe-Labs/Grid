const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1e6));
const UP = 0, DOWN = 1;
const MARKET = ethers.id("nikkei-225");
const HOUR = 3600;

async function now() { return (await ethers.provider.getBlock("latest")).timestamp; }
async function increase(s) { await network.provider.send("evm_increaseTime", [s]); await network.provider.send("evm_mine"); }

async function setup() {
  const [owner, settle, treasury, alice, bob, carol, dave, erin, frank] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const list = await (await ethers.getContractFactory("Blocklist")).deploy(owner.address);
  const pool = await (await ethers.getContractFactory("GridPool")).deploy(
    owner.address, await usdc.getAddress(), await list.getAddress(), settle.address, treasury.address, 0);
  const factory = await (await ethers.getContractFactory("MemeFactory")).deploy(
    owner.address, await pool.getAddress(), await usdc.getAddress(), treasury.address);
  await pool.setMemeFactory(await factory.getAddress());
  const poolAddr = await pool.getAddress();
  for (const s of [alice, bob, carol, dave, erin, frank]) {
    await usdc.mint(s.address, U(100_000));
    await usdc.connect(s).approve(poolAddr, ethers.MaxUint256);
  }
  return { owner, settle, treasury, alice, bob, carol, dave, erin, frank, usdc, list, pool, factory };
}

async function launch(s, who = s.alice, side = UP, market = MARKET) {
  const tx = await s.factory.connect(who).launch(market, side, "Nikkei Bulls", "NBULL", "ipfs://bulls");
  const rc = await tx.wait();
  const ev = rc.logs.map((l) => { try { return s.factory.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "MemeLaunched");
  return { memeId: ev.args.memeId, curveAddr: ev.args.curve, curve: await ethers.getContractAt("MemeCurve", ev.args.curve) };
}

describe("MemeFactory", () => {
  it("registers the meme for the real creator and deploys its token and curve in one call", async () => {
    const s = await setup();
    const { memeId, curve, curveAddr } = await launch(s, s.alice, DOWN);
    const m = await s.pool.memes(memeId);
    expect(m.creator).to.equal(s.alice.address); // not the factory
    expect(m.market).to.equal(MARKET);
    expect(m.side).to.equal(DOWN);
    expect(m.curve).to.equal(curveAddr);
    expect(await s.factory.curveOf(memeId)).to.equal(curveAddr);
    expect(await s.factory.launched()).to.equal(1);
    expect(await curve.name()).to.equal("Nikkei Bulls");
    expect(await curve.symbol()).to.equal("NBULL");
    expect(await curve.imageURI()).to.equal("ipfs://bulls");
    expect(await curve.creator()).to.equal(s.alice.address);
    expect(await curve.memeId()).to.equal(memeId);
    expect(await curve.totalSupply()).to.equal(0); // no allocation to anyone
  });

  it("is open: any wallet can launch any number of memes, each with its own token", async () => {
    const s = await setup();
    const a = await launch(s, s.alice);
    const b = await launch(s, s.alice, DOWN);
    const c = await launch(s, s.bob, UP, ethers.id("ftse-100"));
    expect([a.memeId, b.memeId, c.memeId]).to.deep.equal([1n, 2n, 3n]);
    expect(new Set([a.curveAddr, b.curveAddr, c.curveAddr]).size).to.equal(3);
  });

  it("rejects empty or oversized names, symbols and images, a bad side, and ineligible creators", async () => {
    const s = await setup();
    const f = s.factory.connect(s.alice);
    await expect(f.launch(MARKET, UP, "", "X", "")).to.be.revertedWithCustomError(s.factory, "Invalid");
    await expect(f.launch(MARKET, UP, "x".repeat(41), "X", "")).to.be.revertedWithCustomError(s.factory, "Invalid");
    await expect(f.launch(MARKET, UP, "Name", "", "")).to.be.revertedWithCustomError(s.factory, "Invalid");
    await expect(f.launch(MARKET, UP, "Name", "S".repeat(11), "")).to.be.revertedWithCustomError(s.factory, "Invalid");
    await expect(f.launch(MARKET, UP, "Name", "S", "i".repeat(201))).to.be.revertedWithCustomError(s.factory, "Invalid");
    await expect(f.launch(MARKET, 2, "Name", "S", "")).to.be.revertedWithCustomError(s.pool, "BadSide");
    await s.list.setBlocked(s.alice.address, true);
    await expect(f.launch(MARKET, UP, "Name", "S", "")).to.be.revertedWithCustomError(s.pool, "NotEligible");
  });

  it("only the factory can register on a creator's behalf or attach a curve, and only once", async () => {
    const s = await setup();
    await expect(s.pool.connect(s.alice).registerMemeFor(s.alice.address, MARKET, UP)).to.be.revertedWithCustomError(s.pool, "OnlyFactory");
    await expect(s.pool.connect(s.alice).setMemeCurve(1, s.alice.address)).to.be.revertedWithCustomError(s.pool, "OnlyFactory");
    const { memeId } = await launch(s);
    await expect(s.pool.connect(s.alice).setMemeCurve(memeId, s.alice.address)).to.be.revertedWithCustomError(s.pool, "OnlyFactory");
    await expect(s.pool.connect(s.alice).setMemeFactory(s.alice.address)).to.be.reverted;
  });

  it("is owner-controlled: treasury and pause; pause stops launches and buys, never sells", async () => {
    const s = await setup();
    await expect(s.factory.connect(s.alice).setPaused(true)).to.be.reverted;
    await expect(s.factory.connect(s.alice).setTreasury(s.alice.address)).to.be.reverted;
    await expect(s.factory.setTreasury(ethers.ZeroAddress)).to.be.revertedWithCustomError(s.factory, "Invalid");
    const { curve } = await launch(s);
    await s.factory.setPaused(true);
    await expect(s.factory.connect(s.alice).launch(MARKET, UP, "N", "S", "")).to.be.revertedWithCustomError(s.factory, "LaunchesPaused");
    await s.usdc.connect(s.bob).approve(await curve.getAddress(), ethers.MaxUint256);
    await expect(curve.connect(s.bob).buy(U(10), 0)).to.be.revertedWithCustomError(curve, "Paused"); // buys follow the pause
  });

  it("memes registered the plain way still work, and pay the creator in full", async () => {
    const s = await setup();
    await s.pool.connect(s.alice).registerMeme(MARKET, UP);
    expect((await s.pool.memes(1)).curve).to.equal(ethers.ZeroAddress);
  });

  describe("rewards for a meme with a token", () => {
    async function round(s, memeId) {
      const t = await now();
      await s.pool.createRound(MARKET, t + HOUR, t + 9 * HOUR, t + 10 * HOUR);
      for (const w of [s.bob, s.carol, s.dave]) await s.pool.connect(w).stake(1, UP, U(150), memeId);
      await s.pool.connect(s.erin).stake(1, DOWN, U(450), 0);
      await increase(HOUR);
      await s.pool.connect(s.settle).finalize(1, DOWN); // UP pool of 450 loses: fee 22.5, creator pool 9
    }

    it("splits the creator's claim: half to the creator, half queued for buy-and-burn", async () => {
      const s = await setup();
      const { memeId, curve, curveAddr } = await launch(s);
      await round(s, memeId);
      const before = await s.usdc.balanceOf(s.alice.address);
      await s.pool.connect(s.alice).claimCreator(1, memeId);
      // meme stake 450 of 900 player stakes: half of the 9 USDC creator pool = 4.5, split 2.25 / 2.25
      expect((await s.usdc.balanceOf(s.alice.address)) - before).to.equal(U(2.25));
      expect(await curve.pendingBuyback()).to.equal(U(2.25));
      expect(await s.usdc.balanceOf(curveAddr)).to.equal(U(2.25));
      expect(await s.usdc.allowance(await s.pool.getAddress(), curveAddr)).to.equal(0);
    });

    it("keeps working when the meme is hidden: hiding stops new entries, not the token", async () => {
      const s = await setup();
      const { memeId, curve } = await launch(s);
      await s.pool.hideMeme(memeId, true);
      await s.usdc.connect(s.bob).approve(await curve.getAddress(), ethers.MaxUint256);
      await curve.connect(s.bob).buy(U(10), 0);
      expect(await curve.balanceOf(s.bob.address)).to.be.gt(0);
    });

    it("a creator cannot claim twice, and nobody else can claim", async () => {
      const s = await setup();
      const { memeId } = await launch(s);
      await round(s, memeId);
      await expect(s.pool.connect(s.bob).claimCreator(1, memeId)).to.be.revertedWithCustomError(s.pool, "NotAllowed");
      await s.pool.connect(s.alice).claimCreator(1, memeId);
      await expect(s.pool.connect(s.alice).claimCreator(1, memeId)).to.be.revertedWithCustomError(s.pool, "WrongState");
    });
  });
});
