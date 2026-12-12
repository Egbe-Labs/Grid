// Exercises the app's live adapter (app/live.js) against the real contracts on the in-process chain.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const path = require("path");
const APP = path.resolve(__dirname, "../app");
const G = require(path.join(APP, "common.js"));
const Live = require(path.join(APP, "live.js"));

const U = (n) => BigInt(Math.round(n * 1e6));
const iso = (s) => Date.parse(s) / 1000;
const fails = async (p, re) => { let err = null; try { await p; } catch (e) { err = e; } expect(err, 'expected a rejection').to.not.equal(null); if (re) expect(err.message).to.match(re); };
const goto = async (ts) => { await network.provider.send("evm_setNextBlockTimestamp", [ts]); await network.provider.send("evm_mine"); };

describe("Frontend live adapter", () => {
  let s, a, b, appA, appB, pool, board, usdc, settle, factory, creator, appC;
  before(async () => {
    await network.provider.send("hardhat_reset");
    const [owner, sched, treasury, ua, ub, uc, s1, s2, s3, s4, s5] = await ethers.getSigners();
    usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    const list = await (await ethers.getContractFactory("Blocklist")).deploy(owner.address);
    pool = await (await ethers.getContractFactory("GridPool")).deploy(owner.address, await usdc.getAddress(), await list.getAddress(), owner.address, treasury.address, 0);
    await pool.setSeed(U(50)); await usdc.mint(treasury.address, U(10_000)); await usdc.connect(treasury).approve(await pool.getAddress(), ethers.MaxUint256);
    settle = await (await ethers.getContractFactory("Settlement")).deploy(owner.address, await pool.getAddress(), await usdc.getAddress(), U(100), U(10_000), 100);
    await pool.setSettlement(await settle.getAddress());
    board = await (await ethers.getContractFactory("OfferBoard")).deploy(owner.address, await pool.getAddress(), await usdc.getAddress(), treasury.address);
    factory = await (await ethers.getContractFactory("MemeFactory")).deploy(owner.address, await pool.getAddress(), await usdc.getAddress(), treasury.address);
    await pool.setMemeFactory(await factory.getAddress());
    s = { owner, sched, treasury, list, signers: [s1, s2, s3, s4, s5], ua, ub, uc };
  });

  it("is wired to the contracts' real function names", async () => {
    expect(board, "OfferBoard constructor args changed; fix the test deploy").to.not.equal(null);
    await pool.setBoard(await board.getAddress());
    const addresses = { pool: await pool.getAddress(), board: await board.getAddress(), factory: await factory.getAddress(), usdc: await usdc.getAddress() };
    const mk = (signer) => Live.create({ signer, provider: ethers.provider, addresses });
    appA = mk(s.ua); appB = mk(s.ub); appC = mk(s.uc);
    for (const x of [appA, appB, appC]) await x.init();
    // open a round for Nikkei and Gold
    const t = (await ethers.provider.getBlock("latest")).timestamp;
    await pool.createRound(Live.marketHash("nikkei-225"), t + 3600, t + 20 * 3600, t + 21 * 3600);
    await pool.createRound(Live.marketHash("gold"), t + 3600, t + 20 * 3600, t + 21 * 3600);
  });

  it("test USDC, snapshot and staking", async () => {
    await appA.faucet(); await appB.faucet(); await appC.faucet();
    let snap = await appA.snapshot();
    expect(snap.usdc).to.equal(1000);
    expect(snap.eligible).to.equal(true);
    const nk = snap.rounds.find((r) => r.market === "nikkei-225");
    expect(nk.pool).to.deep.equal([50, 50]);
    await appA.stake({ roundId: nk.id, side: 0, amount: 100, memeId: 0 });
    expect(true).to.equal(true);
    await appB.stake({ roundId: nk.id, side: 1, amount: 60, memeId: 0 });
    snap = await appA.snapshot();
    const r = snap.rounds.find((x) => x.id === nk.id);
    expect(r.pool).to.deep.equal([150, 110]);
    expect(r.mine).to.deep.equal([100, 0]);
    expect(snap.usdc).to.equal(900);
  });

  it("withdraws before lock", async () => {
    const snap = await appA.snapshot(); const nk = snap.rounds.find((r) => r.market === "nikkei-225");
    await appA.withdraw({ roundId: nk.id, side: 0, amount: 20 });
    const after = (await appA.snapshot()).rounds.find((r) => r.id === nk.id);
    expect(after.mine[0]).to.equal(80); expect(after.staked[0]).to.equal(80);
  });

  it("launches a meme, quotes and trades on its curve, and backs it with a stake", async () => {
    const out = await appC.launchMeme({ market: "nikkei-225", side: 0, name: "Nikkei Bulls", symbol: "nbull", image: "" });
    expect(out.memeId).to.equal(1);
    const q = await appA.quoteBuy(1, 100);
    expect(q.tokens).to.be.within(67000, 69000);
    await appA.curveBuy({ memeId: 1, budget: 100 });
    let snap = await appA.snapshot();
    const m = snap.memes[0];
    expect(m.symbol).to.equal("NBULL"); expect(m.mine).to.be.closeTo(q.tokens, 1); expect(m.price).to.be.gt(0.0001);
    const sq = await appA.quoteSell(1, m.mine / 2);
    expect(sq.received).to.be.gt(40);
    await appA.curveSell({ memeId: 1, tokens: m.mine / 2 });
    expect((await appA.snapshot()).memes[0].mine).to.be.closeTo(m.mine / 2, 1);
    // back the meme with three players
    const nk = snap.rounds.find((r) => r.market === "nikkei-225");
    await appB.stake({ roundId: nk.id, side: 0, amount: 10, memeId: 1 });
    await appC.stake({ roundId: nk.id, side: 0, amount: 10, memeId: 1 });
    await fails(appA.stake({ roundId: nk.id, side: 0, amount: 10, memeId: 1 }), /not allowed/i); // A's first stake had no meme
    snap = await appA.snapshot();
    expect(snap.memes[0].backers).to.equal(1); // the creator and a stake without a meme do not count
    expect(snap.memes[0].stake).to.equal(10);
    expect(snap.memes[0].creatorFees).to.be.gt(0);
    await appC.claimCreatorFees(1);
  });

  it("sells after lock through the Offer Board and the buyer redeems at settlement", async () => {
    let snap = await appA.snapshot(); const nk = snap.rounds.find((r) => r.market === "nikkei-225");
    await appA.stake({ roundId: nk.id, side: 0, amount: 5 });
    await goto(nk.lock + 10);
    await fails(appA.stake({ roundId: nk.id, side: 0, amount: 5 }), /locked|moment has passed|too late/i);
    await appA.listOffer({ roundId: nk.id, side: 0, units: 50, price: 1.4, hours: 2 });
    snap = await appB.snapshot();
    expect(snap.offers.length).to.equal(1);
    const o = snap.offers[0]; expect(o.roundId).to.equal(nk.id); expect(o.side).to.equal(0); expect(o.price).to.equal(1.4); expect(o.units).to.equal(50);
    await fails(appB.buyOffer({ offerId: o.id, units: 20, maxCost: 10 }), /Price moved/);
    await appB.buyOffer({ offerId: o.id, units: 20, maxCost: 28 });
    snap = await appB.snapshot();
    expect(snap.rounds.find((r) => r.id === nk.id).mine[0]).to.equal(30); // 10 staked through the meme + 20 bought
    expect(snap.offers[0].units).to.equal(30);
    await appA.cancelOffer(o.id);
    expect((await appB.snapshot()).offers.length).to.equal(0);

    // settle UP through the pool owner path
    const sig = (await ethers.getSigners())[0];
    await pool.connect(sig).setSettlement(sig.address);
    await goto(nk.close + 60);
    await pool.connect(sig).finalize(nk.id, 0);
    snap = await appB.snapshot();
    const r = snap.rounds.find((x) => x.id === nk.id);
    expect(r.state).to.equal(1); expect(r.outcome).to.equal(0);
    const before = snap.usdc;
    const msg = await appB.redeem({ roundId: nk.id, side: 0 });
    expect(msg).to.match(/Claimed/);
    expect((await appB.snapshot()).usdc).to.be.gt(before + 20);
    // the DOWN holder gets nothing
    expect(await appB.redeem({ roundId: nk.id, side: 1 }).catch((e) => e.message)).to.match(/Nothing to claim|lost/);
  });

  it("attaches a Base Builder Code to every transaction without breaking the calls", async () => {
    expect(Live.builderSuffix("bc_b7k3p9da")).to.equal("0x62635f62376b33703964610b0080218021802180218021802180218021"); // the example in Base's docs
    const addresses = { pool: await pool.getAddress(), board: await board.getAddress(), factory: await factory.getAddress(), usdc: await usdc.getAddress() };
    const tagged = Live.create({ signer: s.uc, provider: ethers.provider, addresses, builderCode: "bc_test1234" });
    await tagged.init();
    const suffix = Live.builderSuffix("bc_test1234").slice(2);
    await tagged.faucet();
    let block = await ethers.provider.getBlock("latest", true);
    expect(block.prefetchedTransactions[0].data.endsWith(suffix)).to.equal(true);
    const out = await tagged.launchMeme({ market: "gold", side: 1, name: "Gold Fade", symbol: "gfade", image: "" }); // a call with string arguments
    expect(out.memeId).to.be.gt(0);
    block = await ethers.provider.getBlock("latest", true);
    expect(block.prefetchedTransactions[0].data.endsWith(suffix)).to.equal(true);
  });

  it("turns contract reverts into plain messages", async () => {
    await fails(appA.withdraw({ roundId: 1, side: 0, amount: 1 }));
    const e = Live.explain({ revert: { name: "NotEligible" } });
    expect(e.message).to.match(/not eligible/i);
    expect(Live.explain({ code: "ACTION_REJECTED" }).message).to.match(/cancelled/i);
  });
});
