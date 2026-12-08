# SolPerp — Perpetuals Terminal on Solana

SolPerp is a perpetual futures trading terminal for Solana markets, built for the
Solana Foundation **Perps and Prediction Markets** hackathon (December 2026).

It looks and behaves like a professional perps exchange — live chart, order book,
leverage, isolated margin, funding and liquidations — while being explicit about
scope: **paper trading on live prices**. Your Phantom wallet connects for identity
and SOL balance display; no real funds are traded and no on-chain execution is faked.

## Markets

- **SOL-PERP**, **BTC-PERP**, **ETH-PERP** (wrapped BTC/ETH pricing via Jupiter)

## Features

- **Live prices** from the Jupiter Price API (Solana-native), polled every 2 seconds,
  with automatic fallback to CoinGecko and then to a clearly-labeled simulated feed —
  the UI never dies or shows NaN. The active source is always shown in the header.
- **Candlestick chart** (1m) seeded with recent history from Coinbase, then built
  from live ticks. Open-position entry prices are drawn on the chart.
- **Order book** with simulated depth around the mark price, spread display, and a
  recent-trades feed.
- **Order panel**: Long/Short market orders, 1–50x leverage slider, size in USD or
  coin, percentage shortcuts, estimated entry / liquidation price / margin / fee
  before you place the order.
- **Risk engine** (see math below): isolated margin, real-time unrealized PnL,
  liquidations, funding payments, trade history, account equity tracking.
  Paper balance starts at 10,000 USDC and persists in `localStorage`.
- **Phantom wallet connect** via `window.solana`, with SOL balance read from Solana
  mainnet RPC. Works fine without a wallet installed.

## Risk engine math

- **Margin (isolated):** `margin = notional / leverage`, deducted from available
  balance together with the taker fee (`0.035%` of notional).
- **Execution:** market orders fill at mark price ± 2 bps adverse slippage.
  Mark price is an EMA of the index (Jupiter) price.
- **Unrealized PnL:** `side × (mark − entry) × size`, where `side` is +1 long / −1 short.
- **Liquidation price** (maintenance margin rate 0.5%):
  - Long: `entry × (1 − 1/leverage + 0.005)`
  - Short: `entry × (1 + 1/leverage − 0.005)`
  When the mark crosses the liquidation price the position is closed and its
  margin is lost; the event is logged in History.
- **Funding:** each market quotes an 8h funding rate. For demo purposes the charge
  is accelerated — applied every 60 seconds at `rate / 480` of notional. Longs pay
  shorts when the rate is positive, and vice versa. This is labeled in the UI.
- **Close:** realizes PnL minus the closing fee and returns margin to available balance.
- Orders whose margin + fee exceed available balance are rejected with an explanation.

## Price sources

1. **Jupiter Price API v3** (`lite-api.jup.ag`) — primary, Solana-native.
2. **CoinGecko** public `simple/price` — fallback (throttled to avoid rate limits).
3. **Simulated ticks** around the last known price — last resort, badge turns red.

Chart history is seeded from Coinbase Exchange public candles; 24h high/low from
Coinbase stats. Order-book depth, recent trades, open interest and 24h volume are
simulated around the live mark price and labeled as such in the UI.

## Run locally

No build step, no dependencies, no CDN. Any static server works:

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

Or deploy the folder as-is to GitHub Pages / Vercel / Netlify.

## Files

- `index.html` — layout
- `styles.css` — dark terminal theme, responsive
- `app.js` — price feed, chart, order book simulation, risk engine, wallet

## Honest scope

Paper trading only. There is no on-chain program, no custody, and no real order
matching — the order book is simulated depth. What is real: the prices, the margin
and liquidation math, the funding charges, and the wallet connection. The natural
next step is an Anchor program for margin accounts and settlement on Solana devnet,
with this terminal as the front end.
