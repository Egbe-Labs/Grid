// Deploys the full stack to a local node for trying the app: npx hardhat node, then
// npx hardhat run scripts/deploy-local.js --network localhost
const { ethers } = require("hardhat");
const fs = require("fs");
const U = (n) => BigInt(Math.round(n * 1e6));
(async () => {
  const [owner, , treasury] = await ethers.getSigners();
  const d = async (n, ...a) => { const c = await (await ethers.getContractFactory(n)).deploy(...a); await c.waitForDeployment(); return c; };
  const usdc = await d("MockUSDC");
  const list = await d("Blocklist", owner.address);
  const pool = await d("GridPool", owner.address, await usdc.getAddress(), await list.getAddress(), owner.address, treasury.address, 0);
  const board = await d("OfferBoard", owner.address, await pool.getAddress(), await usdc.getAddress(), treasury.address);
  const factory = await d("MemeFactory", owner.address, await pool.getAddress(), await usdc.getAddress(), treasury.address);
  await (await pool.setBoard(await board.getAddress())).wait();
  await (await pool.setMemeFactory(await factory.getAddress())).wait();
  await (await pool.setSeed(U(50))).wait();
  await (await usdc.mint(treasury.address, U(100000))).wait();
  await (await usdc.connect(treasury).approve(await pool.getAddress(), ethers.MaxUint256)).wait();
  const t = (await ethers.provider.getBlock("latest")).timestamp;
  for (const [i, m] of ["nikkei-225", "gold", "tasi", "brent"].entries())
    await (await pool.createRound(ethers.id(m), t + 3600 * (1 + i), t + 3600 * (24 + i), t + 3600 * (24 + i) + 300)).wait();
  const out = { pool: await pool.getAddress(), board: await board.getAddress(), factory: await factory.getAddress(), usdc: await usdc.getAddress() };
  fs.writeFileSync(process.env.OUT || "addresses.json", JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out));
})();
