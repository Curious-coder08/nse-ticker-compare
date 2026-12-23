// NSE Ticker Compare — zero-dependency Node.js server (Node 18+).
// Data: NSE MCP servers (live + history), NSE announcements, Screener.in fundamentals.
// Run: node server.js   then open http://localhost:3000
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const LIVE = 'https://mcp.nseindia.in/cmmkt/mcp';
const HIST = 'https://mcp.nseindia.in/bhavcopy/cm/mcp';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// ---------- tiny cache ----------
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}

// ---------- MCP client (JSON-RPC over POST) ----------
let rpcId = 0;
const initialized = new Set();
async function rpc(url, method, params) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params: params || {} }),
    });
    const text = await r.text();
    try { return JSON.parse(text); }
    catch {
      const m = text.match(/data:\s*(\{.*\})/s);
      if (m) return JSON.parse(m[1]);
      throw new Error('Bad MCP response: ' + text.slice(0, 200));
    }
  } finally { clearTimeout(timer); }
}
async function mcpTool(url, name, args) {
  if (!initialized.has(url)) {
    await rpc(url, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'nse-ticker-compare', version: '1.0' },
    });
    initialized.add(url);
  }
  const j = await rpc(url, 'tools/call', { name, arguments: args || {} });
  const txt = j && j.result && j.result.content && j.result.content[0] && j.result.content[0].text;
  if (txt == null) throw new Error(name + ' returned no content');
  try { return JSON.parse(txt); } catch { return txt; }
}
const liveTool = (n, a) => mcpTool(LIVE, n, a);
const histTool = (n, a) => mcpTool(HIST, n, a);
async function safe(fn, fallback) { try { return await fn(); } catch { return fallback; } }

// ---------- history (chunked backwards; MCP caps chunk size) ----------
function iso(d) { return d.toISOString().slice(0, 10); }
function addMonths(dateStr, months) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + months);
  return iso(d);
}
async function chunkedHistory(toolName, args, chunkMonths, chunks) {
  const today = iso(new Date());
  const ends = Array.from({ length: chunks }, (_, i) => addMonths(today, -chunkMonths * i));
  const results = await Promise.all(ends.map(end =>
    safe(() => histTool(toolName, { ...args, months: chunkMonths, endDate: end }), null)));
  const rows = new Map();
  for (const chunk of results) for (const r of (chunk && chunk.data) || []) rows.set(r.date, r);
  return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
}
function stockHistory(symbol) {
  // 21 x 3-month chunks covers the ~5 years MCP holds.
  return cached('hist:' + symbol, 6 * 3600e3,
    () => chunkedHistory('get_stock_history', { symbol }, 3, 21));
}
function indexHistory() {
  // 12-month chunks; MCP index history is ~2 years, extra chunks return empty.
  return cached('hist:NIFTY50', 6 * 3600e3,
    () => chunkedHistory('get_index_history', { indexName: 'Nifty 50' }, 12, 3));
}

// Adjust closes for splits/bonus using corporate-action adjustment factors.
function adjustedSeries(rows, actions) {
  const adj = (actions || []).filter(a => a.adjustmentFactor && a.adjustmentFactor !== 1);
  return rows.map(r => {
    let f = 1;
    for (const a of adj) if (r.date < a.exDate) f *= a.adjustmentFactor;
    return { date: r.date, close: r.close * f, volume: r.volume };
  });
}
function closeOnOrBefore(series, target) {
  let best = null;
  for (const p of series) { if (p.date <= target) best = p; else break; }
  if (!best) return null;
  const gapDays = (new Date(target) - new Date(best.date)) / 86400e3;
  return gapDays <= 12 ? best : null;
}
function pct(now, then) { return then ? (now / then - 1) * 100 : null; }

