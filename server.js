/**
 *  ██████╗ ██████╗ ████████╗██╗ ██████╗
 * ██╔═══██╗██╔══██╗╚══██╔══╝██║██╔═══██╗
 * ██║   ██║██████╔╝   ██║   ██║██║   ██║
 * ██║   ██║██╔═══╝    ██║   ██║██║▄▄ ██║
 * ╚██████╔╝██║        ██║   ██║╚██████╔╝
 *  ╚═════╝ ╚═╝        ╚═╝   ╚═╝ ╚══▀▀═╝
 *
 * OPTIQ — Real-time NSE Options Terminal v5.0
 * Run:  node server.js
 * Open: http://localhost:3000
 *
 * Features:
 *  • Live NIFTY + BANKNIFTY prices (Yahoo Finance)
 *  • Real NSE option chain with OI, LTP, IV per strike
 *  • PERSISTENT OI — saves to disk, serves stale data when NSE blocks
 *  • 30-day OHLCV candlestick chart data
 *  • Smart in-memory + disk caching
 */

const http  = require('http');
const https = require('https');
const url   = require('url');
const path  = require('path');
const fs    = require('fs');

const PORT     = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

/* ════════════════════════════════════════
   PERSISTENT OI STORAGE
   Saves NSE chain data to disk so even when
   NSE blocks the scrape, we serve the last
   known good data with a timestamp.
════════════════════════════════════════ */
function oiFilePath(symbol) {
  return path.join(DATA_DIR, `oi_${symbol.toLowerCase()}.json`);
}

function saveOI(symbol, data) {
  try {
    const payload = { savedAt: new Date().toISOString(), data };
    fs.writeFileSync(oiFilePath(symbol), JSON.stringify(payload), 'utf8');
    console.log(`  [OI] Saved ${symbol} chain to disk (${data.strikes.length} strikes)`);
  } catch (e) {
    console.error('  [OI] Save failed:', e.message);
  }
}

function loadOI(symbol) {
  try {
    const fp = oiFilePath(symbol);
    if (!fs.existsSync(fp)) return null;
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const ageMs = Date.now() - new Date(raw.savedAt).getTime();
    const ageMin = Math.round(ageMs / 60000);
    console.log(`  [OI] Loaded ${symbol} from disk (${ageMin}m old)`);
    return { ...raw.data, stale: true, savedAt: raw.savedAt, ageMin };
  } catch (e) {
    return null;
  }
}

/* ════════════════════════════════════════
   HTTP HELPER
════════════════════════════════════════ */
function httpsGet(targetUrl, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const opts = {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/html, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Connection': 'keep-alive',
        ...extraHeaders,
      },
      timeout: 14000,
    };
    const req = https.get(targetUrl, opts, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return httpsGet(res.headers.location, extraHeaders).then(resolve).catch(reject);
      }
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data) });
        } catch (e) {
          reject(new Error(`Parse error (HTTP ${res.statusCode}): ${data.slice(0, 120)}`));
        }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out after 14s')); });
    req.on('error', reject);
  });
}

/* ════════════════════════════════════════
   YAHOO FINANCE
════════════════════════════════════════ */
async function yahooFetch(ticker, range, interval) {
  const ep = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${interval}&range=${range}`;
  const r = await httpsGet(ep);
  if (r.body.chart?.result?.[0]) return r.body.chart.result[0];
  throw new Error('No chart data from Yahoo');
}

/* ════════════════════════════════════════
   NSE SESSION MANAGEMENT
════════════════════════════════════════ */
let nseSession = { cookies: '', expires: 0 };

async function getNSECookies() {
  if (nseSession.cookies && Date.now() < nseSession.expires) return nseSession.cookies;
  console.log('  [NSE] Refreshing session cookies…');
  const r = await httpsGet('https://www.nseindia.com', {
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
  });
  const rawCookies = r.headers['set-cookie'] || [];
  const cookieStr = rawCookies.map(c => c.split(';')[0]).join('; ');
  nseSession = { cookies: cookieStr, expires: Date.now() + 4 * 60000 };
  console.log(`  [NSE] Got ${rawCookies.length} cookies`);
  return cookieStr;
}

async function fetchNSEChainRaw(symbol) {
  const cookies = await getNSECookies();
  const r = await httpsGet(
    `https://www.nseindia.com/api/option-chain-indices?symbol=${symbol}`,
    {
      'Referer': 'https://www.nseindia.com/option-chain',
      'Cookie': cookies,
      'X-Requested-With': 'XMLHttpRequest',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Site': 'same-origin',
    }
  );
  if (!r.body.records?.data) throw new Error('Invalid NSE response — possible block or session expired');
  return r.body;
}

