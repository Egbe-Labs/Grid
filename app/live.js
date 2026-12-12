// Live adapter: same interface as the demo backend, but talks to the deployed Grid contracts with ethers v6.
(function (root) {
  const G = root.GridCommon || require("./common.js");
  const E = root.ethers || require("ethers");

  const ABI = {
    pool: [
      "function roundCount() view returns (uint256)",
      "function seedPerSide() view returns (uint256)",
      "function treasuryCanSeed() view returns (bool)",
      "function round(uint256) view returns (tuple(bytes32 market,uint64 lockTime,uint64 tradeStop,uint64 closeTime,uint64 resultDeadline,uint8 state,uint8 outcome,bool seeded,uint16 feeBps,uint16 creatorBps,uint256[2] pool,uint256 playerStake,uint256 distributable,uint256 fee,uint256 creatorPool,uint256 creatorClaimed,uint256 paidWin,uint256[2] redeemed,bool platformClaimed,uint64 creatorClaimEnd))",
      "function memeCount() view returns (uint256)",
      "function memes(uint256) view returns (address creator,bytes32 market,uint8 side,bool hidden,address curve)",
      "function memeBackers(uint256,uint256) view returns (uint256)",
      "function memeStake(uint256,uint256) view returns (uint256)",
      "function entries(uint256,address,uint8) view returns (uint256 amount,uint256 meme)",
      "function balanceOf(address,uint256) view returns (uint256)",
      "function positionId(uint256,uint8) pure returns (uint256)",
      "function eligibility() view returns (address)",
      "function isApprovedForAll(address,address) view returns (bool)",
      "function setApprovalForAll(address,bool)",
      "function stake(uint256 roundId,uint8 side,uint256 amount,uint256 memeId)",
      "function withdraw(uint256 roundId,uint8 side,uint256 amount)",
      "function redeem(uint256 roundId,uint8 side,uint256 units)",
      "function claimCreator(uint256 roundId,uint256 memeId)",
      "function refundRound(uint256 roundId)",
      "error NotEligible()", "error TooLate()", "error TooEarly()", "error BadAmount()", "error WrongState()", "error NotAllowed()", "error NothingToDo()", "error Locked()", "error NoMeme()", "error EnforcedPause()",
    ],
    board: [
      "function offerCount() view returns (uint256)",
      "function offers(uint256) view returns (address seller,uint256 positionId,uint256 units,uint256 price,uint64 expiry,bool active)",
      "function list(uint256 roundId,uint8 side,uint256 units,uint256 price,uint64 expiry) returns (uint256)",
      "function buy(uint256 offerId,uint256 units,uint256 maxCost)",
      "function cancel(uint256 offerId)",
      "function quote(uint256 offerId,uint256 units) view returns (uint256 cost,uint256 fee)",
      "error BadOffer()", "error NotAllowed()", "error NotEligible()", "error Expired()", "error TooLate()", "error TooEarly()", "error Slippage()", "error EnforcedPause()",
    ],
    factory: [
      "function launch(bytes32 market,uint8 side,string name,string symbol,string imageURI) returns (uint256 memeId,address curve)",
      "event MemeLaunched(uint256 indexed memeId,address indexed creator,address indexed curve,bytes32 market,uint8 side,string name,string symbol,string imageURI)",
      "error BadInput()", "error Paused()", "error NotAllowed()",
    ],
    curve: [
      "function name() view returns (string)", "function symbol() view returns (string)",
      "function price() view returns (uint256)", "function sold() view returns (uint256)", "function burned() view returns (uint256)",
      "function reserve() view returns (uint256)", "function totalSupply() view returns (uint256)",
      "function balanceOf(address) view returns (uint256)", "function creatorFees() view returns (uint256)", "function creator() view returns (address)",
      "function quoteBuy(uint256 budget) view returns (uint256 tokens,uint256 spent,uint256 fee)",
      "function quoteSell(uint256 tokens) view returns (uint256 received,uint256 fee)",
      "function buy(uint256 budget,uint256 minTokens) returns (uint256)", "function sell(uint256 tokens,uint256 minUsdc) returns (uint256)",
      "function claimCreatorFees()",
      "error Slippage()", "error NotEligible()", "error Paused()", "error NotAllowed()", "error NothingToDo()",
    ],
    usdc: [
      "function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)",
      "function approve(address,uint256) returns (bool)", "function mint(address,uint256)",
    ],
    elig: ["function isEligible(address) view returns (bool)"],
  };

  const FRIENDLY = {
    NotEligible: "This wallet is not eligible to use Grid.",
    TooLate: "That moment has passed: entries lock before the previous close.",
    TooEarly: "Too early for that action.",
    Locked: "This round is locked. Use the Offer Board to sell.",
    BadAmount: "That amount is not allowed (minimum stake is 1 USDC).",
    WrongState: "This round is not in the right state for that.",
    NothingToDo: "Nothing to claim yet.",
    Slippage: "The price moved past your limit. Review the quote and try again.",
    BadOffer: "That offer or price is not valid.",
    Expired: "That offer has expired.",
    EnforcedPause: "Entries are paused right now.",
    Paused: "Launching is paused right now.",
    NotAllowed: "You are not allowed to do that.",
    BadInput: "Check the name and symbol.",
  };
  function explain(e) {
    if (e && (e.code === "ACTION_REJECTED" || e.code === 4001)) return new Error("You cancelled the request in your wallet.");
    const name = (e && (e.revert && e.revert.name)) || (e && e.errorName);
    if (name && FRIENDLY[name]) return new Error(FRIENDLY[name]);
    const m = String((e && (e.shortMessage || e.reason || e.message)) || e);
    for (const k of Object.keys(FRIENDLY)) if (m.includes(k + "()") || m.includes("'" + k + "'")) return new Error(FRIENDLY[k]);
    if (/insufficient funds/i.test(m)) return new Error("Not enough gas in this wallet.");
    return new Error(m.length > 160 ? m.slice(0, 160) + "…" : m);
  }

  const U = (n) => E.parseUnits(String(Math.round(n * 1e6) / 1e6), 6);       // USDC amount -> micro units
  const fromU = (b) => Number(b) / 1e6;
  const fromT = (b) => Number(E.formatUnits(b, 18));                          // curve tokens
  const toT = (n) => E.parseUnits(String(n), 18);
  const marketHash = (id) => E.id(id);

  /** Base Builder Code attribution (ERC-8021): codes bytes, then their length, a schema byte (0), and a 16-byte marker. */
  const MARKER = "0x80218021802180218021802180218021";
  function builderSuffix(code) {
    const bytes = E.toUtf8Bytes(String(code));
    if (!bytes.length || bytes.length > 255) throw new Error("Builder Code is empty or too long.");
    return E.hexlify(E.concat([bytes, new Uint8Array([bytes.length]), new Uint8Array([0]), MARKER]));
  }
  /** Wrap a signer so every transaction it sends carries the suffix. Contract calls ignore trailing calldata. */
  function withSuffix(signer, suffix) {
    return new Proxy(signer, { get(t, k) {
      if (k === "sendTransaction") return (tx) => t.sendTransaction({ ...tx, data: (tx.data || "0x") + suffix.slice(2) });
      const v = t[k]; return typeof v === "function" ? v.bind(t) : v;
    } });
  }

  /** cfg: { signer, provider, addresses: {pool, board, factory, usdc}, builderCode? } */
  function create(cfg) {
    const provider = cfg.provider;
    const signer = cfg.signer && cfg.builderCode ? withSuffix(cfg.signer, builderSuffix(cfg.builderCode)) : cfg.signer;
    const A = cfg.addresses;
    const pool = new E.Contract(A.pool, ABI.pool, signer || provider);
    const board = new E.Contract(A.board, ABI.board, signer || provider);
    const factory = new E.Contract(A.factory, ABI.factory, signer || provider);
    const usdc = new E.Contract(A.usdc, ABI.usdc, signer || provider);
    const byHash = new Map(G.MARKETS.map((m) => [marketHash(m.id), m.id]));
    let account = null;
    const curves = new Map();
    const curveAt = (addr) => { if (!curves.has(addr)) curves.set(addr, new E.Contract(addr, ABI.curve, signer || provider)); return curves.get(addr); };

    async function run(fn) { try { const tx = await fn(); const rc = await tx.wait(); return rc; } catch (e) { throw explain(e); } }
    async function ensureAllowance(spender, amount) {
      const have = await usdc.allowance(account, spender);
      if (have < amount) await run(() => usdc.approve(spender, E.MaxUint256));
    }
    const needWallet = () => { if (!account) throw new Error("Connect a wallet first."); };

    return {
      mode: "live",
      address: () => account,
      async init() { if (signer) { try { account = await signer.getAddress(); } catch (_) { account = null; } } return { account }; },
      async connect() { account = await signer.getAddress(); return { account }; },
      async faucet() { needWallet(); await run(() => usdc.mint(account, U(1000))); return "1,000 test USDC added (testnet token)."; },

      async snapshot() {
        const block = await (provider || signer.provider).getBlock("latest");
        const now = Number(block.timestamp);
        const me = account;
        const count = Number(await pool.roundCount());
        const seedAmt = fromU(await pool.seedPerSide());
        const canSeed = seedAmt > 0 && (await pool.treasuryCanSeed());
        const from = Math.max(1, count - 90);
        const ids = []; for (let i = from; i <= count; i++) ids.push(i);
        const rounds = await Promise.all(ids.map(async (id) => {
          const r = await pool.round(id);
          // The seed is added at the first stake of a round, so an untouched round shows the seed it will get.
          const preview = !r.seeded && canSeed && Number(r.state) === 0 ? seedAmt : 0;
          const p0 = fromU(r.pool[0]) + preview, p1 = fromU(r.pool[1]) + preview;
          let mine = [0, 0], staked = [0, 0], memeOf = [0, 0];
          if (me) {
            const bal = await Promise.all([0, 1].map((s) => pool.positionId(id, s).then((pid) => pool.balanceOf(me, pid))));
            const ent = await Promise.all([0, 1].map((s) => pool.entries(id, me, s)));
            mine = bal.map(fromU); staked = ent.map((e) => fromU(e.amount)); memeOf = ent.map((e) => Number(e.meme));
          }
          const market = byHash.get(r.market) || "unknown";
          return { id, market, lock: Number(r.lockTime), tradeStop: Number(r.tradeStop), close: Number(r.closeTime), state: Number(r.state),
            outcome: Number(r.state) === 1 ? Number(r.outcome) : null, pool: [p0, p1], seed: seedAmt, mine, staked, memeOf, deadline: Number(r.resultDeadline) };
        }));
        const open = new Map(); rounds.forEach((r) => { if (r.state === 0 && r.lock > now && !open.has(r.market)) open.set(r.market, r); });
        const mc = Number(await pool.memeCount());
        const memes = await Promise.all(Array.from({ length: mc }, (_, i) => i + 1).map(async (id) => {
          const m = await pool.memes(id); const c = curveAt(m.curve);
          const [name, symbol, price, sold, burned, reserve, supply, fees, bal] = await Promise.all([
            c.name(), c.symbol(), c.price(), c.sold(), c.burned(), c.reserve(), c.totalSupply(), c.creatorFees(), me ? c.balanceOf(me) : 0n]);
          const o = open.get(byHash.get(m.market));
          const [backers, stake] = o ? await Promise.all([pool.memeBackers(o.id, id), pool.memeStake(o.id, id)]) : [0n, 0n];
          return { id, name, symbol, market: byHash.get(m.market) || "unknown", side: Number(m.side), creator: m.creator, mineCreated: !!me && m.creator.toLowerCase() === me.toLowerCase(),
            price: fromU(price), sold: fromT(sold), burned: fromT(burned), reserve: fromU(reserve), supply: fromT(supply), mine: fromT(bal),
            backers: Number(backers), stake: fromU(stake), creatorFees: fromU(fees), hidden: m.hidden, curve: m.curve };
        }));
        const oc = Number(await board.offerCount());
        const offerIds = []; for (let i = Math.max(1, oc - 120); i <= oc; i++) offerIds.push(i);
        const offers = (await Promise.all(offerIds.map(async (id) => {
          const o = await board.offers(id);
          const pid = BigInt(o.positionId);
          return { id, roundId: Number(pid >> 1n), side: Number(pid & 1n), seller: o.seller, units: fromU(o.units), price: fromU(o.price), expiry: Number(o.expiry), active: o.active,
            mine: !!me && o.seller.toLowerCase() === me.toLowerCase() };
        }))).filter((o) => o.active && o.expiry > now && o.units > 0);
        let eligible = true, bal = 0;
        if (me) {
          try { const e = new E.Contract(await pool.eligibility(), ABI.elig, signer || provider); eligible = await e.isEligible(me); } catch (_) {}
          bal = fromU(await usdc.balanceOf(me));
        }
        return { now, account: me, usdc: bal, eligible, mode: "live", rounds, memes, offers };
      },

      async stake({ roundId, side, amount, memeId }) {
        needWallet(); const a = U(amount); await ensureAllowance(A.pool, a);
        await run(() => pool.stake(roundId, side, a, memeId || 0)); return `Staked ${amount} USDC on ${side === 0 ? "UP" : "DOWN"}.`;
      },
      async withdraw({ roundId, side, amount }) { needWallet(); await run(() => pool.withdraw(roundId, side, U(amount))); return `Withdrew ${amount} USDC.`; },
      async listOffer({ roundId, side, units, price, hours }) {
        needWallet();
        if (!(await pool.isApprovedForAll(account, A.board))) await run(() => pool.setApprovalForAll(A.board, true));
        const block = await (provider || signer.provider).getBlock("latest");
        const r = await pool.round(roundId);
        const expiry = Math.min(Number(block.timestamp) + Math.round(hours * 3600), Number(r.tradeStop));
        await run(() => board.list(roundId, side, U(units), U(price), expiry)); return "Offer listed.";
      },
      async buyOffer({ offerId, units, maxCost }) {
        needWallet(); const q = await board.quote(offerId, U(units)); const cap = U(maxCost);
        if (q.cost > cap) throw new Error("Price moved. Review and try again.");
        await ensureAllowance(A.board, q.cost); await run(() => board.buy(offerId, U(units), cap));
        return `Bought ${units} tokens for ${fromU(q.cost).toFixed(2)} USDC.`;
      },
      async cancelOffer(id) { needWallet(); await run(() => board.cancel(id)); return "Offer cancelled."; },
      async redeem({ roundId, side }) {
        needWallet(); const pid = await pool.positionId(roundId, side); const bal = await pool.balanceOf(account, pid);
        if (bal === 0n) throw new Error("Nothing to claim.");
        const rd = await pool.round(roundId);
        if (Number(rd.state) === 1 && Number(rd.outcome) !== 2 && Number(rd.outcome) !== side) return "That side lost; nothing to claim.";
        const before = await usdc.balanceOf(account); await run(() => pool.redeem(roundId, side, bal));
        const got = fromU((await usdc.balanceOf(account)) - before); return got > 0 ? `Claimed ${got.toFixed(2)} USDC.` : "That side lost; nothing to claim.";
      },
      async launchMeme({ market, side, name, symbol, image }) {
        needWallet(); const rc = await run(() => factory.launch(marketHash(market), side, name.trim(), symbol.trim().toUpperCase(), image || ""));
        let memeId = null; for (const l of rc.logs) { try { const p = factory.interface.parseLog(l); if (p && p.name === "MemeLaunched") memeId = Number(p.args.memeId); } catch (_) {} }
        return { memeId, msg: `Launched ${name}. Its token trades on the curve now.` };
      },
      async _curve(memeId) { const m = await pool.memes(memeId); return curveAt(m.curve); },
      async quoteBuy(memeId, budget) { const c = await this._curve(memeId); const q = await c.quoteBuy(U(budget)); const tokens = fromT(q.tokens), spent = fromU(q.spent);
        return { tokens, spent, fee: fromU(q.fee), avg: tokens ? spent / tokens : 0 }; },
      async quoteSell(memeId, tokens) { const c = await this._curve(memeId); const q = await c.quoteSell(toT(tokens)); return { received: fromU(q.received), fee: fromU(q.fee) }; },
      async curveBuy({ memeId, budget }) {
        needWallet(); const c = await this._curve(memeId); const q = await c.quoteBuy(U(budget));
        if (q.tokens === 0n) throw new Error("Amount too small, or the curve is full.");
        await ensureAllowance(await c.getAddress(), U(budget));
        const min = (q.tokens * 99n) / 100n; await run(() => c.buy(U(budget), min)); return `Bought ${Math.round(fromT(q.tokens)).toLocaleString()} ${await c.symbol()}.`;
      },
      async curveSell({ memeId, tokens }) {
        needWallet(); const c = await this._curve(memeId); const t = toT(tokens); const q = await c.quoteSell(t);
        const bal = await c.balanceOf(account); const amt = t > bal ? bal : t;
        await run(() => c.sell(amt, (q.received * 99n) / 100n)); return `Sold for ${fromU(q.received).toFixed(2)} USDC.`;
      },
      async claimCreatorFees(memeId) { needWallet(); const c = await this._curve(memeId); if ((await c.creatorFees()) === 0n) throw new Error("Nothing to claim yet."); await run(() => c.claimCreatorFees()); return "Trade fees claimed."; },
      async claimCreatorReward({ roundId, memeId }) { needWallet(); await run(() => pool.claimCreator(roundId, memeId)); return "Creator reward claimed."; },
      async rebate() { return { up: 0, down: 0 }; },
    };
  }
  const api = { create, ABI, explain, marketHash, builderSuffix };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.GridLive = api;
})(typeof window !== "undefined" ? window : globalThis);
