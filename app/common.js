// Shared constants and math for the Grid app. Works in the browser and in node (for tests).
(function (root) {
  const MARKETS = [
    { id: "tsla", name: "Tesla", ticker: "TSLA", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "msft", name: "Microsoft", ticker: "MSFT", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "sndk", name: "Sandisk", ticker: "SNDK", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "spxc", name: "SPX Technologies", ticker: "SPXC", region: "Stocks", stock: true, close: "NYSE 16:00 New York" },
    { id: "nvda", name: "Nvidia", ticker: "NVDA", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "aapl", name: "Apple", ticker: "AAPL", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "amzn", name: "Amazon", ticker: "AMZN", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "googl", name: "Alphabet", ticker: "GOOGL", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "meta", name: "Meta Platforms", ticker: "META", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "coin", name: "Coinbase", ticker: "COIN", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "mstr", name: "Strategy", ticker: "MSTR", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "hood", name: "Robinhood", ticker: "HOOD", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "pltr", name: "Palantir", ticker: "PLTR", region: "Stocks", stock: true, close: "Nasdaq 16:00 New York" },
    { id: "nikkei-225",    name: "Nikkei 225",    region: "Asia",          close: "Tokyo 15:30" },
    { id: "tasi",          name: "TASI",          region: "Middle East",   close: "Riyadh 15:00" },
    { id: "silver",        name: "Silver",        region: "Commodity",     close: "London 12:00 fixing" },
    { id: "copper",        name: "Copper",        region: "Commodity",     close: "London 12:30" },
    { id: "ngx-all-share", name: "NGX All-Share", region: "Africa",        close: "Lagos 16:00" },
    { id: "gold",          name: "Gold",          region: "Commodity",     close: "London 15:00 fixing" },
    { id: "ftse-100",      name: "FTSE 100",      region: "UK",            close: "London 16:30" },
    { id: "euro-stoxx-50", name: "EURO STOXX 50", region: "Europe",        close: "Paris 17:30" },
    { id: "brent",         name: "Brent crude",   region: "Commodity",     close: "London 19:30 settle" },
    { id: "ibovespa",      name: "Ibovespa",      region: "South America", close: "São Paulo 18:00" },
    { id: "nasdaq-100",    name: "Nasdaq-100",    region: "US",            close: "New York 16:00" },
  ];
  const REGIONS = ["Stocks", "Asia", "Middle East", "Africa", "Europe", "UK", "South America", "Commodity", "US"];
  const FEE = 0.05;              // platform fee on the losing pool
  const OFFER_FEE = 0.01;        // Offer Board fee, taken from the seller
  const CURVE = { P0: 0.0001, K: 4e-8, MAX: 1e6, FEE: 0.01 };
  const UP = 0, DOWN = 1, FLAT = 2;

  const curveCost = (s) => CURVE.P0 * s + (CURVE.K / 2) * s * s;
  const curvePrice = (s) => CURVE.P0 + CURVE.K * s;
  function curveBuyQuote(sold, budget) {
    const a = CURVE.K / 2, b = curvePrice(sold), d = budget / (1 + CURVE.FEE);
    let t = (-b + Math.sqrt(b * b + 4 * a * d)) / (2 * a);
    t = Math.max(0, Math.min(t, CURVE.MAX - sold));
    const spent = curveCost(sold + t) - curveCost(sold);
    return { tokens: t, spent, fee: spent * CURVE.FEE };
  }
  function curveSellQuote(sold, tokens) {
    const t = Math.min(tokens, sold);
    const gross = curveCost(sold) - curveCost(sold - t);
    return { received: gross * (1 - CURVE.FEE), fee: gross * CURVE.FEE };
  }
  /** Payout per 1 USDC staked if `side` wins, given pools [up, down] that already include the stake. */
  function winMultiple(pool, side) {
    const win = pool[side], lose = pool[1 - side];
    if (win <= 0) return 0;
    return 1 + (lose * (1 - FEE)) / win;
  }
  /** Phase of a round at time `now`. */
  function phase(r, now) {
    if (r.state === 2) return "void";
    if (r.state === 1) return r.outcome === FLAT ? "flat" : "final";
    if (now < r.lock) return "open";
    if (now < r.close) return "locked";
    return "awaiting";
  }
  /** What one token of this round and side redeems for, if known. */
  function tokenValue(r, side) {
    if (r.state === 2 || (r.state === 1 && r.outcome === FLAT)) return 1;
    if (r.state === 1) return r.outcome === side ? winMultiple(r.pool, side) : 0;
    return null;
  }
  const marketById = (id) => MARKETS.find((m) => m.id === id);

  const api = { MARKETS, REGIONS, FEE, OFFER_FEE, CURVE, UP, DOWN, FLAT, curveCost, curvePrice, curveBuyQuote, curveSellQuote, winMultiple, phase, tokenValue, marketById };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.GridCommon = api;
})(typeof window !== "undefined" ? window : globalThis);
