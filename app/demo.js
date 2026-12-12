// Demo backend: a self-contained simulation with the same interface as the live adapter.
// It follows the contract rules (lock, withdraw, Offer Board, curve) but nothing here is onchain.
(function (root) {
  const G = root.GridCommon || require("./common.js");
  const H = 3600;

  function create() {
    let skew = 0;
    const now = () => Math.floor(Date.now() / 1000) + skew;
    const me = "0xDe70…4A1d";
    const st = { connected: false, usdc: 0, rounds: [], memes: [], offers: [], holdings: {}, staked: {}, memeOf: {}, memeBal: {}, pts: [0, 0], nextRound: 1, nextOffer: 1 };
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

    function newRound(marketId, lock, extra = {}) {
      const r = { id: st.nextRound++, market: marketId, lock, tradeStop: lock + 23 * H + 55 * 60, close: lock + 24 * H + 5 * 60, state: 0, outcome: null,
        pool: [50 + Math.round(rnd() * 700), 50 + Math.round(rnd() * 700)], seed: 50, ...extra };
      st.rounds.push(r);
      return r;
    }
    // seed the world
    G.MARKETS.forEach((m, i) => newRound(m.id, now() + (1 + ((i * 5) % 11)) * H));
    ["nvda", "tsla", "nikkei-225"].forEach((id, i) => {
      const r = newRound(id, now() - 7 * H, { pool: [320 + i * 90, 210 + i * 40] });
      r.tradeStop = now() + (14 + i) * H; r.close = r.tradeStop + 5 * 60;
    });
    const settled = newRound("coin", now() - 30 * H, { state: 1, outcome: G.DOWN, pool: [410, 560] });
    settled.tradeStop = now() - 6 * H; settled.close = settled.tradeStop + 300;
    const settled2 = newRound("aapl", now() - 31 * H, { state: 1, outcome: G.UP, pool: [620, 380] });
    settled2.tradeStop = now() - 7 * H; settled2.close = settled2.tradeStop + 300;
    const mk = (name, symbol, market, side, sold, creator, burned = 0) => {
      st.memes.push({ id: st.memes.length + 1, name, symbol, market, side, creator, sold, burned, reserve: G.curveCost(sold), hidden: false, creatorFees: 0, backers: {}, stake: {} });
    };
    mk("Tesla Bulls", "TBULL", "tsla", 0, 71000, "0x9aB2…77c1", 1200);
    mk("Nvidia Diamond Hands", "DIAMOND", "nvda", 0, 124000, "0x6c0D…a2e8", 5400);
    mk("Coin Flip Bears", "FLIP", "coin", 1, 33100, "0x2e77…c4B9");
    mk("Apple Core", "CORE", "aapl", 0, 18500, "0x41fE…09d3");
    mk("Strategy Maxis", "MAXI", "mstr", 0, 9200, "0xB3a1…5f20");
    mk("Nikkei Bulls", "NBULL", "nikkei-225", 0, 15600, "0x78Ab…3d02");
    mk("Brent Bears", "BEAR", "brent", 1, 4100, "0xD0c9…1e66");
    const openOf = (mkt) => st.rounds.filter((r) => r.market === mkt && r.state === 0 && r.lock > now())[0];
    st.memes.forEach((m, i) => { const r = openOf(m.market); if (r) { m.backers[r.id] = 3 + ((i * 7) % 19); m.stake[r.id] = 40 + i * 31; } });
    const lockedIds = st.rounds.filter((r) => r.state === 0 && r.lock < now()).map((r) => r.id);
    st.offers.push(
      { id: st.nextOffer++, roundId: lockedIds[0], side: 0, seller: "0x9aB2…77c1", units: 60, price: 1.32, expiry: now() + 9 * H, active: true },
      { id: st.nextOffer++, roundId: lockedIds[0], side: 1, seller: "0x4cF0…be19", units: 25, price: 1.85, expiry: now() + 12 * H, active: true },
      { id: st.nextOffer++, roundId: lockedIds[1], side: 0, seller: "0xA17d…2c40", units: 110, price: 1.48, expiry: now() + 6 * H, active: true });

    function ensureRounds() {
      G.MARKETS.forEach((m) => {
        if (!st.rounds.some((r) => r.market === m.id && r.state === 0 && r.lock > now())) {
          const latest = Math.max(...st.rounds.filter((r) => r.market === m.id).map((r) => r.close));
          newRound(m.id, Math.max(latest - 300, now() + 3 * H));
        }
      });
    }
    const round = (id) => { const r = st.rounds.find((x) => x.id === id); if (!r) throw new Error("Unknown round"); return r; };
    const meme = (id) => { const m = st.memes.find((x) => x.id === id); if (!m) throw new Error("Unknown meme"); return m; };
    const hold = (rid, side) => st.holdings[`${rid}:${side}`] || 0;
    const setHold = (rid, side, v) => { st.holdings[`${rid}:${side}`] = Math.max(0, v); };
    const need = (c, msg) => { if (!c) throw new Error(msg); };
    const needWallet = () => need(st.connected, "Connect a wallet first.");
    const spend = (n) => { need(st.usdc + 1e-9 >= n, "Not enough USDC. Use the test USDC button in Portfolio."); st.usdc -= n; };

    return {
      mode: "demo",
      async init() { return { account: st.connected ? me : null }; },
      async connect() { st.connected = true; if (!st.usdc) st.usdc = 1000;
        // a small starting portfolio so every screen has something real to show
        if (!st.seeded) { st.seeded = true;
          const nk = st.rounds.find((r) => r.market === "nvda" && r.lock < now() && r.state === 0);
          if (nk) { setHold(nk.id, 0, 40); st.staked[`${nk.id}:0`] = 40; }
          setHold(settled.id, 1, 25); st.staked[`${settled.id}:1`] = 25;
          st.memeBal[1] = 9000; st.memeBal[3] = 2500; }
        return { account: me }; },
      async faucet() { needWallet(); st.usdc += 1000; return "1,000 test USDC added."; },
      async snapshot() {
        ensureRounds();
        const t = now();
        return {
          now: t, account: st.connected ? me : null, usdc: st.usdc, eligible: true, mode: "demo",
          rounds: st.rounds.map((r) => ({ ...r, pool: [...r.pool], mine: [hold(r.id, 0), hold(r.id, 1)], staked: [st.staked[`${r.id}:0`] || 0, st.staked[`${r.id}:1`] || 0], memeOf: [st.memeOf[`${r.id}:0`] || 0, st.memeOf[`${r.id}:1`] || 0] })),
          memes: st.memes.map((m) => {
            const o = openOf(m.market);
            return { id: m.id, name: m.name, symbol: m.symbol, market: m.market, side: m.side, creator: m.creator, mineCreated: m.creator === me,
              price: G.curvePrice(m.sold), sold: m.sold, burned: m.burned, reserve: m.reserve, supply: m.sold - m.burned,
              mine: st.memeBal[m.id] || 0, backers: o ? m.backers[o.id] || 0 : 0, stake: o ? m.stake[o.id] || 0 : 0, creatorFees: m.creatorFees, hidden: m.hidden };
          }),
          offers: st.offers.filter((o) => o.active && o.expiry > t && o.units > 0).map((o) => ({ ...o, mine: o.seller === me })),
        };
      },
      async stake({ roundId, side, amount, memeId }) {
        needWallet(); const r = round(roundId);
        need(now() < r.lock, "Entries for this round are locked."); need(amount >= 1, "Minimum stake is 1 USDC.");
        const prior = st.staked[`${r.id}:${side}`] || 0; if (prior > 0) need((st.memeOf[`${r.id}:${side}`] || 0) === (memeId || 0), "Your stake on this side is tied to its first meme."); else st.memeOf[`${r.id}:${side}`] = memeId || 0;
        spend(amount); r.pool[side] += amount; setHold(r.id, side, hold(r.id, side) + amount);
        st.staked[`${r.id}:${side}`] = (st.staked[`${r.id}:${side}`] || 0) + amount;
        if (memeId) { const m = meme(memeId); m.backers[r.id] = (m.backers[r.id] || 0) + 1; m.stake[r.id] = (m.stake[r.id] || 0) + amount; }
        return `Staked ${amount} USDC on ${side === 0 ? "UP" : "DOWN"}.`;
      },
      async withdraw({ roundId, side, amount }) {
        needWallet(); const r = round(roundId);
        need(now() < r.lock, "Withdrawals close at lock; use the Offer Board to sell."); need(amount <= (st.staked[`${r.id}:${side}`] || 0) + 1e-9, "More than you staked.");
        r.pool[side] -= amount; setHold(r.id, side, hold(r.id, side) - amount); st.staked[`${r.id}:${side}`] -= amount; st.usdc += amount;
        return `Withdrew ${amount} USDC.`;
      },
      async listOffer({ roundId, side, units, price, hours }) {
        needWallet(); const r = round(roundId); const t = now();
        need(t >= r.lock && t < r.tradeStop, "Selling opens at lock and closes 5 minutes before the settling price."); need(units > 0 && units <= hold(r.id, side), "You do not hold that many tokens.");
        need(price > 0, "Set a price.");
        st.offers.push({ id: st.nextOffer++, roundId, side, seller: me, units, price, expiry: Math.min(t + hours * H, r.tradeStop), active: true });
        return "Offer listed.";
      },
      async buyOffer({ offerId, units, maxCost }) {
        needWallet(); const o = st.offers.find((x) => x.id === offerId); need(o && o.active, "Offer is gone.");
        need(units > 0 && units <= o.units + 1e-9, "Not that many on offer."); const cost = Math.ceil(units * o.price * 1e6) / 1e6;
        need(cost <= maxCost + 1e-9, "Price moved. Review and try again."); spend(cost);
        o.units -= units; if (o.units <= 1e-9) o.active = false;
        setHold(o.roundId, o.side, hold(o.roundId, o.side) + units);
        return `Bought ${units} tokens for ${cost.toFixed(2)} USDC.`;
      },
      async cancelOffer(id) { const o = st.offers.find((x) => x.id === id); need(o && o.seller === me, "Not your offer."); o.active = false; return "Offer cancelled."; },
      async redeem({ roundId, side }) {
        needWallet(); const r = round(roundId); need(r.state !== 0, "Not settled yet.");
        const units = hold(r.id, side); need(units > 0, "Nothing to claim."); const v = G.tokenValue(r, side) * units;
        setHold(r.id, side, 0); st.usdc += v; if (v > 0 && r.state === 1 && r.outcome !== 2) st.pts[side] += units;
        return v > 0 ? `Claimed ${v.toFixed(2)} USDC.` : "That side lost; nothing to claim.";
      },
      async launchMeme({ market, side, name, symbol }) {
        needWallet(); need(name.length >= 1 && name.length <= 40, "Name must be 1 to 40 characters."); need(/^[A-Za-z0-9]{1,10}$/.test(symbol), "Symbol: 1 to 10 letters or digits.");
        st.memes.push({ id: st.memes.length + 1, name, symbol: symbol.toUpperCase(), market, side, creator: me, sold: 0, burned: 0, reserve: 0, hidden: false, creatorFees: 0, backers: {}, stake: {} });
        return { memeId: st.memes.length, msg: `Launched ${name}. Its token trades on the curve now.` };
      },
      async quoteBuy(memeId, budget) { const m = meme(memeId); const q = G.curveBuyQuote(m.sold, budget); return { ...q, avg: q.tokens ? q.spent / q.tokens : 0 }; },
      async quoteSell(memeId, tokens) { const m = meme(memeId); return G.curveSellQuote(m.sold, tokens); },
      async curveBuy({ memeId, budget }) {
        needWallet(); const m = meme(memeId); const q = G.curveBuyQuote(m.sold, budget); need(q.tokens > 0, "Amount too small, or the curve is full.");
        spend(q.spent + q.fee); m.sold += q.tokens; m.reserve += q.spent; m.creatorFees += q.fee / 2; st.memeBal[m.id] = (st.memeBal[m.id] || 0) + q.tokens;
        return `Bought ${Math.round(q.tokens).toLocaleString()} ${m.symbol}.`;
      },
      async curveSell({ memeId, tokens }) {
        needWallet(); const m = meme(memeId); need(tokens > 0 && tokens <= (st.memeBal[m.id] || 0) + 1e-9, "You do not hold that many.");
        const q = G.curveSellQuote(m.sold, tokens); m.sold -= tokens; m.reserve -= q.received + q.fee; m.creatorFees += q.fee / 2; st.memeBal[m.id] -= tokens; st.usdc += q.received;
        return `Sold for ${q.received.toFixed(2)} USDC.`;
      },
      async claimCreatorFees(memeId) { const m = meme(memeId); need(m.creator === me, "Only the creator can claim."); need(m.creatorFees > 0, "Nothing to claim yet."); st.usdc += m.creatorFees; const n = m.creatorFees; m.creatorFees = 0; return `Claimed ${n.toFixed(2)} USDC in trade fees.`; },
      async claimCreatorReward() { throw new Error("Creator round rewards need at least 3 other backers in a settled round. None to claim yet."); },
      async rebate() { return { up: st.pts[0], down: st.pts[1] }; },
      // demo-only controls
      demo: {
        jump(kind) {
          const t = now();
          if (kind === "lock") { const open = st.rounds.filter((r) => r.state === 0 && r.lock > t).sort((a, b) => a.lock - b.lock)[0]; if (open) skew += open.lock - t + 5; }
          if (kind === "settle") {
            const locked = st.rounds.filter((r) => r.state === 0);
            const to = Math.max(t, ...locked.filter((r) => r.lock <= t + 0).map((r) => r.close));
            skew += Math.max(0, to - t) + 5;
            st.rounds.filter((r) => r.state === 0 && r.close <= now()).forEach((r) => { const x = rnd(); r.state = 1; r.outcome = x < 0.48 ? 0 : x < 0.96 ? 1 : 2; });
          }
        },
      },
    };
  }
  const api = { create };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.GridDemo = api;
})(typeof window !== "undefined" ? window : globalThis);
