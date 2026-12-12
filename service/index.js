#!/usr/bin/env node
// Runs the scheduler and the reporter roles in one loop. Configure with environment variables.
//   RPC_URL, POOL, SETTLEMENT, USDC                     contract addresses
//   SCHEDULER_KEY                                       wallet set with pool.setScheduler (opens rounds only)
//   REPORTER_KEY + SOURCE_A_CONFIG                      reporter A (JSON file for HttpJsonSource)
//   ATTESTER_KEY + SOURCE_B_CONFIG                      reporter B, must use a DIFFERENT supplier
//   WATCHER_KEY  + SOURCE_W_CONFIG                      optional challenger
//   FINALIZER_KEY                                       any funded wallet (finalize, refund, release)
//   INTERVAL_SECONDS (60), FROM_BLOCK (0), ALLOW_UNVERIFIED=1 (testnet only), REQUIRE_SEED (1), ALERT_WEBHOOK
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { Scheduler } = require("./scheduler");
const { Reporter } = require("./reporter");
const { HttpJsonSource } = require("./sources");
const { Alerts } = require("./alerts");

const abi = (n) => require(`../artifacts/contracts/${n}.sol/${n}.json`).abi;
const env = process.env;
const need = (k) => { if (!env[k]) throw new Error(`missing ${k}`); return env[k]; };

async function main() {
  const provider = new ethers.JsonRpcProvider(need("RPC_URL"));
  const markets = JSON.parse(fs.readFileSync(path.join(__dirname, "markets.json"), "utf8")).markets;
  const alerts = new Alerts({ webhook: env.ALERT_WEBHOOK || null });
  const addr = { pool: need("POOL"), settlement: need("SETTLEMENT"), usdc: need("USDC") };
  const as = (key) => new ethers.Wallet(key, provider);
  const contracts = (w) => ({
    pool: new ethers.Contract(addr.pool, abi("GridPool"), w),
    settlement: new ethers.Contract(addr.settlement, abi("Settlement"), w),
    usdc: new ethers.Contract(addr.usdc, abi("MockUSDC"), w),
  });
  const src = (envKey) => new HttpJsonSource(JSON.parse(fs.readFileSync(need(envKey), "utf8")));

  const workers = [];
  if (env.SCHEDULER_KEY) {
    const w = as(env.SCHEDULER_KEY);
    workers.push(new Scheduler({ pool: contracts(w).pool, markets, alerts, opts: {
      allowUnverified: env.ALLOW_UNVERIFIED === "1", requireSeed: env.REQUIRE_SEED !== "0", fromBlock: Number(env.FROM_BLOCK || 0) } }));
  }
  const mk = (keyEnv, srcEnv, roles) => {
    if (!env[keyEnv]) return;
    const w = as(env[keyEnv]);
    workers.push(new Reporter({ ...contracts(w), source: roles.includes("report") || roles.includes("attest") || roles.includes("challenge") ? src(srcEnv) : null, markets, alerts, roles }));
  };
  mk("REPORTER_KEY", "SOURCE_A_CONFIG", ["report"]);
  mk("ATTESTER_KEY", "SOURCE_B_CONFIG", ["attest"]);
  mk("WATCHER_KEY", "SOURCE_W_CONFIG", ["challenge"]);
  mk("FINALIZER_KEY", null, ["finalize"]);
  if (env.SOURCE_A_CONFIG && env.SOURCE_A_CONFIG === env.SOURCE_B_CONFIG) {
    await alerts.notify("error", "same-source", "Reporter A and B use the same source config. That is one source, not two.");
  }
  const every = Number(env.INTERVAL_SECONDS || 60) * 1000;
  console.log(`Grid service started: ${workers.length} worker(s), every ${every / 1000}s`);
  for (;;) {
    for (const w of workers) { try { await w.tick(); } catch (e) { await alerts.notify("error", `tick:${e.message}`, `Worker error: ${e.message}`); } }
    await new Promise((r) => setTimeout(r, every));
  }
}
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { main };