// ---------- Screener.in fundamentals ----------
async function screener(symbol) {
  return cached('screener:' + symbol, 24 * 3600e3, async () => {
    for (const suffix of ['/consolidated/', '/']) {
      const url = 'https://www.screener.in/company/' + encodeURIComponent(symbol) + suffix;
      const r = await safe(() => fetch(url, { headers: { 'User-Agent': UA } }), null);
      if (!r || !r.ok) continue;
      const html = await r.text();
      const text = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
      const grab = (label) => {
        const m = text.match(new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*₹?\\s*([\\d,]+\\.?\\d*)\\s*%?'));
        return m ? parseFloat(m[1].replace(/,/g, '')) : null;
      };
      // Annual EPS row is the one followed by "Dividend Payout".
      let epsHistory = [];
      const em = text.match(/EPS in Rs\s*([-\d.\s]+?)\s*Dividend Payout/);
      if (em) epsHistory = em[1].trim().split(/\s+/).map(Number).filter(n => !Number.isNaN(n));
      const out = {
        url,
        pe: grab('Stock P/E'),
        bookValue: grab('Book Value'),
        dividendYield: grab('Dividend Yield'),
        roe: grab('ROE'),
        roce: grab('ROCE'),
        marketCapCr: grab('Market Cap'),
        epsHistory,
        eps: epsHistory.length ? epsHistory[epsHistory.length - 1] : null,
        fetchedAt: new Date().toISOString(),
      };
      if (out.pe != null || out.bookValue != null) return out;
    }
    return null;
  });
}
function cagr(values, years) {
  if (!values || values.length <= years) return null;
  const a = values[values.length - 1 - years], b = values[values.length - 1];
  if (!(a > 0) || !(b > 0)) return null;
  return (Math.pow(b / a, 1 / years) - 1) * 100;
}

// ---------- NSE filings (announcements API; corporate-actions fallback) ----------
async function filings(symbol, actions) {
  return cached('filings:' + symbol, 3600e3, async () => {
    const url = 'https://www.nseindia.com/api/corporate-announcements?index=equities&symbol=' + encodeURIComponent(symbol);
    const r = await safe(() => fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://www.nseindia.com/companies-listing/corporate-filings-announcements' },
    }), null);
    if (r && r.ok) {
      const arr = await safe(() => r.json(), null);
      if (Array.isArray(arr) && arr.length) {
        return {
          source: 'NSE announcements',
          items: arr.slice(0, 10).map(a => ({
            date: a.an_dt || a.sort_date || '',
            title: a.desc || 'Announcement',
            text: a.attchmntText || '',
            link: a.attchmntFile || null,
          })),
        };
      }
    }
    return {
      source: 'Corporate actions (NSE announcements feed unavailable)',
      items: (actions || []).slice(-10).reverse().map(a => ({
        date: a.exDate, title: a.actionType || 'Corporate action', text: a.purpose || '',
        link: 'https://www.nseindia.com/companies-listing/corporate-filings-announcements?symbol=' + encodeURIComponent(symbol),
      })),
    };
  });
}

// ---------- assemble ----------
async function niftyBlock() {
  return cached('nifty', 180e3, async () => {
    const [quote, vix, valuation, breadth] = await Promise.all([
      safe(() => liveTool('cm_get_index_quote', { indexName: 'NIFTY 50' }), null),
      safe(() => liveTool('cm_get_index_quote', { indexName: 'INDIA VIX' }), null),
      safe(() => histTool('get_index_valuation', { indexName: 'Nifty 50', months: 60 }), null),
      safe(() => histTool('get_market_breadth', {}), null),
    ]);
    return { quote: quote && quote.index, vix: vix && vix.index, valuation, breadth };
  });
}

const PERIODS = [
  ['1 day', d => iso(new Date(d.getTime() - 86400e3))],
  ['1 week', d => iso(new Date(d.getTime() - 7 * 86400e3))],
  ['1 month', d => addMonths(iso(d), -1)],
  ['3 months', d => addMonths(iso(d), -3)],
  ['6 months', d => addMonths(iso(d), -6)],
  ['Year to date', d => (d.getUTCFullYear() - 1) + '-12-31'],
  ['1 year', d => addMonths(iso(d), -12)],
  ['3 years', d => addMonths(iso(d), -36)],
  ['5 years', d => addMonths(iso(d), -60)],
];

