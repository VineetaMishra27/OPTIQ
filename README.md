# OPTIQ — NSE Options Terminal v5

Real-time options terminal for NIFTY & BANKNIFTY built with pure Node.js.

## Features
- **Live prices** — NIFTY 50 + BANKNIFTY + India VIX every 3 minutes
- **Real NSE option chain** — actual OI, LTP, IV, volume per strike
- **Persistent OI** — saves chain to disk; serves stale data when NSE blocks
- **BANKNIFTY support** — switch symbols in the topbar (lot size auto-adjusts to 15)
- **Position tracker** — add positions, track live unrealised P&L, auto-saved to localStorage
- **P&L Builder** — multi-leg strategy builder with 6 quick-load strategies
- **IV Calculator** — Newton-Raphson implied vol solver + full BS Greeks
- **Alerts** — price move + VIX threshold alerts with browser notifications
- **Excel export** — option chain + positions to .xlsx
- **30-day candlestick chart** — OHLCV with volume bars
- **Mobile responsive** — works on phones and tablets

## Quick Start

```bash
node server.js
# Open http://localhost:3000
```
# OPTIQ — NSE Options Terminal

🔴 LIVE DEMO: https://web-production-e3f02.up.railway.app

Real-time NIFTY & BANKNIFTY options terminal...
No npm install needed. Zero external dependencies.

## Deploy to Railway (free)

```bash
git init && git add . && git commit -m "OPTIQ v5"
git remote add origin https://github.com/YOUR_USERNAME/OPTIQ.git
git push -u origin main
```
Then connect your GitHub repo on railway.app.

## API Endpoints

| Endpoint | Description |
|---|---|
| GET /api/health | Server status + persisted symbols |
| GET /api/batch?symbol=NIFTY | Live price + VIX |
| GET /api/history?symbol=NIFTY | 30-day OHLCV |
| GET /api/nse-chain?symbol=NIFTY | NSE option chain (persistent fallback) |
| GET /api/oi-status | Disk cache age for all symbols |

## Data Persistence

NSE option chain data is saved to `data/oi_nifty.json` and `data/oi_banknifty.json` every time a live fetch succeeds. If NSE blocks the next fetch, the server serves this saved data with a "DISK CACHE Xm" badge so you always know what you're looking at.

Position data is saved to browser `localStorage` and survives page refreshes.