function parseNSEChain(raw) {
  const spot   = raw.records.underlyingValue;
  const expiry = raw.records.expiryDates[0];
  const expiries = raw.records.expiryDates.slice(0, 4); // next 4 expiries
  const strikes = [];

  for (const item of raw.records.data) {
    if (item.expiryDate !== expiry) continue;
    const ce = item.CE || {}, pe = item.PE || {};
    strikes.push({
      strike:   item.strikePrice,
      ce_ltp:   ce.lastPrice             || 0,
      ce_oi:    ce.openInterest          || 0,
      ce_chgOI: ce.changeinOpenInterest  || 0,
      ce_vol:   ce.totalTradedVolume     || 0,
      ce_iv:    ce.impliedVolatility     || 0,
      pe_ltp:   pe.lastPrice             || 0,
      pe_oi:    pe.openInterest          || 0,
      pe_chgOI: pe.changeinOpenInterest  || 0,
      pe_vol:   pe.totalTradedVolume     || 0,
      pe_iv:    pe.impliedVolatility     || 0,
    });
  }

  const tCE = strikes.reduce((s, r) => s + r.ce_oi, 0);
  const tPE = strikes.reduce((s, r) => s + r.pe_oi, 0);

  // Compute max pain
  let minPain = Infinity, maxPainStrike = strikes[0]?.strike || spot;
  for (const pivot of strikes) {
    let pain = 0;
    for (const s of strikes) {
      pain += Math.max(0, pivot.strike - s.strike) * s.pe_oi;
      pain += Math.max(0, s.strike - pivot.strike) * s.ce_oi;
    }
    if (pain < minPain) { minPain = pain; maxPainStrike = pivot.strike; }
  }

  return {
    spot, expiry, expiries, strikes,
    pcr:        tCE > 0 ? +(tPE / tCE).toFixed(3) : 1,
    totalCeOI:  tCE,
    totalPeOI:  tPE,
    maxPain:    maxPainStrike,
    stale:      false,
    savedAt:    new Date().toISOString(),
    ageMin:     0,
  };
}

/* ════════════════════════════════════════
   SMART NSE FETCH — live first, disk fallback
════════════════════════════════════════ */
const memCache = {};
function memCached(key, ttlMs, fn) {
  const now = Date.now();
  if (memCache[key] && now < memCache[key].exp) return Promise.resolve(memCache[key].data);
  return fn().then(data => { memCache[key] = { data, exp: now + ttlMs }; return data; });
}

async function getChain(symbol) {
  // 1. Try memory cache (90s)
  if (memCache[`nse-${symbol}`] && Date.now() < memCache[`nse-${symbol}`].exp) {
    return memCache[`nse-${symbol}`].data;
  }

  // 2. Try live NSE fetch
  try {
    const raw   = await fetchNSEChainRaw(symbol);
    const chain = parseNSEChain(raw);
    // Save to disk immediately on every successful fetch
    saveOI(symbol, chain);
    memCache[`nse-${symbol}`] = { data: chain, exp: Date.now() + 90000 };
    return chain;
  } catch (liveErr) {
    console.warn(`  [NSE] Live fetch failed (${liveErr.message}) — trying disk cache…`);

    // 3. Fall back to disk
    const diskData = loadOI(symbol);
    if (diskData) {
      memCache[`nse-${symbol}`] = { data: diskData, exp: Date.now() + 30000 };
      return diskData;
    }

    throw new Error(`NSE unavailable and no disk cache for ${symbol}`);
  }
}

