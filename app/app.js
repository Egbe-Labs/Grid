(function () {
  const G = window.GridCommon;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = { get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (_) { return d; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (_) {} } };

  const S = { view: "markets", snap: null, t0: 0, region: "Stocks", memeSort: "backers", mode: store.get("grid.mode", "demo"), cfg: {}, sheet: null, toastTimer: null, busy: false, lastPhaseKey: "" };
  // Defaults: the Base Sepolia deployment, so a visitor can switch to Testnet without pasting addresses. A saved Config overrides them.
  const DEFAULT_CFG = { pool: "0xFc53F0e6D3755a4Ca79aB0870E3d6f26B07f25bd", board: "0x28ce3736aC63ED44841285066FbE20018025cf1D", factory: "0xBd71C453C5b5a9E15411B29d2498DA119cEC2033", usdc: "0xDCa2131155578fcaFd85c89C7524c9Df96214bED", builderCode: "bc_ua4wt0vl" };
  try { S.cfg = Object.assign({}, DEFAULT_CFG, JSON.parse(store.get("grid.cfg", "{}")) || {}); } catch (_) { S.cfg = Object.assign({}, DEFAULT_CFG); }
  const demo = window.GridDemo.create();
  let B = demo;

  // ---------- formatting ----------
  const nowS = () => (S.snap ? S.snap.now + (Date.now() - S.t0) / 1000 : Math.floor(Date.now() / 1000));
  const usd = (n, d = 2) => Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
  const compact = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(Math.round(n)));
  const price4 = (n) => (n < 0.01 ? n.toFixed(5) : n.toFixed(4));
  const short = (a) => (a && a.length > 14 && a.startsWith("0x") && !a.includes("…") ? a.slice(0, 6) + "…" + a.slice(-4) : a || "");
  const times = (m) => m.toFixed(2) + "×";
  const mkt = (id) => G.marketById(id) || { id, name: id, region: "", close: "" };
  const sideName = (s) => (s === 0 ? "UP" : "DOWN");
  function fmtTime(ts) {
    const d = new Date(ts * 1000), n = new Date(nowS() * 1000);
    const same = d.toDateString() === n.toDateString();
    const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return same ? `today ${t}` : `${d.toLocaleDateString([], { weekday: "short" })} ${t}`;
  }
  function dur(sec) {
    sec = Math.max(0, Math.floor(sec));
    const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (d) return `${d}d ${h}h`; if (h) return `${h}h ${String(m).padStart(2, "0")}m`; if (m) return `${m}m ${String(s).padStart(2, "0")}s`; return `${s}s`;
  }
  const cd = (ts, pre = "", post = "") => `<span data-cd="${ts}" data-pre="${esc(pre)}" data-post="${esc(post)}">${esc(pre)}${dur(ts - nowS())}${esc(post)}</span>`;
  function hue(str) { let h = 0; for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
  const avatar = (sym, size = 44) => { const h = hue(sym); return `<div class="av" style="width:${size}px;height:${size}px;background:linear-gradient(135deg,hsl(${h} 70% 48%),hsl(${(h + 50) % 360} 70% 38%))" aria-hidden="true">${esc(sym.slice(0, 2).toUpperCase())}</div>`; };

  // ---------- derived data ----------
  const rounds = () => (S.snap ? S.snap.rounds : []);
  const roundById = (id) => rounds().find((r) => r.id === id);
  function marketState(id) {
    const now = nowS(), rs = rounds().filter((r) => r.market === id);
    return {
      open: rs.filter((r) => r.state === 0 && r.lock > now).sort((a, b) => a.lock - b.lock)[0],
      pending: rs.filter((r) => r.state === 0 && r.lock <= now).sort((a, b) => a.close - b.close),
      last: rs.filter((r) => r.state !== 0).sort((a, b) => b.close - a.close)[0],
    };
  }
  const phaseOf = (r) => G.phase(r, nowS());
  const memeById = (id) => (S.snap ? S.snap.memes.find((m) => m.id === id) : null);

  // ---------- backend, wallet, mode ----------
  // The deployed contracts live on Base Sepolia (84532). Switch the wallet there, or add the network, before any call.
  async function ensureBaseSepolia(provider) {
    const want = 84532, hex = "0x14a34";
    if (Number((await provider.getNetwork()).chainId) === want) return;
    try { await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] }); }
    catch (e) {
      if (e && (e.code === 4902 || (e.data && e.data.originalError && e.data.originalError.code === 4902))) {
        await window.ethereum.request({ method: "wallet_addEthereumChain", params: [{ chainId: hex, chainName: "Base Sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://sepolia.base.org"], blockExplorerUrls: ["https://sepolia.basescan.org"] }] });
      } else throw new Error("Switch your wallet to Base Sepolia (chain ID 84532) and try again.");
    }
    if (Number((await new window.ethers.BrowserProvider(window.ethereum).getNetwork()).chainId) !== want) throw new Error("Switch your wallet to Base Sepolia (chain ID 84532) and try again.");
  }
  async function setMode(mode) {
    if (mode === "live") {
      const c = S.cfg;
      if (!(c.pool && c.board && c.factory && c.usdc)) { openSheet({ type: "config" }); return; }
      if (!window.ethereum || !window.ethers) { toast("No wallet found in this view. Open the published page in a browser with a wallet, or keep using the demo.", true); return; }
      try {
        const provider = new window.ethers.BrowserProvider(window.ethereum);
        await provider.send("eth_requestAccounts", []);
        await ensureBaseSepolia(provider);
        const signer = await provider.getSigner();
        B = window.GridLive.create({ signer, provider, addresses: c, builderCode: c.builderCode || "" });
        await B.init();
      } catch (e) { toast(window.GridLive.explain(e).message, true); return; }
    } else { B = demo; }
    S.mode = mode; store.set("grid.mode", mode); await refresh(); render();
  }
  async function connect() {
    try { await B.connect(); await refresh(); render(); toast(S.mode === "demo" ? "Demo wallet connected with 1,000 test USDC." : "Wallet connected."); }
    catch (e) { toast(e.message, true); }
  }
  async function refresh() {
    try { S.snap = await B.snapshot(); S.t0 = Date.now(); S.lastPhaseKey = phaseKey(); }
    catch (e) { toast("Could not load data: " + e.message, true); }
  }
  const phaseKey = () => rounds().map((r) => r.id + phaseOf(r)).join(",");
  async function act(fn, { keepSheet = false, after } = {}) {
    if (S.busy) return; S.busy = true; renderBusy();
    try {
      const out = await fn();
      await refresh();
      if (typeof out === "string") toast(out);
      if (after) after(out);
      if (!keepSheet && !after) closeSheet();
    } catch (e) { toast(e.message || String(e), true); }
    S.busy = false; render(); if (S.sheet) renderSheet();
  }
  function renderBusy() { $$("button.btn").forEach((b) => { if (b.dataset.act) b.disabled = true; }); }
  function needAccount() {
    if (S.snap && S.snap.account) return true;
    toast("Connect a wallet first.", true); return false;
  }

  // ---------- toast ----------
  function toast(msg, err = false) {
    const el = $("#toast"); clearTimeout(S.toastTimer);
    el.innerHTML = `<div class="toast${err ? " err" : ""}">${esc(msg)}</div>`;
    S.toastTimer = setTimeout(() => { el.innerHTML = ""; }, err ? 7000 : 4000);
  }

  // ---------- chrome ----------
  const NAV = [["markets", "Markets"], ["memes", "Memes"], ["board", "Board"], ["me", "Portfolio"]];
  function renderChrome() {
    const nav = NAV.map(([k, l]) => `<a href="#${k}" ${S.view === k ? 'aria-current="page"' : ""}>${l}</a>`).join("");
    $("#nav").innerHTML = nav; $("#tabbar").innerHTML = nav;
    const sn = S.snap, acc = sn && sn.account;
    $("#right").innerHTML = `
      <button class="chip" data-act="mode" title="Switch between the demo and a testnet wallet"><span class="dot ${S.mode === "live" ? "live" : ""}"></span>${S.mode === "live" ? "Testnet" : "Demo"}</button>
      ${acc ? `<span class="chip" title="Test USDC balance"><b class="num">${usd(sn.usdc)}</b> USDC</span><span class="chip mono addr">${esc(short(acc))}</span>` : `<button class="btn primary sm" data-act="connect">Connect wallet</button>`}
      <button class="chip themebtn" data-act="theme" aria-label="Toggle light and dark theme"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 2a6 6 0 0 0 0 12z" fill="currentColor"/></svg></button>`;
    $("#demo").innerHTML = S.mode === "demo" ? `<div class="demo"><span class="lbl">Demo mode</span><button class="btn sm" data-act="jump" data-kind="lock">Jump to next lock</button><button class="btn sm" data-act="jump" data-kind="settle">Close and settle locked rounds</button><span class="note">Everything here is simulated. Nothing is onchain.</span></div>` : "";
  }

  // ---------- views ----------
  function tugHtml(r) {
    const t = r.pool[0] + r.pool[1] || 1, up = (r.pool[0] / t) * 100;
    return `<div class="tug"><div class="bar" role="img" aria-label="UP pool ${usd(r.pool[0], 0)} USDC, DOWN pool ${usd(r.pool[1], 0)} USDC"><i class="u" style="width:${up}%"></i><i class="d" style="width:${100 - up}%"></i></div>
      <div class="vals num"><span class="u">▲ ${usd(r.pool[0], 0)}</span><span class="d">${usd(r.pool[1], 0)} ▼</span></div></div>`;
  }
  function statusPill(r) {
    const p = phaseOf(r);
    if (p === "open") return `<span class="pill open">${cd(r.lock, "Locks in ")}</span>`;
    if (p === "locked") return `<span class="pill warn">Locked · ${cd(r.close, "result in ")}</span>`;
    if (p === "awaiting") return `<span class="pill warn">Awaiting result</span>`;
    if (p === "final") return `<span class="pill ${r.outcome === 0 ? "up" : "down"}">${sideName(r.outcome)} won</span>`;
    if (p === "flat") return `<span class="pill">Flat · refunded</span>`;
    return `<span class="pill">Void · refunded</span>`;
  }
  function marketCard(m) {
    const ms = marketState(m.id), r = ms.open;
    let body, foot = "";
    if (r) {
      const mUp = G.winMultiple([r.pool[0] + 10, r.pool[1]], 0), mDn = G.winMultiple([r.pool[0], r.pool[1] + 10], 1);
      const mine = r.mine[0] + r.mine[1];
      body = `${tugHtml(r)}
        <div class="acts"><button class="btn up" data-act="stake" data-round="${r.id}" data-side="0">UP <span class="num">${times(mUp)}</span></button><button class="btn down" data-act="stake" data-round="${r.id}" data-side="1">DOWN <span class="num">${times(mDn)}</span></button></div>`;
      foot = `<span>Settles on the ${m.ticker ? "US close, 16:00 New York" : esc(m.close) + " close"}</span>${mine ? `<span class="mine">You have ${usd(mine, 0)} in</span>` : ""}`;
    } else body = `<div class="empty" style="margin-top:14px">The next round opens right after the current one locks.</div>`;
    const p = ms.pending[0];
    const sec = p ? `<div class="foot"><span>Previous round: ${statusPill(p).replace('class="pill', 'class="pill')} </span><a href="#board" class="mine" style="text-decoration:none">${S.snap.offers.filter((o) => ms.pending.some((x) => x.id === o.roundId)).length} on the Board</a></div>`
      : ms.last ? `<div class="foot"><span>Last result</span>${statusPill(ms.last)}</div>` : "";
    return `<article class="card mk"><header><div><h3>${esc(m.name)}</h3><div class="sub">${m.ticker ? `<span class="mono">$${esc(m.ticker)}</span> · ${esc(m.close.split(" ")[0])} close` : `${esc(m.region)} · ${esc(m.close)}`}</div></div>${r ? statusPill(r) : ""}</header>${body}${foot ? `<div class="foot">${foot}</div>` : ""}${sec}</article>`;
  }
  function viewMarkets() {
    const seen = store.get("grid.howto", "") === "1";
    const how = seen ? "" : `<div class="howto-head"><span class="lbl">How Grid works</span><button class="btn sm" data-act="hidehow">Got it</button></div>
      <div class="howto"><div><b>1. Pick a close</b>Choose UP or DOWN for tomorrow's close. Everyone on the same market shares one pool.</div>
      <div><b>2. Join a stock crew</b>Back a meme like Tesla Bulls to stake with a community. Launching a meme is free, and its token trades on a fixed curve.</div>
      <div><b>3. Exit early</b>Withdraw until lock. After lock, sell your position to other players on the Board.</div></div>`;
    const list = G.MARKETS.filter((m) => S.region === "All" || m.region === S.region);
    return `<div class="pagehead"><div><h1>Markets</h1><p>Call tomorrow\'s close on a stock, index or commodity. One round per market. Entries lock 5 minutes before the previous close, so nobody has seen the move they are calling.</p></div></div>
      ${how}
      <div class="chips" role="group" aria-label="Filter by region" style="margin-bottom:14px">${["All", ...G.REGIONS].map((r) => `<button class="fchip" aria-pressed="${S.region === r}" data-act="region" data-region="${esc(r)}">${esc(r)}</button>`).join("")}</div>
      ${S.region === "Stocks" ? `<p class="note" style="margin:0 0 12px">Stock rounds settle on the official US closing price of the stock. Grid does not trade shares and is not affiliated with these companies. Nothing here is investment advice.</p>` : ""}
      <div class="grid">${list.map(marketCard).join("")}</div>`;
  }

  function memeRow(m) {
    const k = mkt(m.market);
    return `<div class="row">${avatar(m.symbol)}<div class="main"><b>${esc(m.name)} <span class="sub mono">$${esc(m.symbol)}</span></b>
      <div class="sub">${esc(k.name)} · <span class="${m.side === 0 ? "pill up" : "pill down"}" style="padding:1px 7px">${sideName(m.side)}</span> · ${m.backers} backer${m.backers === 1 ? "" : "s"} this round</div></div>
      <div class="end"><div><div class="num">${price4(m.price)} USDC</div><div class="sub num">${usd(m.price * m.supply, 0)} USDC cap</div></div>
      <button class="btn sm" data-act="meme" data-id="${m.id}">Trade</button><button class="btn sm ${m.side === 0 ? "up" : "down"}" data-act="backmeme" data-id="${m.id}">Back</button></div></div>`;
  }
  function viewMemes() {
    const ms = [...S.snap.memes].filter((m) => !m.hidden);
    const sorts = { backers: (a, b) => b.backers - a.backers || b.stake - a.stake, new: (a, b) => b.id - a.id, price: (a, b) => b.price - a.price, cap: (a, b) => b.price * b.supply - a.price * a.supply };
    ms.sort(sorts[S.memeSort]);
    return `<div class="pagehead"><div><h1>Memes</h1><p>A meme is a crew with a side. Back it to stake with them, or trade its token on a fixed curve. Tokens never change a round's result.</p></div><button class="btn primary" data-act="launch">Launch a meme</button></div>
      <div class="chips" role="group" aria-label="Sort memes" style="margin-bottom:14px">${[["backers", "Most backers"], ["new", "Newest"], ["price", "Price"], ["cap", "Market cap"]].map(([k, l]) => `<button class="fchip" aria-pressed="${S.memeSort === k}" data-act="sort" data-sort="${k}">${l}</button>`).join("")}</div>
      <div class="list">${ms.length ? ms.map(memeRow).join("") : `<div class="empty">No memes yet. Launch the first one: it is free.</div>`}</div>
      <p class="note" style="margin-top:14px">Meme tokens are speculative and most will likely end near zero. Buying one is separate from staking in a round.</p>`;
  }

  function offerRow(o) {
    const r = roundById(o.roundId); if (!r) return "";
    const k = mkt(r.market), win = G.winMultiple(r.pool, o.side), implied = Math.min(99, Math.round((o.price / win) * 100));
    return `<div class="row"><div class="av" style="background:${o.side === 0 ? "var(--up)" : "var(--down)"}" aria-hidden="true">${o.side === 0 ? "▲" : "▼"}</div>
      <div class="main"><b>${esc(k.name)} · ${sideName(o.side)}</b><div class="sub">${usd(o.units, 2)} tokens · seller ${esc(short(o.seller))} · ${cd(o.expiry, "offer ends in ")}</div>
      <div class="sub">Pays <span class="num">${times(win)}</span> per token if ${sideName(o.side)} wins. Priced like a <b>${implied}%</b> chance.</div></div>
      <div class="end"><div><div class="num"><b>${usd(o.price, 3)}</b> USDC</div><div class="sub">per token</div></div>
      ${o.mine ? `<button class="btn sm" data-act="cancel" data-id="${o.id}">Cancel</button>` : `<button class="btn sm primary" data-act="buyoffer" data-id="${o.id}">Buy</button>`}</div></div>`;
  }
  function viewBoard() {
    const sn = S.snap, now = nowS();
    const sellable = [];
    rounds().forEach((r) => { if (r.lock <= now && now < r.tradeStop && r.state === 0) [0, 1].forEach((s) => { if (r.mine[s] > 0) sellable.push({ r, s }); }); });
    const offers = sn.offers.slice().sort((a, b) => a.expiry - b.expiry);
    return `<div class="pagehead"><div><h1>Offer Board</h1><p>After lock, positions can only change hands here. Sellers set the price. Selling stops 5 minutes before the settling price is set.</p></div></div>
      <div class="section" style="margin-top:0"><h2>Sell a position</h2>${sellable.length ? `<div class="list">${sellable.map(({ r, s }) => `<div class="row"><div class="av" style="background:${s === 0 ? "var(--up)" : "var(--down)"}" aria-hidden="true">${s === 0 ? "▲" : "▼"}</div><div class="main"><b>${esc(mkt(r.market).name)} · ${sideName(s)}</b><div class="sub num">${usd(r.mine[s], 2)} tokens · ${cd(r.tradeStop, "selling ends in ")}</div></div><div class="end"><button class="btn sm primary" data-act="sell" data-round="${r.id}" data-side="${s}">List for sale</button></div></div>`).join("")}</div>`
        : `<div class="empty">${sn.account ? "You hold nothing that can be sold right now. Positions become sellable once their round locks." : "Connect a wallet to see positions you can sell."}</div>`}</div>
      <div class="section"><h2>Open offers <span class="sub">${offers.length}</span></h2>${offers.length ? `<div class="list">${offers.map(offerRow).join("")}</div>` : `<div class="empty">No offers right now.</div>`}</div>
      <p class="note" style="margin-top:14px">The Board takes 1% of the sale price from the seller. Buyers pay the listed price only.</p>`;
  }

  function positionRows() {
    const out = [];
    rounds().forEach((r) => [0, 1].forEach((s) => { if (r.mine[s] > 0) out.push({ r, s, units: r.mine[s] }); }));
    return out.sort((a, b) => b.r.close - a.r.close);
  }
  function posRow({ r, s, units }) {
    const p = phaseOf(r), v = G.tokenValue(r, s), k = mkt(r.market);
    let status, action = "";
    if (p === "open") { status = `<span class="pill open">Open · ${cd(r.lock, "locks in ")}</span>`; action = `<button class="btn sm" data-act="stake" data-round="${r.id}" data-side="${s}">Manage</button>`; }
    else if (p === "locked") { status = `<span class="pill warn">Locked</span>`; action = r.tradeStop > nowS() ? `<button class="btn sm" data-act="sell" data-round="${r.id}" data-side="${s}">Sell</button>` : ""; }
    else if (p === "awaiting") status = `<span class="pill warn">Awaiting result</span>`;
    else if (v > 0) { status = `<span class="pill up">${p === "final" ? "Won" : "Refund"}</span>`; action = `<button class="btn sm solid-up" data-act="redeem" data-round="${r.id}" data-side="${s}">Claim ${usd(units * v)}</button>`; }
    else status = `<span class="pill down">Lost</span>`;
    return `<div class="row"><div class="av" style="background:${s === 0 ? "var(--up)" : "var(--down)"}" aria-hidden="true">${s === 0 ? "▲" : "▼"}</div><div class="main"><b>${esc(k.name)} · ${sideName(s)}</b><div class="sub num">${usd(units, 2)} tokens · round #${r.id}</div></div><div class="end">${status}${action}</div></div>`;
  }
  function viewMe() {
    const sn = S.snap;
    if (!sn.account) return `<div class="pagehead"><div><h1>Portfolio</h1></div></div><div class="empty"><p>Connect a wallet to see your positions, meme tokens and earnings.</p><button class="btn primary" data-act="connect">Connect wallet</button></div>`;
    const pos = positionRows(), held = sn.memes.filter((m) => m.mine > 0), made = sn.memes.filter((m) => m.mineCreated);
    const openVal = pos.filter(({ r }) => r.state === 0).reduce((a, { units }) => a + units, 0);
    const claimable = pos.filter(({ r }) => r.state !== 0).reduce((a, { r, s, units }) => a + units * (G.tokenValue(r, s) || 0), 0);
    const worth = (m) => G.curveSellQuote(m.sold, m.mine).received;
    const memeVal = held.reduce((a, m) => a + worth(m), 0);
    return `<div class="pagehead"><div><h1>Portfolio</h1><p class="mono">${esc(short(sn.account))}</p></div>${S.mode === "demo" || S.cfg.faucet !== "0" ? `<button class="btn" data-act="faucet">Get test USDC</button>` : ""}</div>
      ${!sn.eligible ? `<div class="warnbox" style="margin-bottom:14px">This wallet is not eligible to use Grid, so staking and trading will fail.</div>` : ""}
      <div class="stats"><div class="stat"><span class="lbl">Wallet</span><span class="v">${usd(sn.usdc)} USDC</span></div><div class="stat"><span class="lbl">In open rounds</span><span class="v">${usd(openVal)} USDC</span></div>
        <div class="stat"><span class="lbl">Ready to claim</span><span class="v">${usd(claimable)} USDC</span></div><div class="stat"><span class="lbl">Meme tokens</span><span class="v">≈ ${usd(memeVal)} USDC</span></div></div>
      <div class="section"><h2>Positions</h2>${pos.length ? `<div class="list">${pos.map(posRow).join("")}</div>` : `<div class="empty">No positions yet. Pick a market and stake on UP or DOWN.</div>`}</div>
      <div class="section"><h2>Meme tokens</h2>${held.length ? `<div class="list">${held.map((m) => `<div class="row">${avatar(m.symbol)}<div class="main"><b>${esc(m.name)} <span class="sub mono">$${esc(m.symbol)}</span></b><div class="sub num">${compact(m.mine)} tokens · sells for ≈ ${usd(worth(m))} USDC</div></div><div class="end"><button class="btn sm" data-act="meme" data-id="${m.id}">Trade</button></div></div>`).join("")}</div>` : `<div class="empty">No meme tokens held.</div>`}</div>
      <div class="section"><h2>Memes you launched</h2>${made.length ? `<div class="list">${made.map((m) => `<div class="row">${avatar(m.symbol)}<div class="main"><b>${esc(m.name)}</b><div class="sub">${m.backers} backers this round · ${usd(m.creatorFees)} USDC trade fees waiting</div></div><div class="end"><button class="btn sm" data-act="meme" data-id="${m.id}">Open</button></div></div>`).join("")}</div>` : `<div class="empty">Launch a meme to earn trade fees and a share of round fees when at least 3 other players back it.</div>`}</div>
      <div class="section"><h2>Team points</h2><p class="note">You earn one $UP or $DOWN point per USDC staked on that side in a settled round. Points are recorded during the pilot and cannot be traded or paid out yet.</p></div>`;
  }

  // ---------- sheets ----------
  function openSheet(s) { S.sheet = s; renderSheet(); }
  function closeSheet() { S.sheet = null; $("#layer").innerHTML = ""; }
  function sheetShell(title, sub, body) {
    return `<div class="scrim" data-act="close"></div><section class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="sh"><div><h2 style="font-size:21px">${esc(title)}</h2>${sub ? `<div class="sub">${sub}</div>` : ""}</div><button class="xbtn" data-act="close" aria-label="Close">×</button></div><div class="sb">${body}</div></section>`;
  }
  function renderSheet() {
    const s = S.sheet; if (!s) return;
    const fn = { stake: sheetStake, meme: sheetMeme, launch: sheetLaunch, sell: sheetSell, buyoffer: sheetBuy, config: sheetConfig }[s.type];
    const html = fn(s); if (!html) return closeSheet();
    $("#layer").innerHTML = html; bindSheet(s);
  }

  function sheetStake(s) {
    const r = roundById(s.round); if (!r) return null;
    const k = mkt(r.market), side = s.side, now = nowS(), open = r.state === 0 && now < r.lock;
    const memes = S.snap.memes.filter((m) => m.market === r.market && m.side === side && !m.hidden);
    const fixed = r.staked[side] > 0 ? r.memeOf && r.memeOf[side] : null;
    const memeId = fixed != null ? fixed : s.meme || 0;
    const amt = s.amount != null ? s.amount : 25;
    const sel = `<option value="0" ${memeId === 0 ? "selected" : ""}>No meme</option>` + memes.map((m) => `<option value="${m.id}" ${memeId === m.id ? "selected" : ""}>${esc(m.name)} · ${m.backers} backers</option>`).join("");
    const mine = [0, 1].filter((x) => r.staked[x] > 0).map((x) => `<div class="row" style="grid-template-columns:1fr auto"><div class="main"><b>${sideName(x)} · <span class="num">${usd(r.staked[x])}</span> USDC staked</b><div class="sub">${r.mine[x] !== r.staked[x] ? `${usd(r.mine[x])} tokens held now` : "Withdraw any time before lock"}</div></div>
      <div class="end"><input class="input num" style="width:90px" id="wd${x}" type="number" min="1" step="1" value="${Math.floor(r.staked[x])}" aria-label="Withdraw amount ${sideName(x)}"><button class="btn sm" data-act="withdraw" data-round="${r.id}" data-side="${x}" ${open ? "" : "disabled"}>Withdraw</button></div></div>`).join("");
    const both = r.staked[1 - side] > 0 ? `<div class="warnbox">You already hold ${sideName(1 - side)} in this round. Holding both sides guarantees losing the fee.</div>` : "";
    const body = `
      <div class="stats" style="margin:0"><div class="stat"><span class="lbl">Locks</span><span class="v">${fmtTime(r.lock)}</span></div><div class="stat"><span class="lbl">Result</span><span class="v">${fmtTime(r.close)}</span></div><div class="stat"><span class="lbl">Round</span><span class="v">#${r.id}</span></div></div>
      ${tugHtml(r)}
      ${open ? `<div class="seg" role="group" aria-label="Side"><button class="sup" aria-pressed="${side === 0}" data-act="sheetside" data-side="0">UP</button><button class="sdn" aria-pressed="${side === 1}" data-act="sheetside" data-side="1">DOWN</button></div>
      <div class="field"><label for="amt">Stake (USDC)</label><input class="input num" id="amt" type="number" min="1" step="1" value="${amt}" inputmode="decimal">
        <div class="chips">${[5, 10, 25, 100].map((v) => `<button class="fchip" data-act="preset" data-v="${v}">${v}</button>`).join("")}${S.snap.account ? `<button class="fchip" data-act="preset" data-v="${Math.floor(S.snap.usdc)}">Max</button>` : ""}</div></div>
      <div class="field"><label for="memesel">Back a meme</label><select class="input" id="memesel" ${fixed != null ? "disabled" : ""}>${sel}</select>${fixed != null ? `<span class="note">Your stake on this side is tied to its first meme.</span>` : `<span class="note">Optional. The creator earns a share of the fee when 3 other players back the meme.</span>`}</div>
      <div id="est" class="estimate"></div>${both}
      <button class="btn block ${side === 0 ? "solid-up" : "solid-down"}" id="go" data-act="dostake">Stake on ${sideName(side)}</button>`
      : `<div class="warnbox">Entries for this round are closed. ${r.state === 0 ? "Positions can be sold on the Offer Board until " + fmtTime(r.tradeStop) + "." : ""}</div>`}`;
    return sheetShell(k.name, `${esc(k.region)} · settles on the ${esc(k.close)} close`, body + (mine ? `<div class="section" style="margin:0"><div class="lbl" style="margin-bottom:8px">Your position</div><div class="list">${mine}</div></div>` : "") +
      `<p class="note">Winners split the losing pool after a 5% fee. A flat close refunds everyone.</p>`);
  }
  function updateEstimate() {
    const s = S.sheet; if (!s || s.type !== "stake") return; const r = roundById(s.round); if (!r) return;
    const el = $("#est"); if (!el) return;
    const a = Math.max(0, parseFloat($("#amt").value) || 0), side = s.side;
    const pool = [...r.pool]; pool[side] += a; const m = G.winMultiple(pool, side), ret = a * m;
    el.className = "estimate " + (side === 0 ? "up" : "down");
    el.innerHTML = a >= 1 ? `If ${sideName(side)} wins you receive about <b class="num">${usd(ret)}</b> USDC (<span class="num">${times(m)}</span>, profit <span class="num">${usd(ret - a)}</span>). If it loses you lose the stake. Odds move as others stake.` : `Enter at least 1 USDC.`;
    s.amount = a;
  }

  function curveChart(m) {
    const W = 320, H = 130, pad = 6, X = (v) => pad + (v / G.CURVE.MAX) * (W - 2 * pad), Y = (p) => H - 18 - ((p - G.CURVE.P0) / (G.curvePrice(G.CURVE.MAX) - G.CURVE.P0)) * (H - 34);
    const cx = X(m.sold), cy = Y(G.curvePrice(m.sold));
    return `<div class="curve"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Price curve: ${price4(m.price)} USDC now, ${Math.round((m.sold / G.CURVE.MAX) * 100)} percent of supply sold">
      <path d="M${X(0)},${Y(G.CURVE.P0)} L${cx},${cy} L${cx},${H - 18} L${X(0)},${H - 18} Z" fill="var(--brand-soft)"/>
      <path d="M${X(0)},${Y(G.CURVE.P0)} L${X(G.CURVE.MAX)},${Y(G.curvePrice(G.CURVE.MAX))}" stroke="var(--line)" stroke-width="2" fill="none"/>
      <path d="M${X(0)},${Y(G.CURVE.P0)} L${cx},${cy}" stroke="var(--brand)" stroke-width="2.5" fill="none"/>
      <circle cx="${cx}" cy="${cy}" r="5" fill="var(--brand)"/><line x1="${pad}" y1="${H - 18}" x2="${W - pad}" y2="${H - 18}" stroke="var(--line)"/>
      <text x="${pad}" y="${H - 4}" font-size="10" fill="var(--muted)">0</text><text x="${W - pad}" y="${H - 4}" font-size="10" fill="var(--muted)" text-anchor="end">1M tokens · 0.0401</text></svg></div>`;
  }
  function sheetMeme(s) {
    const m = memeById(s.id); if (!m) return null; const k = mkt(m.market), tab = s.tab || "buy";
    const sold = (m.sold / G.CURVE.MAX) * 100;
    const body = `<div class="row" style="grid-template-columns:auto 1fr">${avatar(m.symbol, 52)}<div class="main"><b>${esc(m.name)} <span class="sub mono">$${esc(m.symbol)}</span></b><div class="sub">${esc(k.name)} · always ${sideName(m.side)} · by <span class="mono">${esc(short(m.creator))}</span></div></div></div>
      <div class="stats" style="margin:0"><div class="stat"><span class="lbl">Price</span><span class="v">${price4(m.price)}</span></div><div class="stat"><span class="lbl">Sold</span><span class="v">${sold.toFixed(1)}%</span></div><div class="stat"><span class="lbl">Reserve</span><span class="v">${usd(m.reserve, 0)}</span></div><div class="stat"><span class="lbl">Burned</span><span class="v">${compact(m.burned)}</span></div></div>
      ${curveChart(m)}
      <div class="seg" role="group" aria-label="Trade"><button aria-pressed="${tab === "buy"}" data-act="memetab" data-tab="buy">Buy</button><button aria-pressed="${tab === "sell"}" data-act="memetab" data-tab="sell">Sell</button></div>
      ${tab === "buy" ? `<div class="field"><label for="mamt">Spend (USDC)</label><input class="input num" id="mamt" type="number" min="1" step="1" value="${s.amount || 50}" inputmode="decimal"><div class="chips">${[10, 50, 100, 500].map((v) => `<button class="fchip" data-act="mpreset" data-v="${v}">${v}</button>`).join("")}</div></div>
         <div id="mq" class="estimate"></div><button class="btn block primary" data-act="curvebuy">Buy $${esc(m.symbol)}</button>`
        : `<div class="field"><label for="mamt">Sell (tokens) · you hold <span class="num">${compact(m.mine)}</span></label><input class="input num" id="mamt" type="number" min="1" step="1" value="${Math.floor(s.amount || m.mine)}" inputmode="decimal"><div class="chips">${[25, 50, 100].map((v) => `<button class="fchip" data-act="mpct" data-v="${v}">${v}%</button>`).join("")}</div></div>
         <div id="mq" class="estimate"></div><button class="btn block primary" data-act="curvesell" ${m.mine > 0 ? "" : "disabled"}>Sell $${esc(m.symbol)}</button>`}
      <div class="kv"><span>Trade fee</span><span>1%</span><span>Round-fee reward</span><span>half buys back and burns</span></div>
      <button class="btn block ${m.side === 0 ? "up" : "down"}" data-act="backmeme" data-id="${m.id}">Back this meme in ${esc(k.name)} (${sideName(m.side)})</button>
      ${m.mineCreated ? `<div class="warnbox" style="background:var(--brand-soft);color:var(--brand)">You launched this meme. <b class="num">${usd(m.creatorFees)}</b> USDC in trade fees waiting. <button class="btn sm" style="margin-left:6px" data-act="claimfees" data-id="${m.id}" ${m.creatorFees > 0 ? "" : "disabled"}>Claim</button></div>` : ""}
      <p class="note">Tokens are speculative. The curve always buys back at its price, minus 1%, so you can exit at any time. Hidden memes can still be sold.</p>`;
    return sheetShell(m.name, "", body);
  }
  async function updateMemeQuote() {
    const s = S.sheet; if (!s || s.type !== "meme") return; const el = $("#mq"); if (!el) return;
    const v = parseFloat($("#mamt").value) || 0; s.amount = v;
    if (v <= 0) { el.textContent = "Enter an amount."; return; }
    try {
      if ((s.tab || "buy") === "buy") { const q = await B.quoteBuy(s.id, v); el.innerHTML = q.tokens ? `You get about <b class="num">${compact(q.tokens)}</b> tokens at an average <span class="num">${price4(q.avg)}</span> USDC. Fee <span class="num">${usd(q.fee)}</span>.` : "Too small, or the curve is full."; }
      else { const q = await B.quoteSell(s.id, v); el.innerHTML = `You receive about <b class="num">${usd(q.received)}</b> USDC after a <span class="num">${usd(q.fee)}</span> fee.`; }
    } catch (e) { el.textContent = e.message; }
  }

  function sheetLaunch(s) {
    const d = s.draft || (s.draft = { market: "nikkei-225", side: 0, name: "", symbol: "" });
    const body = `<div class="field"><label for="lm">Market</label><select class="input" id="lm">${G.MARKETS.map((m) => `<option value="${m.id}" ${d.market === m.id ? "selected" : ""}>${esc(m.name)}</option>`).join("")}</select></div>
      <div class="field"><span class="lbl">Side (permanent)</span><div class="seg" role="group" aria-label="Side"><button class="sup" aria-pressed="${d.side === 0}" data-act="lside" data-side="0">UP</button><button class="sdn" aria-pressed="${d.side === 1}" data-act="lside" data-side="1">DOWN</button></div></div>
      <div class="field"><label for="ln">Name</label><input class="input" id="ln" maxlength="40" placeholder="Nikkei Bulls" value="${esc(d.name)}"></div>
      <div class="field"><label for="ls">Token symbol</label><input class="input mono" id="ls" maxlength="10" placeholder="NBULL" value="${esc(d.symbol)}"></div>
      <div id="lp" class="row" style="grid-template-columns:auto 1fr"></div>
      <div class="estimate">Launching is free. Your meme and its token are permanent and follow the market every day. You earn half of every trade fee on the token, plus a share of round fees when at least 3 other players back your meme.</div>
      <button class="btn block primary" data-act="dolaunch">Launch meme</button>`;
    return sheetShell("Launch a meme", "A crew with a side and its own token", body);
  }
  function updateLaunchPreview() {
    const s = S.sheet; if (!s || s.type !== "launch") return; const d = s.draft, el = $("#lp"); if (!el) return;
    const sym = d.symbol || "??";
    el.innerHTML = `${avatar(sym, 44)}<div class="main"><b>${esc(d.name || "Your meme")} <span class="sub mono">$${esc(sym.toUpperCase())}</span></b><div class="sub">${esc(mkt(d.market).name)} · always ${sideName(d.side)}</div></div>`;
  }

  function sheetSell(s) {
    const r = roundById(s.round); if (!r) return null; const side = s.side, k = mkt(r.market), held = r.mine[side];
    const d = s.draft || (s.draft = { units: held, price: +(G.winMultiple(r.pool, side) * 0.6).toFixed(2), hours: 3 });
    const body = `<div class="stats" style="margin:0"><div class="stat"><span class="lbl">You hold</span><span class="v">${usd(held)}</span></div><div class="stat"><span class="lbl">Pays if wins</span><span class="v">${times(G.winMultiple(r.pool, side))}</span></div><div class="stat"><span class="lbl">Selling ends</span><span class="v">${fmtTime(r.tradeStop)}</span></div></div>
      <div class="field"><label for="su">Tokens to sell</label><input class="input num" id="su" type="number" min="0.01" step="0.01" max="${held}" value="${d.units}"></div>
      <div class="field"><label for="sp">Price per token (USDC)</label><input class="input num" id="sp" type="number" min="0.01" step="0.01" value="${d.price}"></div>
      <div class="field"><label for="sh">Offer lasts</label><select class="input" id="sh">${[1, 3, 6, 12].map((h) => `<option value="${h}" ${d.hours === h ? "selected" : ""}>${h} hour${h > 1 ? "s" : ""}</option>`).join("")}</select></div>
      <div id="sq" class="estimate"></div>
      <button class="btn block primary" data-act="dosell">List for sale</button>
      <p class="note">The offer also ends when selling closes. You keep the tokens until someone buys. Cancel any time.</p>`;
    return sheetShell(`Sell ${sideName(side)} · ${k.name}`, `Round #${r.id}`, body);
  }
  function updateSellQuote() {
    const s = S.sheet; if (!s || s.type !== "sell") return; const el = $("#sq"); if (!el) return;
    const u = parseFloat($("#su").value) || 0, p = parseFloat($("#sp").value) || 0; Object.assign(s.draft, { units: u, price: p, hours: parseInt($("#sh").value, 10) });
    const gross = u * p, fee = gross * G.OFFER_FEE;
    el.innerHTML = u > 0 && p > 0 ? `If it sells in full you receive about <b class="num">${usd(gross - fee)}</b> USDC after the 1% fee (<span class="num">${usd(fee)}</span>).` : "Enter tokens and a price.";
  }
  function sheetBuy(s) {
    const o = S.snap.offers.find((x) => x.id === s.id); if (!o) return null; const r = roundById(o.roundId); if (!r) return null;
    const k = mkt(r.market), win = G.winMultiple(r.pool, o.side), u = s.units != null ? s.units : o.units;
    const body = `<div class="stats" style="margin:0"><div class="stat"><span class="lbl">Price</span><span class="v">${usd(o.price, 3)}</span></div><div class="stat"><span class="lbl">Pays if wins</span><span class="v">${times(win)}</span></div><div class="stat"><span class="lbl">Seller</span><span class="v">${esc(short(o.seller))}</span></div></div>
      <div class="field"><label for="bu">Tokens to buy (up to ${usd(o.units)})</label><input class="input num" id="bu" type="number" min="0.01" step="0.01" max="${o.units}" value="${u}"></div>
      <div id="bq" class="estimate ${o.side === 0 ? "up" : "down"}"></div>
      <button class="btn block primary" data-act="dobuy">Buy</button>
      <p class="note">The result is decided by the ${esc(k.close)} close. If ${sideName(o.side)} loses, these tokens pay nothing.</p>`;
    return sheetShell(`Buy ${sideName(o.side)} · ${k.name}`, `Round #${r.id}`, body);
  }
  function updateBuyQuote() {
    const s = S.sheet; if (!s || s.type !== "buyoffer") return; const o = S.snap.offers.find((x) => x.id === s.id); const el = $("#bq"); if (!o || !el) return;
    const u = parseFloat($("#bu").value) || 0; s.units = u; const cost = Math.ceil(u * o.price * 100) / 100, win = G.winMultiple(roundById(o.roundId).pool, o.side);
    el.innerHTML = u > 0 ? `You pay <b class="num">${usd(cost)}</b> USDC. If ${sideName(o.side)} wins you receive <b class="num">${usd(u * win)}</b> (profit <span class="num">${usd(u * win - cost)}</span>).` : "Enter an amount.";
  }

  function sheetConfig() {
    const c = S.cfg, f = (id, label, ph) => `<div class="field"><label for="${id}">${label}</label><input class="input mono" id="${id}" value="${esc(c[id.slice(2)] || "")}" placeholder="${ph}" spellcheck="false"></div>`;
    return sheetShell("Connect to testnet", "Enter the deployed contract addresses", `${f("cfpool", "Grid pool", "0x…")}${f("cfboard", "Offer Board", "0x…")}${f("cffactory", "Meme factory", "0x…")}${f("cfusdc", "USDC (test token)", "0x…")}${f("cfbuilderCode", "Base Builder Code (optional)", "bc_…")}
      <p class="note">Use a wallet on the same network as these contracts. The contracts are unaudited: use test funds only.</p><button class="btn block primary" data-act="saveconfig">Save and connect</button>`);
  }

  // ---------- events ----------
  function bindSheet(s) {
    const on = (sel, ev, fn) => { const e = $(sel); if (e) e.addEventListener(ev, fn); };
    if (s.type === "stake") { on("#amt", "input", updateEstimate); on("#memesel", "change", (e) => { s.meme = parseInt(e.target.value, 10); }); updateEstimate(); }
    if (s.type === "meme") { on("#mamt", "input", updateMemeQuote); updateMemeQuote(); }
    if (s.type === "launch") { on("#lm", "change", (e) => { s.draft.market = e.target.value; updateLaunchPreview(); }); on("#ln", "input", (e) => { s.draft.name = e.target.value; updateLaunchPreview(); }); on("#ls", "input", (e) => { e.target.value = e.target.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase(); s.draft.symbol = e.target.value; updateLaunchPreview(); }); updateLaunchPreview(); }
    if (s.type === "sell") { ["#su", "#sp", "#sh"].forEach((q) => { on(q, "input", updateSellQuote); on(q, "change", updateSellQuote); }); updateSellQuote(); }
    if (s.type === "buyoffer") { on("#bu", "input", updateBuyQuote); updateBuyQuote(); }
  }
  const num = (id) => parseFloat(($(id) || {}).value) || 0;

  document.addEventListener("click", (ev) => {
    const el = ev.target.closest("[data-act]"); if (!el) return; const d = el.dataset, a = d.act, s = S.sheet;
    if (el.tagName === "A") return;
    switch (a) {
      case "close": return closeSheet();
      case "theme": { const cur = document.documentElement.getAttribute("data-theme"); const dark = cur ? cur === "dark" : matchMedia("(prefers-color-scheme: dark)").matches; document.documentElement.setAttribute("data-theme", dark ? "light" : "dark"); return; }
      case "mode": return setMode(S.mode === "demo" ? "live" : "demo");
      case "connect": return connect();
      case "region": S.region = d.region; return render();
      case "sort": S.memeSort = d.sort; return render();
      case "hidehow": store.set("grid.howto", "1"); return render();
      case "jump": return act(async () => { B.demo.jump(d.kind); return d.kind === "lock" ? "Jumped to the next lock." : "Closed and settled the locked rounds."; });
      case "faucet": return act(() => B.faucet());
      case "stake": if (!needAccount()) return; return openSheet({ type: "stake", round: +d.round, side: +d.side });
      case "backmeme": { if (!needAccount()) return; const m = memeById(+d.id), o = marketState(m.market).open; if (!o) return toast("No open round for this market right now.", true); return openSheet({ type: "stake", round: o.id, side: m.side, meme: m.id }); }
      case "sheetside": { s.side = +d.side; s.meme = 0; return renderSheet(); }
      case "preset": { $("#amt").value = d.v; return updateEstimate(); }
      case "dostake": { if (!needAccount()) return; const r = roundById(s.round); const fixed = r.staked[s.side] > 0 ? (r.memeOf || [0, 0])[s.side] : null;
        const memeId = fixed != null ? fixed : parseInt($("#memesel").value, 10) || 0; const amount = num("#amt");
        return act(() => B.stake({ roundId: s.round, side: s.side, amount, memeId }), { keepSheet: true, after: () => { closeSheet(); } }); }
      case "withdraw": { const amount = num("#wd" + d.side); return act(() => B.withdraw({ roundId: +d.round, side: +d.side, amount }), { keepSheet: true, after: () => {} }); }
      case "meme": if (!needAccount() && S.mode === "live") return; return openSheet({ type: "meme", id: +d.id, tab: "buy" });
      case "memetab": s.tab = d.tab; s.amount = null; return renderSheet();
      case "mpreset": $("#mamt").value = d.v; return updateMemeQuote();
      case "mpct": { const m = memeById(s.id); $("#mamt").value = Math.floor((m.mine * +d.v) / 100); return updateMemeQuote(); }
      case "curvebuy": { if (!needAccount()) return; const budget = num("#mamt"); return act(() => B.curveBuy({ memeId: s.id, budget }), { keepSheet: true, after: () => {} }); }
      case "curvesell": { if (!needAccount()) return; const tokens = num("#mamt"); return act(() => B.curveSell({ memeId: s.id, tokens }), { keepSheet: true, after: () => {} }); }
      case "claimfees": return act(() => B.claimCreatorFees(+d.id), { keepSheet: true, after: () => {} });
      case "launch": if (!needAccount()) return; return openSheet({ type: "launch" });
      case "lside": s.draft.side = +d.side; return renderSheet();
      case "dolaunch": { const dr = s.draft; return act(() => B.launchMeme({ market: dr.market, side: dr.side, name: dr.name.trim(), symbol: dr.symbol.trim() }), { keepSheet: true, after: (out) => { closeSheet(); toast(out.msg); S.view = "memes"; location.hash = "memes"; } }); }
      case "sell": if (!needAccount()) return; return openSheet({ type: "sell", round: +d.round, side: +d.side });
      case "dosell": { const dr = s.draft; updateSellQuote(); return act(() => B.listOffer({ roundId: s.round, side: s.side, units: dr.units, price: dr.price, hours: dr.hours }), { keepSheet: true, after: () => closeSheet() }); }
      case "buyoffer": if (!needAccount()) return; return openSheet({ type: "buyoffer", id: +d.id });
      case "dobuy": { const o = S.snap.offers.find((x) => x.id === s.id); const u = num("#bu"); const cost = Math.ceil(u * o.price * 100) / 100 + 0.01; return act(() => B.buyOffer({ offerId: s.id, units: u, maxCost: cost }), { keepSheet: true, after: () => closeSheet() }); }
      case "cancel": return act(() => B.cancelOffer(+d.id));
      case "redeem": return act(() => B.redeem({ roundId: +d.round, side: +d.side }));
      case "saveconfig": { S.cfg = { pool: $("#cfpool").value.trim(), board: $("#cfboard").value.trim(), factory: $("#cffactory").value.trim(), usdc: $("#cfusdc").value.trim(), builderCode: $("#cfbuilderCode").value.trim() }; store.set("grid.cfg", JSON.stringify(S.cfg)); closeSheet(); return setMode("live"); }
    }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && S.sheet) closeSheet(); });
  window.addEventListener("hashchange", () => { const v = location.hash.slice(1); if (NAV.some(([k]) => k === v)) { S.view = v; render(); window.scrollTo(0, 0); } });

  // ---------- render loop ----------
  function render() {
    if (!S.snap) { $("#view").innerHTML = `<div class="empty">Loading…</div>`; return; }
    renderChrome();
    const v = { markets: viewMarkets, memes: viewMemes, board: viewBoard, me: viewMe }[S.view];
    $("#view").innerHTML = v();
  }
  function tick() {
    $$("[data-cd]").forEach((el) => { el.textContent = el.dataset.pre + dur(+el.dataset.cd - nowS()) + el.dataset.post; });
    if (S.snap && !S.busy && phaseKey() !== S.lastPhaseKey) refresh().then(() => { render(); if (S.sheet && ["stake", "sell"].includes(S.sheet.type)) renderSheet(); });
  }
  async function boot() {
    const h = location.hash.slice(1); if (NAV.some(([k]) => k === h)) S.view = h;
    await refresh(); render();
    setInterval(tick, 1000);
    setInterval(() => { if (!S.busy && !S.sheet) refresh().then(render); }, S.mode === "live" ? 20000 : 60000);
  }
  boot();
})();
