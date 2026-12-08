# SolPerp — Perpetuals Terminal on Solana

SolPerp is a perpetual futures trading terminal for Solana markets, built for the
Solana Foundation **Perps and Prediction Markets** hackathon (December 2026).

It looks and behaves like a professional perps exchange — live chart, order book,
leverage, isolated margin, funding and liquidations — while being explicit about
scope: **paper trading on live prices**. Your Phantom wallet connects for identity
and SOL balance display; no real funds are traded and no on-chain execution is faked.

Under the hood it runs like a real perps protocol (Drift-style): every market has a
**virtual AMM (vAMM)** that prices and fills orders, and a **liquidity vault** that
acts as counterparty and earns the trading fees. You can trade against the curve
and provide liquidity to the vault.

## Markets

- **SOL-PERP**, **BTC-PERP**, **ETH-PERP** (wrapped BTC/ETH pricing via Jupiter)

## Features

- **Live prices** from the Jupiter Price API (Solana-native), polled every 2 seconds,
  with automatic fallback to CoinGecko and then to a clearly-labeled simulated feed —
  the UI never dies or shows NaN. The active source is always shown in the header.
- **Candlestick chart** with timeframe selector
  (**1m / 5m / 15m / 1h / 4h / 8h / 12h / 1d / 3d / 1w**), seeded with history
  from Coinbase (4h/8h/12h aggregated from 1h candles, 3d/1w from 1d candles),
  then kept live from ticks on every timeframe. Open-position entry prices are
  drawn on the chart.
- **Virtual AMM (vAMM)** per market: virtual base/quote reserves on a
  constant-product curve (`x·y = k`). Mark price comes from the curve, orders fill
  against it with real price impact, and the order book depth is derived from the
  curve — each level is the price/size needed to walk the curve that far.
- **Liquidity vault**: seeded with 1,000,000 paper USDC. Deposit paper USDC to
  become an LP, earn a share of taker fees, withdraw any time. The vault is the
  counterparty — trader profits are paid out of it, losses, liquidated margin and
  net funding flow back in, so TVL and share price move with trading activity.
- **Order panel**: Long/Short market orders, 1–50x leverage slider, size in USD or
  coin, percentage shortcuts, estimated entry / price impact / slippage vs index /
  liquidation price / margin / fee before you place the order.
- **Risk engine** (see math below): isolated margin, real-time unrealized PnL,
  margin-call warning toast when 20% of margin is consumed, liquidations, funding
  payments, trade history, account equity tracking. Paper balance starts at
  10,000 USDC and persists in `localStorage` (vault and LP shares included).
- **Phantom wallet connect** via `window.solana`, with SOL balance read from Solana
  mainnet RPC. Works fine without a wallet installed.

## How the vAMM and vault work

- **Reserves:** each market starts with a virtual quote reserve (SOL $5M, ETH $10M,
  BTC $20M) and base reserve set so `quote / base` equals the live index price.
- **Execution:** a long pays quote into the curve and receives base out; a short
  does the reverse. Fill price is the curve average, so bigger orders get worse
  prices — the order panel shows estimated **price impact** (vs mark) and
  **slippage** (vs index) before you submit. Closing trades back through the curve.
- **Peg / re-peg:** order flow pushes mark away from index. Every price tick the
  peg is pulled 12% of the way back toward the live index, so dislocations decay
  instead of drifting. The **funding rate** is derived from the remaining
  mark-vs-index premium (`premium / 3`, clamped to ±0.05% per 8h), like real venues.
- **Fees:** 0.05% taker fee on open and close, paid into the liquidity vault.
- **Vault accounting:** the vault holds paper USDC and issues shares
  (`share price = TVL / total shares`). Deposits mint shares at the current share
  price, withdrawals burn them. Fees, trader losses, liquidated margin and net
  funding increase TVL; trader profits are paid from it. Your LP share therefore
  earns (or loses) with the flow, exactly like an LP vault on a live protocol.
- Reserves are virtual (that is the point of a vAMM) and re-initialize from the
  index price on page load; account, positions, vault and LP shares persist.

## Risk engine math

- **Margin (isolated):** `margin = notional / leverage`, deducted from available
  balance together with the taker fee (`0.05%` of notional).
- **Unrealized PnL:** `side × (mark − entry) × size`, where `side` is +1 long / −1
  short and mark is the vAMM price.
- **Liquidation price** (maintenance margin rate 0.5%):
  - Long: `entry × (1 − 1/leverage + 0.005)`
  - Short: `entry × (1 + 1/leverage − 0.005)`
  When the mark crosses the liquidation price the position is unwound against the
  curve, its margin is forfeited to the vault, and the event is logged in History.
  A margin-call warning fires once when 20% of the margin is consumed.
- **Funding:** each market quotes an 8h funding rate from its mark premium. For
  demo purposes the charge is accelerated — applied every 60 seconds at
  `rate / 480` of notional. Longs pay when the rate is positive, and vice versa.
  Net funding settles against the vault. This is labeled in the UI.
- **Close:** realizes PnL through the curve minus the closing fee and returns
  margin to available balance; the vault settles the other side.
- Orders whose margin + fee exceed available balance are rejected with an explanation.

## Price sources

1. **Jupiter Price API v3** (`lite-api.jup.ag`) — primary, Solana-native.
2. **CoinGecko** public `simple/price` — fallback (throttled to avoid rate limits).
3. **Simulated ticks** around the last known price — last resort, badge turns red.

Chart history is seeded from Coinbase Exchange public candles; 24h high/low from
Coinbase stats. Order-book depth is derived from the vAMM curve. The ambient
recent-trades tape, open interest and 24h volume are simulated around the live
mark price; your own fills appear in the tape tagged "you".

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
- `app.js` — price feed, vAMM, liquidity vault, chart, risk engine, wallet

## Honest scope

Paper trading only. There is no on-chain program, no custody, and no real funds —
the AMM reserves and vault balances are virtual/paper, denominated in paper USDC.
What is real: the prices, the constant-product pricing and price-impact math, the
margin/liquidation/funding engine, the vault share accounting, and the wallet
connection. The natural next step is an Anchor program for margin accounts, the
vAMM and the vault on Solana devnet, with this terminal as the front end.
