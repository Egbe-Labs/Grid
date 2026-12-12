// Price sources. A source returns the official closing value of a market for a session close time.
// THESE ARE PLACEHOLDERS: no licensed data feed is chosen yet. Reporter A and reporter B must be wired
// to two independent suppliers before launch. Values are decimal strings, scaled to integers (x1e4).

const DECIMALS = 4;

/** "12345.67" -> 123456700n. Rounds half up at 4 decimals so every reporter derives the same integer. */
function toScaled(str) {
  const s = String(str).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`bad value: ${str}`);
  const [whole, frac = ""] = s.split(".");
  const padded = (frac + "0".repeat(DECIMALS + 1)).slice(0, DECIMALS + 1);
  let n = BigInt(whole + padded.slice(0, DECIMALS));
  if (Number(padded[DECIMALS]) >= 5) n += 1n;
  return n;
}

class MockSource {
  constructor(name = "mock") { this.name = name; this.data = new Map(); this.failures = new Set(); }
  set(marketId, closeTs, value) { this.data.set(`${marketId}:${closeTs}`, String(value)); return this; }
  fail(marketId, closeTs) { this.failures.add(`${marketId}:${closeTs}`); return this; }
  async getClose(market, closeTs) {
    const k = `${market.id}:${closeTs}`;
    if (this.failures.has(k)) throw new Error("source unavailable");
    if (!this.data.has(k)) throw new Error("no value yet");
    return { value: this.data.get(k), asOf: closeTs, ref: { source: this.name, key: k } };
  }
}

/**
 * Generic JSON-over-HTTP adapter (placeholder). config:
 *  { name, urlTemplate: "https://host/api?symbol={symbol}&date={date}&ts={ts}", headers: {}, path: "data.close",
 *    symbols: { "nikkei-225": "N225" } }
 */
class HttpJsonSource {
  constructor(config) { this.config = config; this.name = config.name; }
  async getClose(market, closeTs) {
    const symbol = this.config.symbols && this.config.symbols[market.id];
    if (!symbol) throw new Error(`no symbol for ${market.id} in ${this.name}`);
    const date = new Date(closeTs * 1000).toISOString().slice(0, 10);
    const url = this.config.urlTemplate.replace("{symbol}", encodeURIComponent(symbol)).replace("{date}", date).replace("{ts}", String(closeTs));
    const res = await fetch(url, { headers: this.config.headers || {} });
    if (!res.ok) throw new Error(`${this.name} HTTP ${res.status}`);
    const body = await res.json();
    const value = this.config.path.split(".").reduce((o, k) => (o == null ? o : o[k]), body);
    if (value == null) throw new Error(`${this.name}: no value at ${this.config.path}`);
    return { value: String(value), asOf: closeTs, ref: { source: this.name, url } };
  }
}

module.exports = { MockSource, HttpJsonSource, toScaled, DECIMALS };