async function tickerBlock(symbol, nifty, idxSeries) {
  const [quoteRaw, rows, actionsRaw, fund] = await Promise.all([
    safe(() => liveTool('cm_get_stock_quote', { symbol }), null),
    stockHistory(symbol),
    safe(() => histTool('get_corporate_actions', { symbol }), null),
    screener(symbol),
  ]);
  const quote = quoteRaw && quoteRaw.stock;
  const actions = (actionsRaw && actionsRaw.actions) || [];
  const series = adjustedSeries(rows, actions);
  const price = quote ? quote.lastTradedPrice : (series.length ? series[series.length - 1].close : null);
  const today = new Date();

  const performance = PERIODS.map(([label, targetFn]) => {
    if (label === '1 day') {
      return {
        label,
        stock: quote ? quote.perChange : null,
        nifty: nifty.quote ? nifty.quote.percChange : null,
        baseDate: quote ? 'previous close' : null,
      };
    }
    const target = targetFn(today);
    const sBase = closeOnOrBefore(series, target);
    const nBase = closeOnOrBefore(idxSeries, target);
    const nNow = nifty.quote ? nifty.quote.last : (idxSeries.length ? idxSeries[idxSeries.length - 1].close : null);
    return {
      label,
      stock: sBase && price ? pct(price, sBase.close) : null,
      nifty: nBase && nNow ? pct(nNow, nBase.close) : null,
      baseDate: sBase ? sBase.date : null,
      niftyNote: !nBase ? 'Nifty history from MCP starts ' + (idxSeries[0] ? idxSeries[0].date : 'n/a') : null,
    };
  });

  // KPI helpers from adjusted series
  const closes = series.map(p => p.close);
  const sma = n => closes.length >= n ? closes.slice(-n).reduce((a, b) => a + b, 0) / n : null;
  const lastYear = series.slice(-252);
  const hi52 = lastYear.length ? Math.max(...lastYear.map(p => p.close)) : null;
  const lo52 = lastYear.length ? Math.min(...lastYear.map(p => p.close)) : null;
  const vols = series.slice(-30).map(p => p.volume).filter(Boolean);
  const avgVol30 = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : null;
  // beta / correlation / volatility from daily returns over last ~12 months
  const idxMap = new Map(idxSeries.map(p => [p.date, p.close]));
  const pairs = [];
  for (let i = 1; i < series.length; i++) {
    const d0 = series[i - 1].date, d1 = series[i].date;
    if (idxMap.has(d0) && idxMap.has(d1) && series[i - 1].close > 0) {
      pairs.push([series[i].close / series[i - 1].close - 1, idxMap.get(d1) / idxMap.get(d0) - 1]);
    }
  }
  const recent = pairs.slice(-245);
  let beta = null, correlation = null, volatility = null;
  if (recent.length > 30) {
    const mx = recent.reduce((a, p) => a + p[0], 0) / recent.length;
    const my = recent.reduce((a, p) => a + p[1], 0) / recent.length;
    let cov = 0, vx = 0, vy = 0;
    for (const [x, y] of recent) { cov += (x - mx) * (y - my); vx += (x - mx) ** 2; vy += (y - my) ** 2; }
    if (vy > 0) beta = cov / vy;
    if (vx > 0 && vy > 0) correlation = cov / Math.sqrt(vx * vy);
    volatility = Math.sqrt(vx / recent.length) * Math.sqrt(252) * 100;
  }
  const lastDividend = [...actions].reverse().find(a => /DIVIDEND/i.test(a.actionType || ''));

  return {
    symbol,
    quote,
    price,
    performance,
    kpis: {
      sma50: sma(50), sma200: sma(200),
      hi52, lo52,
      fromHighPct: hi52 && price ? pct(price, hi52) : null,
      rangePositionPct: hi52 && lo52 && price && hi52 > lo52 ? (price - lo52) / (hi52 - lo52) * 100 : null,
      volumeToday: quote ? quote.volume : null,
      avgVolume30: avgVol30,
      volumeMultiple: quote && avgVol30 ? quote.volume / avgVol30 : null,
      beta, correlation, volatilityPct: volatility,
      lastDividend: lastDividend ? { exDate: lastDividend.exDate, purpose: lastDividend.purpose } : null,
      corporateActionCount: actions.length,
    },
    fundamentals: fund && {
      ...fund,
      pb: fund.bookValue && price ? price / fund.bookValue : null,
      epsGrowth5y: cagr(fund.epsHistory, 5),
      epsGrowth10y: cagr(fund.epsHistory, 10),
    },
    filings: await filings(symbol, actions),
    historyFrom: series[0] ? series[0].date : null,
    historyTo: series.length ? series[series.length - 1].date : null,
  };
}

async function compare(symbols) {
  const [nifty, idxSeries] = await Promise.all([niftyBlock(), indexHistory()]);
  const tickers = await Promise.all(symbols.map(s => tickerBlock(s, nifty, idxSeries)));
  return { generatedAt: new Date().toISOString(), nifty, tickers };
}

async function chart(symbol, months) {
  const [rows, idxSeries, actionsRaw] = await Promise.all([
    stockHistory(symbol), indexHistory(),
    safe(() => histTool('get_corporate_actions', { symbol }), null),
  ]);
  const series = adjustedSeries(rows, (actionsRaw && actionsRaw.actions) || []);
  const cutoff = addMonths(iso(new Date()), -months);
  const stock = series.filter(p => p.date >= cutoff);
  const idx = idxSeries.filter(p => p.date >= cutoff);
  // downsample to ~400 points
  const thin = arr => {
    if (arr.length <= 400) return arr;
    const step = arr.length / 400, out = [];
    for (let i = 0; i < arr.length; i += step) out.push(arr[Math.floor(i)]);
    if (out[out.length - 1] !== arr[arr.length - 1]) out.push(arr[arr.length - 1]);
    return out;
  };
  return { symbol, stock: thin(stock), nifty: thin(idx.map(p => ({ date: p.date, close: p.close }))) };
}

// ---------- HTTP ----------
const indexHtml = () => fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(indexHtml());
    }
    if (url.pathname === '/api/compare') {
      const symbols = (url.searchParams.get('symbols') || '')
        .split(',').map(s => s.trim().toUpperCase()).filter(Boolean).slice(0, 3);
      if (!symbols.length) return json(400, { error: 'Pass ?symbols=HDFCBANK,ICICIBANK,RELIANCE' });
      return json(200, await compare(symbols));
    }
    if (url.pathname === '/api/chart') {
      const symbol = (url.searchParams.get('symbol') || '').trim().toUpperCase();
      const months = Math.min(60, Math.max(1, parseInt(url.searchParams.get('months') || '12', 10) || 12));
      if (!symbol) return json(400, { error: 'Pass ?symbol=HDFCBANK&months=12' });
      return json(200, await chart(symbol, months));
    }
    if (url.pathname === '/api/search') {
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) return json(200, []);
      const out = await safe(() => histTool('search_symbols', { query: q }), null);
      return json(200, out || []);
    }
    return json(404, { error: 'Not found' });
  } catch (e) {
    return json(500, { error: String(e && e.message || e) });
  }
});
server.listen(PORT, () => console.log('NSE Ticker Compare at http://localhost:' + PORT));