/* ════════════════════════════════════════
   HTTP SERVER
════════════════════════════════════════ */
const server = http.createServer(async (req, res) => {
  const parsed   = url.parse(req.url, true);
  const pathname = parsed.pathname;
  const ts       = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' });

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  console.log(`[${ts}] ${req.method} ${pathname}`);

  const json = (data, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  /* ── /api/health ── */
  if (pathname === '/api/health') {
    const diskFiles = fs.readdirSync(DATA_DIR).filter(f => f.startsWith('oi_'));
    json({
      status: 'ok', version: '5.0', time: new Date().toISOString(),
      port: PORT, persistedSymbols: diskFiles.map(f => f.replace('oi_','').replace('.json','').toUpperCase()),
    });
    return;
  }

  /* ── /api/batch — NIFTY + BANKNIFTY + VIX ── */
  if (pathname === '/api/batch') {
    const symbol = (parsed.query.symbol || 'NIFTY').toUpperCase();
    const yahooTicker = symbol === 'BANKNIFTY' ? '^NSEBANK' : '^NSEI';
    const [idx, vix] = await Promise.allSettled([
      memCached(`yahoo-${symbol}`, 60000, () => yahooFetch(yahooTicker, '1d', '1m')),
      memCached('vix',             60000, () => yahooFetch('^INDIAVIX', '1d', '1m')),
    ]);
    json({
      index: idx.status === 'fulfilled' ? { ok: true, data: idx.value } : { ok: false, error: idx.reason.message },
      vix:   vix.status === 'fulfilled' ? { ok: true, data: vix.value } : { ok: false, error: vix.reason.message },
    });
    return;
  }

  /* ── /api/history — 30-day OHLCV ── */
  if (pathname === '/api/history') {
    const symbol = (parsed.query.symbol || 'NIFTY').toUpperCase();
    const yahooTicker = symbol === 'BANKNIFTY' ? '^NSEBANK' : '^NSEI';
    try {
      const data = await memCached(`hist-${symbol}`, 300000, () => yahooFetch(yahooTicker, '1mo', '1d'));
      json({ ok: true, data });
    } catch (e) { json({ ok: false, error: e.message }); }
    return;
  }

  /* ── /api/nse-chain — NSE option chain with persistent fallback ── */
  if (pathname === '/api/nse-chain') {
    const symbol = (parsed.query.symbol || 'NIFTY').toUpperCase();
    try {
      const chain = await getChain(symbol);
      json({ ok: true, ...chain });
    } catch (e) {
      console.error('  [Chain] Complete failure:', e.message);
      json({ ok: false, error: e.message });
    }
    return;
  }

  /* ── /api/oi-status — check disk cache age ── */
  if (pathname === '/api/oi-status') {
    const symbols = ['NIFTY', 'BANKNIFTY'];
    const status = {};
    for (const sym of symbols) {
      const fp = oiFilePath(sym);
      if (fs.existsSync(fp)) {
        const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
        const ageMin = Math.round((Date.now() - new Date(raw.savedAt).getTime()) / 60000);
        status[sym] = { saved: true, savedAt: raw.savedAt, ageMin, strikes: raw.data?.strikes?.length || 0 };
      } else {
        status[sym] = { saved: false };
      }
    }
    json({ ok: true, status });
    return;
  }

  /* ── Static files ── */
  let fp = pathname === '/' ? '/index.html' : pathname;
  fp = path.join(__dirname, 'public', fp);
  fs.readFile(fp, (err, content) => {
    if (err) { res.writeHead(404); res.end('404 Not Found'); return; }
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.js':   'application/javascript',
      '.css':  'text/css',
      '.json': 'application/json',
      '.png':  'image/png',
      '.ico':  'image/x-icon',
    }[path.extname(fp)] || 'text/plain';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(content);
  });
});

server.listen(PORT, () => {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║    ██████╗ ██████╗ ████████╗██╗ ██████╗         ║');
  console.log('║   ██╔═══██╗██╔══██╗╚══██╔══╝██║██╔═══██╗        ║');
  console.log('║   ██║   ██║██████╔╝   ██║   ██║██║   ██║        ║');
  console.log('║   ██║   ██║██╔═══╝    ██║   ██║██║▄▄ ██║        ║');
  console.log('║   ╚██████╔╝██║        ██║   ██║╚██████╔╝        ║');
  console.log('║    ╚═════╝ ╚═╝        ╚═╝   ╚═╝ ╚══▀▀═╝  v5.0  ║');
  console.log('╠══════════════════════════════════════════════════╣');
  console.log(`║   http://localhost:${PORT}                           ║`);
  console.log('╠══════════════════════════════════════════════════╣');
  console.log('║   /api/health        server status               ║');
  console.log('║   /api/batch         NIFTY/BANKNIFTY + VIX       ║');
  console.log('║   /api/history       30-day OHLCV chart          ║');
  console.log('║   /api/nse-chain     NSE chain (persistent OI)   ║');
  console.log('║   /api/oi-status     disk cache status           ║');
  console.log('╚══════════════════════════════════════════════════╝\n');
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} already in use. Try: PORT=3001 node server.js\n`);
  } else console.error('Server error:', err);
  process.exit(1);
});
