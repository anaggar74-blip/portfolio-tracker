// Live price + FX proxy via Yahoo Finance (keyless, free).
// POST body: { stocks: ["AAPL"], crypto: ["BTC"], egx: ["COMI"], fx: ["AED","EGP"] }
// Returns:   { prices: {...}, fxRates: {...}, fetchedAt: "<iso>", errors: [] }

// Yahoo throttles datacenter IPs on query1; query2 is used as a fallback host.
const YF_HOSTS = [
  "https://query1.finance.yahoo.com/v8/finance/chart/",
  "https://query2.finance.yahoo.com/v8/finance/chart/",
];

function yahooSymbol(kind, ticker) {
  if (kind === "crypto") return `${ticker}-USD`;
  if (kind === "egx") return `${ticker}.CA`;
  if (kind === "fx") return `${ticker}USD=X`;
  return ticker; // us
}

async function fetchHost(host, symbol) {
  // EGX (.CA): Yahoo's live quote is frozen (stuck in July 2024), but its daily bars are
  // current, so read the last finished daily close instead of regularMarketPrice.
  const egx = symbol.endsWith(".CA");
  const url = `${host}${encodeURIComponent(symbol)}?interval=1d&range=${egx ? "10d" : "1d"}`;
  // Abort each request so a stalled symbol can never hang the whole function
  // (a hang gets the connection killed by the platform → "Failed to fetch" on the client).
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" },
    });
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    const closes = (result?.indicators?.quote?.[0]?.close || []).filter(c => c !== null && c !== undefined);
    const last = closes[closes.length - 1];
    const price = egx ? (last === undefined ? undefined : Math.round(last * 1000) / 1000) : result?.meta?.regularMarketPrice;
    if (price === undefined || price === null) {
      throw new Error(String(json?.chart?.error?.code || res.status));
    }
    return Number(price);
  } finally {
    clearTimeout(timer);
  }
}

// EGX: TradingView's public scanner first (covers more Cairo stocks than Yahoo, e.g. QNBE,
// KORA, and GTWL which Yahoo refuses from cloud servers; 15-min delayed). Yahoo daily close
// is the fallback for anything TradingView does not return. Unofficial endpoint: if it
// fails, everything silently falls back to Yahoo.
async function tradingViewEgx(tickers) {
  if (!tickers.length) return {};
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch("https://scanner.tradingview.com/egypt/scan", {
      method: "POST", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0" },
      body: JSON.stringify({ symbols: { tickers: tickers.map(t => `EGX:${t}`) }, columns: ["close"] }),
    });
    const json = await res.json();
    const out = {};
    (json?.data || []).forEach(r => {
      const price = r?.d?.[0];
      if (typeof price === "number" && isFinite(price)) out[String(r.s).replace("EGX:", "")] = price;
    });
    return out;
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

// EGX mutual funds are priced by NAV, not traded, so no market feed has them.
// CI Capital publishes its funds' prices on an official page (cicapital.com/fundprice).
// App ticker -> fund name as it appears there. Other funds (e.g. BWA, Beltone Wafra) have
// no official page that allows automated reading, so they stay manual in the app.
const CI_FUNDS = {
  CFF: "CI Financials and Fintech",
};

async function fetchCiFund(name) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch("https://www.cicapital.com/fundprice/", {
      signal: ctrl.signal, headers: { "User-Agent": "Mozilla/5.0" },
    });
    const text = (await res.text()).replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
    const i = text.indexOf(name);
    const m = i >= 0 ? text.slice(i + name.length, i + name.length + 30).match(/^\s*([\d.,]+)/) : null;
    if (!m) throw new Error(`fund price not found (HTTP ${res.status})`);
    return Number(m[1].replace(/,/g, ""));
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOne(symbol) {
  let lastErr;
  for (const host of YF_HOSTS) {
    try {
      return await fetchHost(host, symbol);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("no data");
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");

  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") {
    return res.status(405).json({ errors: ["Method not allowed"] });
  }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  const arr = (v) => (Array.isArray(v) ? v : []);

  const map = [];
  arr(body.stocks).forEach(t => map.push({ kind: "stock", ticker: t, symbol: yahooSymbol("stock", t) }));
  arr(body.crypto).forEach(t => map.push({ kind: "crypto", ticker: t, symbol: yahooSymbol("crypto", t) }));
  arr(body.egx).forEach(t => map.push({ kind: "egx", ticker: t, symbol: yahooSymbol("egx", t) }));
  arr(body.fx).forEach(c => map.push({ kind: "fx", ticker: c, symbol: yahooSymbol("fx", c) }));

  const prices = {};
  const fxRates = { USDT: 1 };
  const errors = [];

  if (map.length === 0) {
    return res.status(200).json({ prices, fxRates, fetchedAt: new Date().toISOString(), errors });
  }

  const tv = await tradingViewEgx(map.filter(m => m.kind === "egx").map(m => m.ticker));
  const results = await Promise.allSettled(map.map(m =>
    m.kind === "egx" && tv[m.ticker] !== undefined ? Promise.resolve(tv[m.ticker])
    : m.kind === "egx" && CI_FUNDS[m.ticker] ? fetchCiFund(CI_FUNDS[m.ticker])
    : fetchOne(m.symbol)));
  results.forEach((r, i) => {
    const m = map[i];
    if (r.status !== "fulfilled" || !isFinite(r.value)) {
      errors.push(`${m.symbol}: ${(r.reason && r.reason.message) || "no data"}`);
      return;
    }
    if (m.kind === "fx") fxRates[m.ticker] = r.value;
    else if (m.kind === "crypto") prices[`crypto:${m.ticker}`] = String(r.value);
    else if (m.kind === "egx") prices[`egx:${m.ticker}`] = String(r.value);
    else prices[`us:${m.ticker}`] = String(r.value);
  });

  return res.status(200).json({ prices, fxRates, fetchedAt: new Date().toISOString(), errors });
}
