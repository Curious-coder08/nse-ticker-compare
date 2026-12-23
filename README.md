# NSE Ticker Compare

A small, zero-dependency web page for comparing three NSE-listed stocks side by side,
built on the National Stock Exchange of India's free MCP (Model Context Protocol) data servers.

Enter any three NSE tickers and get a tab per ticker with:

- **Live price** (1–3 minutes delayed) with open / high / low / previous close / volume
- **Nifty 50 context row** — Price to Earnings and Price to Book with percentile vs their own
  history, dividend yield, advance/decline breadth, India VIX
- **Price performance vs Nifty 50** — 1 day, 1 week, 1 month, 3 months, 6 months,
  year to date, 1 year, 3 years, 5 years, with the difference in percentage points
- **Price chart** — stock vs Nifty 50 rebased to 100, 1 month to 5 years, hover for values
- **Key indicators** — Price to Earnings, Price to Book, return on equity, dividend yield,
  trend vs 50/200-day averages, 52-week range position, momentum, beta/correlation/volatility,
  volume vs 30-day average, last dividend
- **Editable DCF and reverse DCF** — growth, discount rate, terminal growth and exit multiple
  are yours to change; includes a sensitivity table, the growth rate the current price implies,
  and a justified Price to Book check (more meaningful than DCF for banks)
- **Last 10 filings** — clickable links to the actual filing PDFs on NSE's archives

## Run it

Requires Node.js 18 or newer. No packages to install.

```bash
node server.js
```

Then open <http://localhost:3000>. Set `PORT` in the environment to use a different port.

The example tickers shown on load (HDFCBANK, ICICIBANK, RELIANCE) are just examples —
type any NSE symbols and press Fetch. Your last tickers are remembered in your browser.

## How it works

`server.js` is a plain Node HTTP server (built-in `http` and `fetch` only). It talks to:

| Source | Used for |
|---|---|
| `https://mcp.nseindia.in/cmmkt/mcp` | Live stock and index quotes |
| `https://mcp.nseindia.in/bhavcopy/cm/mcp` | Price history, index valuation, breadth, corporate actions |
| NSE announcements API | Last 10 filings with PDF links |
| [Screener.in](https://www.screener.in) company pages | Price to Earnings, book value, ROE, dividend yield, EPS history |

The frontend is a single static page (`public/index.html`, no libraries; the chart is
hand-drawn on a canvas). Responses are cached briefly server-side (quotes ~3 minutes,
history ~6 hours, fundamentals ~24 hours) to be gentle on the sources.

API endpoints, if you want the JSON directly:

- `GET /api/compare?symbols=HDFCBANK,ICICIBANK,RELIANCE`
- `GET /api/chart?symbol=HDFCBANK&months=12`
- `GET /api/search?q=HDFC`

## Caveats — read these

- **Delayed data.** Live quotes are delayed 1–3 minutes. This is not a trading terminal.
- **History limits.** NSE MCP stock history goes back about 5 years; index history only
  about 2 years, so 3-year and 5-year Nifty comparisons show as unavailable rather than
  being estimated.
- **Adjustments.** Stock price history from MCP is unadjusted; this app adjusts closes for
  splits and bonus issues using NSE corporate-action factors. Dividends are not reinvested
  in return calculations.
- **DCF is a model, not a verdict.** It treats earnings per share as a cash-flow proxy
  (there is no free-cash-flow feed in these sources), and every assumption is editable.
  Outputs are only as good as the inputs.
- **Not investment advice.** Nothing here is a recommendation to buy or sell anything.
- **Terms of use.** NSE's MCP servers are provided for information and learning, not for
  real-time trading, investment advice, or commercial products. Screener.in data is shown
  with attribution and cached daily; respect their terms if you deploy this publicly.

## Files

- `server.js` — the whole backend
- `public/index.html` — the whole frontend
- `LICENSE` — MIT

## License

MIT — see [LICENSE](LICENSE).
