// Deploys the whole Grid stack and opens the first rounds.
//   PRIVATE_KEY=0x... npx hardhat run scripts/deploy-base-sepolia.js --network baseSepolia
// Optional env: USDC_ADDRESS (use an existing token instead of a mintable test USDC), TREASURY, SIGNERS (5 comma-separated
// addresses), REPORTER_A, REPORTER_B, WATCHER, SCHEDULER (addresses). Writes deployments/<network>.json.
// TESTNET ONLY: the eligibility list is a simple blocklist, and signers default to throwaway keys saved next to the output.
const { ethers, network } = require("hardhat");
const fs = require("fs");
const path = require("path");
const { Scheduler } = require("../service/scheduler");
const { Alerts } = require("../service/alerts");
const markets = require("../service/markets.json").markets;
const U = (n) => BigInt(Math.round(n * 1e6));
const MARKET_FOR_MEMES = [["tsla", 0, "Tesla Bulls", "TBULL"], ["nvda", 0, "Nvidia Diamond Hands", "DIAMOND"], ["coin", 1, "Coin Flip Bears", "FLIP"]];

async function main() {
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer account. Set PRIVATE_KEY.");
  const env = process.env;
  const startBlock = await ethers.provider.getBlockNumber(); // the scheduler only needs logs from this deploy
  const out = { network: network.name, chainId: Number((await ethers.provider.getNetwork()).chainId), deployer: deployer.address };
  const dep = async (name, ...args) => { const c = await (await ethers.getContractFactory(name)).deploy(...args); await c.waitForDeployment(); console.log(name, await c.getAddress()); return c; };
  const treasury = env.TREASURY || deployer.address;

  let usdc, mock = false;
  if (env.USDC_ADDRESS) usdc = await ethers.getContractAt("MockUSDC", env.USDC_ADDRESS);
  else { usdc = await dep("MockUSDC"); mock = true; }
  const usdcAddr = await usdc.getAddress();
  const list = await dep("Blocklist", deployer.address);
  const pool = await dep("GridPool", deployer.address, usdcAddr, await list.getAddress(), deployer.address, treasury, 0);
  const board = await dep("OfferBoard", deployer.address, await pool.getAddress(), usdcAddr, treasury);
  const factory = await dep("MemeFactory", deployer.address, await pool.getAddress(), usdcAddr, treasury);
  const settle = await dep("Settlement", deployer.address, await pool.getAddress(), usdcAddr, U(10), U(1000), 100);

  const tx = async (p) => (await p).wait();
  await tx(pool.setBoard(await board.getAddress()));
  await tx(pool.setMemeFactory(await factory.getAddress()));
  await tx(pool.setSettlement(await settle.getAddress()));
  await tx(pool.setSeed(U(50)));
  if (env.SCHEDULER) await tx(pool.setScheduler(env.SCHEDULER));

  // signers: five distinct addresses
  let signers = env.SIGNERS ? env.SIGNERS.split(",").map((x) => x.trim()) : null;
  if (!signers) {
    const wallets = Array.from({ length: 5 }, () => ethers.Wallet.createRandom());
    signers = wallets.map((w) => w.address);
    fs.mkdirSync(path.join(__dirname, "../deployments"), { recursive: true });
    fs.writeFileSync(path.join(__dirname, `../deployments/${network.name}-signer-keys.json`), JSON.stringify(wallets.map((w) => ({ address: w.address, privateKey: w.privateKey })), null, 2));
    console.log("Generated 5 throwaway signer keys (testnet only).");
  }
  await tx(settle.setSigners(signers));
  const reporters = [env.REPORTER_A, env.REPORTER_B, env.WATCHER].filter(Boolean);
  for (const r of reporters) await tx(settle.setReporter(r, true));
  if (env.REPORTER_A && env.REPORTER_B) await tx(settle.setAttestationsRequired(2));

  // treasury funds the 50 USDC seeds
  if (treasury === deployer.address) {
    if (mock) await tx(usdc.mint(treasury, U(100000)));
    await tx(usdc.approve(await pool.getAddress(), ethers.MaxUint256));
  } else console.log("Treasury is another account: it must hold USDC and approve the pool for seeds to be added.");

  // first rounds for every market whose calendar is verified, then a few demo memes
  const alerts = new Alerts({ log: (m) => console.log(m) });
  const sch = new Scheduler({ pool, markets, alerts, opts: { requireSeed: false, fromBlock: startBlock } });
  const latest = await ethers.provider.getBlock("latest");
  const created = await sch.tick(Number(latest.timestamp));
  console.log(`Opened ${created.length} rounds.`);
  const memes = [];
  for (const [m, side, name, symbol] of MARKET_FOR_MEMES) {
    const r = await tx(factory.launch(ethers.id(m), side, name, symbol, ""));
    memes.push(name);
  }

  Object.assign(out, { usdc: usdcAddr, mockUsdc: mock, eligibility: await list.getAddress(), pool: await pool.getAddress(), board: await board.getAddress(), factory: await factory.getAddress(),
    settlement: await settle.getAddress(), signers, reporters, roundsOpened: created.length, memes });
  const dir = path.join(__dirname, "../deployments"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${network.name}.json`), JSON.stringify(out, null, 2));
  console.log("\nApp config (paste into Connect to testnet):\n" + JSON.stringify({ pool: out.pool, board: out.board, factory: out.factory, usdc: out.usdc }, null, 2));
  console.log("Service env: POOL=%s SETTLEMENT=%s USDC=%s", out.pool, out.settlement, out.usdc);
}
main().catch((e) => { console.error(e); process.exit(1); });
