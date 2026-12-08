'use strict';
// Paper Signal Desk: tiny dependency-free server. Needs Node 18+ (built-in fetch).
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const TTL_MS = 2500;
const UA = 'Mozilla/5.0 (compatible; PaperSignalDesk/1.0)';

// Crypto comes from Binance public market data (no key). Forex and futures come from
// Yahoo Finance's public chart endpoint. Futures there are typically delayed 10 to 15 minutes.
const SYMBOLS = {
  BTCUSDT: { label: 'BTC/USDT', kind: 'Crypto', src: 'binance', code: 'BTCUSDT', dp: 2 },
  ETHUSDT: { label: 'ETH/USDT', kind: 'Crypto', src: 'binance', code: 'ETHUSDT', dp: 2 },
  SOLUSDT: { label: 'SOL/USDT', kind: 'Crypto', src: 'binance', code: 'SOLUSDT', dp: 3 },
  EURUSD: { label: 'EUR/USD', kind: 'Forex', src: 'yahoo', code: 'EURUSD=X', dp: 5 },
  GBPUSD: { label: 'GBP/USD', kind: 'Forex', src: 'yahoo', code: 'GBPUSD=X', dp: 5 },
  USDJPY: { label: 'USD/JPY', kind: 'Forex', src: 'yahoo', code: 'JPY=X', dp: 3 },
  AUDUSD: { label: 'AUD/USD', kind: 'Forex', src: 'yahoo', code: 'AUDUSD=X', dp: 5 },
  ES: { label: 'S&P 500 E-mini', kind: 'Futures', src: 'yahoo', code: 'ES=F', dp: 2, delayed: true },
  NQ: { label: 'Nasdaq 100 E-mini', kind: 'Futures', src: 'yahoo', code: 'NQ=F', dp: 2, delayed: true },
  GC: { label: 'Gold', kind: 'Futures', src: 'yahoo', code: 'GC=F', dp: 2, delayed: true },
  CL: { label: 'Crude oil', kind: 'Futures', src: 'yahoo', code: 'CL=F', dp: 2, delayed: true },
};

async function getJSON(url, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms || 8000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctl.signal });
    if (!r.ok) throw new Error(new URL(url).host + ' answered ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

function parseBinance(rows) {
  return rows.map((r) => ({ t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4] }));
}

function parseYahoo(j) {
  const res = j && j.chart && j.chart.result && j.chart.result[0];
  if (!res) throw new Error('Yahoo returned no data');
  const ts = res.timestamp || [];
  const q = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
  const candles = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open && q.open[i], h = q.high && q.high[i], l = q.low && q.low[i], c = q.close && q.close[i];
    if ([o, h, l, c].some((v) => v == null)) continue;
    candles.push({ t: ts[i] * 1000, o, h, l, c });
  }
  return {
    candles,
    price: res.meta && typeof res.meta.regularMarketPrice === 'number' ? res.meta.regularMarketPrice : null,
    state: (res.meta && res.meta.marketState) || '',
  };
}

async function load(s) {
  if (s.src === 'binance') {
    let rows, lastErr;
    for (const host of ['https://data-api.binance.vision', 'https://api.binance.com']) {
      try {
        rows = await getJSON(host + '/api/v3/klines?symbol=' + s.code + '&interval=1m&limit=120');
        break;
      } catch (e) { lastErr = e; }
    }
    if (!rows) throw lastErr;
    const candles = parseBinance(rows);
    return { candles, price: candles[candles.length - 1].c, state: 'OPEN' };
  }
  const base = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(s.code) + '?interval=1m&range=';
  let out = parseYahoo(await getJSON(base + '1d'));
  if (!out.candles.length) out = parseYahoo(await getJSON(base + '5d'));
  if (!out.candles.length) throw new Error('No recent candles (market may be closed)');
  const last = out.candles[out.candles.length - 1];
  if (typeof out.price === 'number') {
    last.c = out.price;
    last.h = Math.max(last.h, out.price);
    last.l = Math.min(last.l, out.price);
  } else {
    out.price = last.c;
  }
  return out;
}

const cache = new Map();

async function candles(id) {
  const s = SYMBOLS[id];
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  try {
    const d = await load(s);
    const data = {
      symbol: id, label: s.label, kind: s.kind, dp: s.dp, delayed: !!s.delayed,
      state: d.state, price: d.price, candles: d.candles.slice(-120), asOf: Date.now(), stale: false,
    };
    cache.set(id, { at: Date.now(), data });
    return data;
  } catch (e) {
    if (hit) return Object.assign({}, hit.data, { stale: true });
    throw e;
  }
}

function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/json', 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/symbols') {
    return send(res, 200, Object.keys(SYMBOLS).map((id) => ({ id, label: SYMBOLS[id].label, kind: SYMBOLS[id].kind })));
  }
  if (url.pathname === '/api/candles') {
    const id = url.searchParams.get('symbol');
    if (!SYMBOLS[id]) return send(res, 400, { error: 'Unknown symbol' });
    try {
      return send(res, 200, await candles(id));
    } catch (e) {
      return send(res, 502, { error: 'Could not reach the data source: ' + e.message });
    }
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return fs.readFile(path.join(__dirname, 'public', 'index.html'), (err, buf) =>
      err ? send(res, 500, 'Missing public/index.html', 'text/plain') : send(res, 200, buf, 'text/html; charset=utf-8'));
  }
  send(res, 404, 'Not found', 'text/plain');
});

if (require.main === module) {
  server.listen(PORT, () => console.log('Paper Signal Desk on port ' + PORT));
}
module.exports = { parseBinance, parseYahoo, server };
