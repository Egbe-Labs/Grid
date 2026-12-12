// Alerts: logged, kept in memory, deduplicated by key, and optionally posted to a webhook.
class Alerts {
  constructor({ webhook = null, log = console.log } = {}) { this.webhook = webhook; this.log = log; this.events = []; this.seen = new Set(); }
  async notify(level, key, message, ctx = {}) {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    const ev = { level, key, message, ctx, at: new Date().toISOString() };
    this.events.push(ev);
    this.log(`[${level}] ${message}`);
    if (this.webhook) {
      try {
        await fetch(this.webhook, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: `[Grid ${level}] ${message}`, ctx }, (_, v) => (typeof v === "bigint" ? v.toString() : v)) });
      } catch (_) { /* an alert channel failing must never stop the service */ }
    }
    return true;
  }
  has(key) { return this.seen.has(key); }
  keys() { return this.events.map((e) => e.key); }
}
module.exports = { Alerts };
