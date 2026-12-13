// Campaign metrics from onchain events (read-only).
//   npx hardhat run scripts/metrics.js --network baseSepolia
// Optional env: FROM_BLOCK (skip the deployment-block search), WINDOW_START / WINDOW_END (ISO dates, default: whole history).
const { ethers, network } = require("hardhat");
const fs = require("fs"), path = require("path");

const CHUNK = 100; // public RPCs cap eth_getLogs ranges (Base Sepolia: 200 blocks)
async function logs(c, filter, from, to) {
  const out = [];
  for (let a = from; a <= to; a += CHUNK) out.push(...(await c.queryFilter(filter, a, Math.min(a + CHUNK - 1, to))));
  return out;
}
async function deployBlock(addr, latest) {
  let lo = 0, hi = latest;
  while (lo < hi) { const mid = Math.floor((lo + hi) / 2); (await ethers.provider.getCode(addr, mid)) === "0x" ? (lo = mid + 1) : (hi = mid); }
  return lo;
}
const day = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);

async function main() {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, `../deployments/${network.name}.json`), "utf8"));
  const latest = await ethers.provider.getBlockNumber();
  let from = process.env.FROM_BLOCK ? Number(process.env.FROM_BLOCK) : null;
  if (from === null) { try { from = await deployBlock(d.pool, latest); } catch (e) { throw new Error("Could not find the deploy block (" + e.shortMessage + "). Set FROM_BLOCK."); } }
  const pool = await ethers.getContractAt("GridPool", d.pool), board = await ethers.getContractAt("OfferBoard", d.board), factory = await ethers.getContractAt("MemeFactory", d.factory);
  const L = (c, n) => logs(c, c.filters[n](), from, latest);
  const [staked, withdrawn, redeemed, memes, listed, bought] = await Promise.all([L(pool, "Staked"), L(pool, "Withdrawn"), L(pool, "Redeemed"), L(factory, "MemeLaunched"), L(board, "Listed"), L(board, "Bought")]);
  const curveEvents = [];
  for (const m of memes) {
    const curve = await ethers.getContractAt("MemeCurve", m.args.curve);
    for (const n of ["Bought", "Sold"]) for (const e of await L(curve, n)) curveEvents.push({ e, who: e.args.buyer || e.args.seller, usdc: n === "Bought" ? e.args.spent : e.args.received });
  }
  // every user action as {tx, who, block, usdc}
  const acts = [];
  for (const e of staked) acts.push({ tx: e.transactionHash, who: e.args.player, block: e.blockNumber, usdc: e.args.amount });
  for (const e of withdrawn) acts.push({ tx: e.transactionHash, who: e.args.player, block: e.blockNumber, usdc: 0n });
  for (const e of redeemed) acts.push({ tx: e.transactionHash, who: e.args.holder, block: e.blockNumber, usdc: e.args.payout });
  for (const e of memes) acts.push({ tx: e.transactionHash, who: e.args.creator, block: e.blockNumber, usdc: 0n });
  for (const e of listed) acts.push({ tx: e.transactionHash, who: e.args.seller, block: e.blockNumber, usdc: 0n });
  for (const e of bought) acts.push({ tx: e.transactionHash, who: e.args.buyer, block: e.blockNumber, usdc: e.args.cost });
  for (const c of curveEvents) acts.push({ tx: c.e.transactionHash, who: c.who, block: c.e.blockNumber, usdc: c.usdc });

  const blocks = [...new Set(acts.map((a) => a.block))];
  const ts = {}; for (const b of blocks) ts[b] = (await ethers.provider.getBlock(b)).timestamp;
  const ws = process.env.WINDOW_START ? Date.parse(process.env.WINDOW_START) / 1000 : 0, we = process.env.WINDOW_END ? Date.parse(process.env.WINDOW_END) / 1000 : Infinity;
  const inWin = acts.filter((a) => ts[a.block] >= ws && ts[a.block] <= we);
  const txs = new Set(inWin.map((a) => a.tx)), users = new Set(inWin.map((a) => a.who.toLowerCase()));
  const U = (x) => Number(x) / 1e6;
  const vol = (list) => list.reduce((s, a) => s + a.usdc, 0n);
  const stakeVol = vol(inWin.filter((a) => staked.some((e) => e.transactionHash === a.tx && e.blockNumber === a.block && e.args.player === a.who && e.args.amount === a.usdc)));
  const dau = {}; for (const a of inWin) (dau[day(ts[a.block])] ||= new Set()).add(a.who.toLowerCase());
  const wau = {}; for (const a of inWin) { const t = new Date(ts[a.block] * 1000); const mon = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - ((t.getUTCDay() + 6) % 7))).toISOString().slice(0, 10); (wau[mon] ||= new Set()).add(a.who.toLowerCase()); }
  const first = Math.min(...inWin.map((a) => ts[a.block])), last = Math.max(...inWin.map((a) => ts[a.block]));
  const res = {
    network: network.name, pool: d.pool, fromBlock: from, toBlock: latest,
    period: inWin.length ? { first: new Date(first * 1000).toISOString(), last: new Date(last * 1000).toISOString() } : null,
    stakeVolumeUSDC: U(stakeVol), totalVolumeUSDC_incl_curve_and_board: U(vol(inWin)),
    stakes: staked.length, uniqueStakers: new Set(staked.map((e) => e.args.player.toLowerCase())).size,
    uniqueUsers: users.size, totalUserTransactions: txs.size, avgTxPerUser: users.size ? +(txs.size / users.size).toFixed(2) : 0,
    memesLaunched: memes.length, curveTrades: curveEvents.length, offerBoardListings: listed.length, offerBoardSales: bought.length, claims: redeemed.length, withdrawals: withdrawn.length,
    DAU: Object.fromEntries(Object.entries(dau).sort().map(([k, v]) => [k, v.size])), WAU_weekStartingMonday: Object.fromEntries(Object.entries(wau).sort().map(([k, v]) => [k, v.size])),
    explorer: `https://sepolia.basescan.org/address/${d.pool}`,
  };
  console.log(JSON.stringify(res, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
