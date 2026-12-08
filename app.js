'use strict';
/* SolPerp — perpetuals terminal (paper trading on live prices) */

const MARKETS = [
  { id:'SOL', pair:'SOL-PERP', coin:'SOL', jup:'So11111111111111111111111111111111111111112',
    cg:'solana', cb:'SOL-USD', priceDec:2, sizeDec:2, oiBase:184_000_000, volBase:96_000_000,
    quoteDepth:5_000_000 },
  { id:'BTC', pair:'BTC-PERP', coin:'BTC', jup:'3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
    cg:'bitcoin', cb:'BTC-USD', priceDec:1, sizeDec:4, oiBase:912_000_000, volBase:640_000_000,
    quoteDepth:20_000_000 },
  { id:'ETH', pair:'ETH-PERP', coin:'ETH', jup:'7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
    cg:'ethereum', cb:'ETH-USD', priceDec:2, sizeDec:3, oiBase:438_000_000, volBase:310_000_000,
    quoteDepth:10_000_000 },
];
const FEE_RATE = 0.0005;           // 0.05% taker, paid into the liquidity vault
const MMR = 0.005;                 // maintenance margin rate 0.5%
const FUNDING_INTERVAL_MS = 60_000; // demo-accelerated funding charge
const START_BALANCE = 10_000;
const VAULT_SEED = 1_000_000;      // paper USDC seeded into the liquidity vault
const REPEG_ALPHA = 0.12;          // vAMM peg pull toward index per tick
const TFS = [60,300,900,3600,14400,28800,43200,86400,259200,604800];
const TF_LABEL = {60:'1m',300:'5m',900:'15m',3600:'1h',14400:'4h',28800:'8h',
  43200:'12h',86400:'1d',259200:'3d',604800:'1w'};

const $ = id => document.getElementById(id);
const clamp = (v,a,b)=>Math.min(b,Math.max(a,v));
function fmtPrice(m,v){ if(!isFinite(v)) return '—';
  return v.toLocaleString('en-US',{minimumFractionDigits:m.priceDec,maximumFractionDigits:m.priceDec}); }
function fmtUsd(v,dec=2){ if(!isFinite(v)) return '—';
  return v.toLocaleString('en-US',{minimumFractionDigits:dec,maximumFractionDigits:dec}); }
function fmtSigned(v,dec=2){ if(!isFinite(v)) return '—';
  return (v>=0?'+':'−') + fmtUsd(Math.abs(v),dec); }
function fmtCompact(v){ if(!isFinite(v)) return '—';
  if(v>=1e9) return '$'+(v/1e9).toFixed(2)+'B';
  if(v>=1e6) return '$'+(v/1e6).toFixed(1)+'M';
  if(v>=1e3) return '$'+(v/1e3).toFixed(1)+'K';
  return '$'+v.toFixed(0); }
function fmtTime(ts){ const d=new Date(ts);
  return [d.getHours(),d.getMinutes(),d.getSeconds()].map(n=>String(n).padStart(2,'0')).join(':'); }

/* ---------------- state ---------------- */
const marketState = {};
for (const m of MARKETS) marketState[m.id] = {
  def:m, index:0, mark:0, prevMark:0, change24h:null, high24h:0, low24h:0,
  funding8h:0, oi:m.oiBase, vol:m.volBase, lastTickAt:0,
  candlesByTf:Object.fromEntries(TFS.map(tf=>[tf,[]])),
  amm:null, // {base, quote} virtual reserves, set on first index tick
};
let currentId = 'SOL';
let timeframe = 60; // selected chart timeframe, seconds
let side = 'long';
let leverage = 10;
let feedSource = 'connecting'; // jupiter | coinbase | coingecko | simulated
let feedFailures = 0;
let nextFundingAt = Date.now() + FUNDING_INTERVAL_MS;

function freshVault(){
  return { balance:VAULT_SEED, totalShares:VAULT_SEED, userShares:0, feesEarned:0 };
}
function freshAccount(){
  return { version:2, cash:START_BALANCE, realized:0, positions:[], history:[],
    vault:freshVault() };
}
let account = freshAccount();
function saveAccount(){ try{ localStorage.setItem('solperp-v1', JSON.stringify(account)); }catch(e){} }
function loadAccount(){
  try{
    const raw = localStorage.getItem('solperp-v1'); if(!raw) return;
    const a = JSON.parse(raw);
    if (a && isFinite(a.cash) && Array.isArray(a.positions) && Array.isArray(a.history)){
      account = a;
      // migrate v1 state: add the liquidity vault without touching balances
      const v = a.vault;
      if (!v || !isFinite(v.balance) || !isFinite(v.totalShares) ||
          !isFinite(v.userShares) || !(v.totalShares>0)) account.vault = freshVault();
      if (!isFinite(account.vault.feesEarned)) account.vault.feesEarned = 0;
      account.version = 2;
    }
  }catch(e){}
}
loadAccount();
const V = ()=>account.vault;
function vaultSharePrice(){ const v=V(); return v.totalShares>0 ? v.balance/v.totalShares : 1; }
function userLpValue(){ return V().userShares * vaultSharePrice(); }

const cur = ()=>marketState[currentId];
const markOf = id => marketState[id].mark;

/* ---------------- toasts ---------------- */
function toast(title, body, kind){
  const el=document.createElement('div');
  el.className='toast'+(kind?' '+kind:'');
  const t=document.createElement('strong'); t.textContent=title;
  const s=document.createElement('span'); s.textContent=body||'';
  el.append(t,s); $('toasts').appendChild(el);
  setTimeout(()=>{ el.style.opacity='0'; el.style.transition='opacity .3s';
    setTimeout(()=>el.remove(),320); }, 4200);
}

/* ---------------- virtual AMM (vAMM) ----------------
   Each market has virtual base/quote reserves on a constant-product curve
   (base * quote = k), Drift-style. Mark price = quote / base. Orders trade
   against the curve, so size moves the price (real price impact). The peg is
   pulled toward the live index price every tick (re-peg), and the funding
   rate is derived from the mark-vs-index premium, so order-flow dislocations
   decay back to reality instead of drifting forever. */
function ammInit(s, price){
  s.amm = { base:s.def.quoteDepth/price, quote:s.def.quoteDepth };
}
function ammMark(s){ return s.amm && s.amm.base>0 ? s.amm.quote/s.amm.base : 0; }
function ammRepeg(s){
  if(!s.amm || !(s.index>0)) return;
  const targetQuote = s.amm.base * s.index; // quote reserve that prices mark = index
  s.amm.quote += (targetQuote - s.amm.quote) * REPEG_ALPHA;
}
/* Quote opening a position of `notional` USD against the curve (no mutation).
   Long: quote in, base out. Short: base in, quote out = notional. */
function ammQuoteOpen(s, side_, notional){
  if(!s.amm || !(notional>0)) return null;
  const {base:x, quote:y} = s.amm, k = x*y, mark = y/x;
  let size, exec;
  if(side_==='long'){
    size = x - k/(y+notional);
    exec = notional/size;
  }else{
    if(notional >= y*0.9) return null; // curve cannot pay out that much quote
    size = k/(y-notional) - x;
    exec = notional/size;
  }
  if(!(size>0) || !isFinite(exec)) return null;
  return { size, exec,
    impact:(exec/mark-1)*100,                       // vs current mark, %
    slippage:(s.index>0 ? (exec/s.index-1)*100 : 0) }; // vs index, %
}
function ammExecuteOpen(s, side_, notional){
  const q = ammQuoteOpen(s, side_, notional); if(!q) return null;
  if(side_==='long'){ s.amm.base -= q.size; s.amm.quote += notional; }
  else { s.amm.base += q.size; s.amm.quote -= notional; }
  s.prevMark = s.mark; s.mark = ammMark(s);
  return q;
}
/* Quote closing position p against the curve (no mutation).
   Long close sells base back; short close buys base back. */
function ammQuoteClose(s, p){
  if(!s.amm) return null;
  const {base:x, quote:y} = s.amm, k = x*y;
  let quoteFlow, exit;
  if(p.side==='long'){
    quoteFlow = y - k/(x+p.size);        // quote received
    exit = quoteFlow/p.size;
    return { exit, pnl:quoteFlow - p.size*p.entry };
  }
  if(p.size >= x*0.9) return null;
  quoteFlow = k/(x-p.size) - y;          // quote paid to buy back
  exit = quoteFlow/p.size;
  return { exit, pnl:p.size*p.entry - quoteFlow };
}
function ammExecuteClose(s, p){
  const q = ammQuoteClose(s, p); if(!q) return null;
  if(p.side==='long'){ s.amm.base += p.size; s.amm.quote -= q.exit*p.size; }
  else { s.amm.base -= p.size; s.amm.quote += q.exit*p.size; }
  s.prevMark = s.mark; s.mark = ammMark(s);
  return q;
}
/* Order-book levels derived from the curve: the price/size needed to walk
   the curve to each level. Cumulative size is base amount traded. */
function ammBookLevels(s, dir, rows){
  if(!s.amm) return [];
  const {base:x, quote:y} = s.amm, k = x*y, mark = y/x;
  const levels=[]; let prevCum=0;
  for(let i=1;i<=rows;i++){
    const mult = 1 + dir*0.00025*Math.pow(i,1.35);
    const price = mark*mult;
    const baseAtPrice = Math.sqrt(k/price);
    const cum = Math.abs(baseAtPrice - x);
    levels.push({ price, size:Math.max(0,cum-prevCum), total:cum });
    prevCum = cum;
  }
  return levels;
}

/* ---------------- price feed ---------------- */
async function fetchJupiter(){
  const ids = MARKETS.map(m=>m.jup).join(',');
  const r = await fetch('https://lite-api.jup.ag/price/v3?ids='+ids, {cache:'no-store'});
  if(!r.ok) throw new Error('jupiter '+r.status);
  const d = await r.json();
  let ok=false;
  for (const m of MARKETS){
    const row = d[m.jup];
    if (row && row.usdPrice>0){
      applyTick(m.id, row.usdPrice);
      if (isFinite(row.priceChange24h)) marketState[m.id].change24h = row.priceChange24h;
      ok=true;
    }
  }
  if(!ok) throw new Error('jupiter empty');
  return 'jupiter';
}
async function fetchCoinGecko(){
  const ids = MARKETS.map(m=>m.cg).join(',');
  const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids='+ids+
    '&vs_currencies=usd&include_24hr_change=true', {cache:'no-store'});
  if(!r.ok) throw new Error('coingecko '+r.status);
  const d = await r.json(); let ok=false;
  for (const m of MARKETS){
    const row=d[m.cg];
    if(row && row.usd>0){ applyTick(m.id,row.usd);
      if(isFinite(row.usd_24h_change)) marketState[m.id].change24h=row.usd_24h_change; ok=true; }
  }
  if(!ok) throw new Error('coingecko empty');
  return 'coingecko';
}
function simulateTick(){
  for (const m of MARKETS){
    const s=marketState[m.id]; if(!(s.index>0)) continue;
    const drift=(Math.random()-0.5)*0.0006;
    applyTick(m.id, s.index*(1+drift));
  }
}
let lastCoinGeckoAt = 0, jupiterCooldownUntil = 0, lastLiveAt = 0;
async function pollPrices(){
  const now = Date.now();
  if (now >= jupiterCooldownUntil){
    try{
      feedSource = await fetchJupiter(); feedFailures = 0; lastLiveAt = now;
      updateFeedBadge(); return;
    }catch(e1){
      feedFailures++;
      jupiterCooldownUntil = now + 6000; // back off, avoid rate-limit storms
    }
  }
  if (feedFailures >= 2 && now - lastCoinGeckoAt >= 20000){
    lastCoinGeckoAt = now;
    try{ feedSource = await fetchCoinGecko(); lastLiveAt = now;
      updateFeedBadge(); return; }
    catch(e2){ /* fall through to simulation */ }
  }
  if (cur().index > 0){
    simulateTick(); // micro-ticks keep the UI alive between live polls
    if (now - lastLiveAt > 20000) feedSource = 'simulated';
  }
  updateFeedBadge();
}
function updateFeedBadge(){
  const b=$('feedBadge');
  const map={ jupiter:['LIVE · JUPITER','live'], coingecko:['LIVE · COINGECKO','live'],
    simulated:['SIMULATED FEED','sim'], connecting:['CONNECTING…',''] };
  const [label,cls]=map[feedSource]||map.connecting;
  b.textContent=label; b.className='feed-badge '+cls;
}

function applyTick(id, price){
  if(!(price>0) || !isFinite(price)) return;
  const s=marketState[id];
  s.index=price;
  s.prevMark=s.mark;
  if(!s.amm) ammInit(s, price);
  else ammRepeg(s); // pull the peg toward the live index
  s.mark = ammMark(s);
  // funding from mark-vs-index premium (8h rate), clamped like real venues
  const premium = (s.mark-price)/price;
  s.funding8h = clamp(premium/3, -0.0005, 0.0005);
  s.lastTickAt=Date.now();
  if(!s.high24h || price>s.high24h) s.high24h=price;
  if(!s.low24h || price<s.low24h) s.low24h=price;
  // candle aggregation for every timeframe, so switching TF stays live
  const nowMs=Date.now();
  for(const tf of TFS){
    const bucket=Math.floor(nowMs/(tf*1000))*(tf*1000);
    const arr=s.candlesByTf[tf], last=arr[arr.length-1];
    if(last && last.t===bucket){
      last.h=Math.max(last.h,price); last.l=Math.min(last.l,price); last.c=price;
    } else {
      arr.push({t:bucket,o:price,h:price,l:price,c:price});
      if(arr.length>300) arr.splice(0,arr.length-300);
    }
  }
  checkLiquidations(id);
}

/* seed chart history per timeframe + 24h stats from Coinbase (best effort).
   Coinbase granularities cover 60/300/900/3600/86400; 4h/8h/12h are
   aggregated from paged 1h history, 3d/1w from paged 1d history. */
async function fetchCandles(m, gran, count){
  const byT=new Map();
  let end=Date.now();
  const iso=ms=>new Date(ms).toISOString().replace(/\.\d+Z$/,'Z');
  // Coinbase caps each response at 300 candles, so page backwards in chunks.
  for(let page=0; page<Math.ceil(count/290)+1 && byT.size<count; page++){
    const want=Math.min(290, count-byT.size);
    const start=end-want*gran*1000;
    const r=await fetch('https://api.exchange.coinbase.com/products/'+m.cb+
      '/candles?granularity='+gran+'&start='+iso(start)+'&end='+iso(end));
    if(!r.ok) break;
    const rows=await r.json();
    if(!Array.isArray(rows)||!rows.length) break;
    for(const rw of rows)
      byT.set(rw[0]*1000,{t:rw[0]*1000,l:rw[1],h:rw[2],o:rw[3],c:rw[4]});
    end=start;
  }
  return [...byT.values()].sort((a,b)=>a.t-b.t).slice(-count);
}
function storeSeed(m, tf, seeded){
  if(!seeded.length) return;
  const s=marketState[m.id];
  const liveBucket=Math.floor(Date.now()/(tf*1000))*(tf*1000);
  s.candlesByTf[tf]=seeded.filter(c=>c.t<liveBucket).concat(
    s.candlesByTf[tf].filter(c=>c.t>=liveBucket));
}
async function seedTf(m, tf){
  try{
    const seeded=await fetchCandles(m,tf,240);
    storeSeed(m,tf,seeded);
    const s=marketState[m.id];
    if(tf===60 && seeded.length && !(s.index>0))
      applyTick(m.id, seeded[seeded.length-1].c);
  }catch(e){/* history is optional */}
}
function aggregateTf(m, src, tf){
  if(!src.length) return;
  const s=marketState[m.id], span=tf*1000;
  const liveBucket=Math.floor(Date.now()/span)*span;
  const buckets=new Map();
  for(const c of src){
    const t=Math.floor(c.t/span)*span;
    if(t>=liveBucket) continue; // live bucket is built from ticks
    const b=buckets.get(t);
    if(!b) buckets.set(t,{t,o:c.o,h:c.h,l:c.l,c:c.c});
    else { b.h=Math.max(b.h,c.h); b.l=Math.min(b.l,c.l); b.c=c.c; }
  }
  s.candlesByTf[tf]=[...buckets.values()].sort((a,b)=>a.t-b.t).concat(
    s.candlesByTf[tf].filter(c=>c.t>=liveBucket));
}
async function seedMarket(m){
  const s=marketState[m.id];
  await Promise.all([
    ...[60,300,900].map(tf=>seedTf(m,tf)),
    // deep 1h history (fills 90 x 12h) and deep 1d history (fills 90 x 1w);
    // the tail of each also seeds the native 1h / 1d chart
    (async()=>{ try{
      const hourly=await fetchCandles(m,3600,1092);
      storeSeed(m,3600,hourly.slice(-240));
      for(const tf of [14400,28800,43200]) aggregateTf(m,hourly,tf);
    }catch(e){/* history is optional */} })(),
    (async()=>{ try{
      const daily=await fetchCandles(m,86400,637);
      storeSeed(m,86400,daily.slice(-240));
      for(const tf of [259200,604800]) aggregateTf(m,daily,tf);
    }catch(e){/* history is optional */} })(),
  ]);
  try{
    const r=await fetch('https://api.exchange.coinbase.com/products/'+m.cb+'/stats');
    if(r.ok){ const d=await r.json();
      const hi=parseFloat(d.high), lo=parseFloat(d.low);
      if(hi>0) s.high24h=Math.max(s.high24h,hi);
      if(lo>0) s.low24h=s.low24h?Math.min(s.low24h,lo):lo;
    }
  }catch(e){/* optional */}
}

/* ---------------- risk engine ---------------- */
function liqPrice(side_, entry, lev){
  return side_==='long' ? entry*(1 - 1/lev + MMR) : entry*(1 + 1/lev - MMR);
}
function posUpnl(p){
  const mark=markOf(p.market); if(!(mark>0)) return 0;
  return (p.side==='long'?1:-1)*(mark-p.entry)*p.size;
}
function equity(){
  return account.cash + userLpValue() +
    account.positions.reduce((sum,p)=>sum+p.margin+posUpnl(p),0);
}
function logHistory(event, market, details, pnl){
  account.history.unshift({t:Date.now(),event,market,details,pnl:(pnl==null?null:pnl)});
  if(account.history.length>200) account.history.length=200;
}
function placeOrder(){
  const s=cur(), m=s.def;
  if(!(s.mark>0)){ toast('No price yet','Waiting for the first live price tick.','error'); return; }
  const notional=parseFloat($('sizeUsd').value);
  if(!(notional>0)){ toast('Invalid size','Enter a size greater than zero.','error'); return; }
  const margin=notional/leverage, fee=notional*FEE_RATE;
  if(margin+fee>account.cash){
    toast('Insufficient margin',
      'Need '+fmtUsd(margin+fee)+' USDC (margin + fee) but only '+fmtUsd(account.cash)+' available.','error');
    return;
  }
  const q=ammExecuteOpen(s, side, notional);
  if(!q){
    toast('Order too large','Size exceeds vAMM liquidity for '+m.pair+'. Reduce the size.','error');
    return;
  }
  const exec=q.exec, size=q.size;
  account.cash-=margin+fee;
  V().balance+=fee; V().feesEarned+=fee; // taker fee goes to the liquidity vault
  const p={ id:Date.now()+'-'+Math.random().toString(36).slice(2,7), market:m.id, side,
    size, entry:exec, leverage, margin, openedAt:Date.now(), fundingPaid:0 };
  account.positions.push(p);
  logHistory(side==='long'?'Open Long':'Open Short', m.pair,
    size.toFixed(m.sizeDec)+' '+m.coin+' @ '+fmtPrice(m,exec)+' · '+leverage+
    'x · impact '+q.impact.toFixed(3)+'%', null);
  pushUserTrade(m.id, exec, size, side==='long'?1:-1);
  saveAccount(); renderPositions(); renderAccount(); renderOrderSummary(); renderLiquidity();
  toast((side==='long'?'Long':'Short')+' opened',
    m.pair+' · '+size.toFixed(m.sizeDec)+' '+m.coin+' @ '+fmtPrice(m,exec)+
    ' · impact '+q.impact.toFixed(3)+'%','success');
}
function closePosition(id, reason){
  const i=account.positions.findIndex(p=>p.id===id); if(i<0) return;
  const p=account.positions[i], s=marketState[p.market], m=s.def;
  const q=ammExecuteClose(s, p);
  const exit=q?q.exit:markOf(p.market);
  const pnl=q?q.pnl:posUpnl(p), fee=p.size*exit*FEE_RATE;
  account.cash+=p.margin+pnl-fee;
  account.realized+=pnl-fee;
  // the vault is the counterparty: it pays out profits, absorbs losses, earns the fee
  V().balance+=fee-pnl; V().feesEarned+=fee;
  account.positions.splice(i,1);
  logHistory(reason||'Close', m.pair,
    p.size.toFixed(m.sizeDec)+' '+m.coin+' @ '+fmtPrice(m,exit), pnl-fee);
  pushUserTrade(m.id, exit, p.size, p.side==='long'?-1:1);
  saveAccount(); renderPositions(); renderAccount(); renderOrderSummary(); renderLiquidity();
  toast('Position closed', m.pair+' realized '+fmtSigned(pnl-fee)+' USDC',
    pnl-fee>=0?'success':'error');
}
function checkLiquidations(marketId){
  const mark=markOf(marketId); if(!(mark>0)) return;
  for(const p of [...account.positions]){
    if(p.market!==marketId) continue;
    const liq=liqPrice(p.side,p.entry,p.leverage);
    const hit = p.side==='long' ? mark<=liq : mark>=liq;
    if(hit){
      const m=marketState[p.market].def;
      ammExecuteClose(marketState[p.market], p); // unwind against the curve
      account.positions=account.positions.filter(x=>x.id!==p.id);
      account.realized-=p.margin;
      V().balance+=p.margin; // forfeited margin goes to the liquidity vault
      logHistory('Liquidated', m.pair,
        p.size.toFixed(m.sizeDec)+' '+m.coin+' · liq '+fmtPrice(m,liq), -p.margin);
      saveAccount(); renderPositions(); renderAccount(); renderOrderSummary(); renderLiquidity();
      toast('Position liquidated', m.pair+' margin of '+fmtUsd(p.margin)+' USDC lost.','error');
    } else {
      // Margin call warning: fires once when 20% of the position margin is
      // consumed, re-arms if the position recovers.
      const remaining = p.margin>0 ? (p.margin+posUpnl(p))/p.margin : 1;
      if(remaining<=0.8 && !p.marginWarned){
        p.marginWarned=true;
        const m=marketState[p.market].def;
        toast('Margin call warning',
          m.pair+' '+p.side+' approaching liquidation at '+fmtPrice(m,liq)+
          '. Close the position or reduce risk.','warn');
      } else if(remaining>0.9 && p.marginWarned){
        p.marginWarned=false;
      }
    }
  }
}
function applyFunding(){
  let charged=0;
  for(const p of account.positions){
    const s=marketState[p.market], mark=s.mark; if(!(mark>0)) continue;
    const payment=p.size*mark*(s.funding8h/480); // 8h rate, demo charge every 60s
    const signed=p.side==='long'?payment:-payment; // longs pay when rate > 0
    account.cash-=signed; account.realized-=signed; p.fundingPaid+=signed; charged+=signed;
  }
  if(account.positions.length){
    V().balance+=charged; // net funding settles against the vault counterparty
    logHistory('Funding','—','Demo funding charge applied', -charged);
    saveAccount(); renderPositions(); renderAccount(); renderLiquidity();
  }
}

/* ---------------- rendering: header / stats ---------------- */
function renderMarketTabs(){
  const nav=$('marketTabs'); nav.innerHTML='';
  for(const m of MARKETS){
    const s=marketState[m.id];
    const b=document.createElement('button');
    b.type='button'; b.className='market-tab'+(m.id===currentId?' active':'');
    b.innerHTML=m.pair+'<span class="mt-price">'+(s.mark>0?fmtPrice(m,s.mark):'—')+'</span>';
    b.onclick=()=>{ currentId=m.id; syncOrderPanel(); renderAll(); };
    nav.appendChild(b);
  }
}
function renderStats(){
  const s=cur(), m=s.def;
  $('statMarket').textContent=m.pair;
  $('chartTitle').textContent=m.pair+' · '+TF_LABEL[timeframe];
  const markEl=$('statMark');
  markEl.textContent=s.mark>0?fmtPrice(m,s.mark):'—';
  markEl.className='stat-value big '+(s.mark>=s.prevMark?'up':'down');
  const ch=$('statChange');
  if(s.change24h==null){ ch.textContent='—'; ch.className='stat-change'; }
  else{ ch.textContent=(s.change24h>=0?'+':'−')+Math.abs(s.change24h).toFixed(2)+'% (24h)';
    ch.className='stat-change '+(s.change24h>=0?'up':'down'); }
  $('statIndex').textContent=s.index>0?fmtPrice(m,s.index):'—';
  $('statHighLow').textContent=(s.high24h>0?fmtPrice(m,s.high24h):'—')+' / '+
    (s.low24h>0?fmtPrice(m,s.low24h):'—');
  const f=$('statFunding');
  f.textContent=(s.funding8h>=0?'+':'−')+Math.abs(s.funding8h*100).toFixed(4)+'%';
  f.className='stat-value '+(s.funding8h>=0?'up':'down');
  const remain=Math.max(0,nextFundingAt-Date.now());
  const mm=String(Math.floor(remain/60000)).padStart(2,'0');
  const ss=String(Math.floor(remain%60000/1000)).padStart(2,'0');
  $('statFundingTimer').textContent=mm+':'+ss;
  $('statOI').textContent=fmtCompact(s.oi);
  $('statVolume').textContent=fmtCompact(s.vol);
}

/* ---------------- rendering: chart ---------------- */
function drawChart(){
  const wrap=$('chartWrap'), canvas=$('chart'), s=cur(), m=s.def;
  const W=wrap.clientWidth, H=wrap.clientHeight; if(W<50||H<50) return;
  const dpr=window.devicePixelRatio||1;
  if(canvas.width!==W*dpr||canvas.height!==H*dpr){ canvas.width=W*dpr; canvas.height=H*dpr; }
  const ctx=canvas.getContext('2d'); ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,W,H);
  const candles=s.candlesByTf[timeframe].slice(-90);
  ctx.font='11px -apple-system,Segoe UI,Roboto,sans-serif';
  if(candles.length<2){
    ctx.fillStyle='#5c6f80'; ctx.textAlign='center';
    ctx.fillText('Waiting for price data…',W/2,H/2); return;
  }
  let hi=-Infinity, lo=Infinity;
  for(const c of candles){ hi=Math.max(hi,c.h); lo=Math.min(lo,c.l); }
  if(s.mark>0){ hi=Math.max(hi,s.mark); lo=Math.min(lo,s.mark); }
  const pad=(hi-lo)*0.08||hi*0.001; hi+=pad; lo-=pad;
  const axisW=64, plotW=W-axisW, plotH=H-22;
  const y=v=>plotH-((v-lo)/(hi-lo))*plotH;
  // grid + price axis
  ctx.textAlign='left';
  for(let i=0;i<=4;i++){
    const v=lo+(hi-lo)*i/4, yy=y(v);
    ctx.strokeStyle='rgba(28,40,51,.7)'; ctx.beginPath();
    ctx.moveTo(0,yy); ctx.lineTo(plotW,yy); ctx.stroke();
    ctx.fillStyle='#5c6f80'; ctx.fillText(fmtPrice(m,v),plotW+7,yy+3.5);
  }
  // time axis
  ctx.textAlign='center';
  const step=Math.max(1,Math.floor(candles.length/5));
  for(let i=0;i<candles.length;i+=step){
    const x=(i+0.5)/candles.length*plotW;
    const d=new Date(candles[i].t);
    const label=timeframe>=259200
      ? (d.getMonth()+1)+'/'+d.getDate()+'/'+String(d.getFullYear()).slice(2)
      : timeframe>=86400
        ? (d.getMonth()+1)+'/'+d.getDate()
        : timeframe>=14400
          ? (d.getMonth()+1)+'/'+d.getDate()+' '+fmtTime(candles[i].t).slice(0,5)
          : fmtTime(candles[i].t).slice(0,5);
    ctx.fillStyle='#5c6f80'; ctx.fillText(label,x,H-6);
  }
  // candles
  const cw=plotW/candles.length, bw=Math.max(1.5,cw*0.62);
  candles.forEach((c,i)=>{
    const x=(i+0.5)/candles.length*plotW;
    const up=c.c>=c.o, col=up?'#2ebd85':'#f6465d';
    ctx.strokeStyle=col; ctx.fillStyle=col;
    ctx.beginPath(); ctx.moveTo(x,y(c.h)); ctx.lineTo(x,y(c.l)); ctx.stroke();
    const top=y(Math.max(c.o,c.c)), bot=y(Math.min(c.o,c.c));
    ctx.fillRect(x-bw/2,top,bw,Math.max(1,bot-top));
  });
  // position entry lines
  ctx.setLineDash([4,4]); ctx.textAlign='left';
  for(const p of account.positions){
    if(p.market!==currentId) continue;
    const yy=y(p.entry); if(yy<0||yy>plotH) continue;
    ctx.strokeStyle=p.side==='long'?'rgba(46,189,133,.75)':'rgba(246,70,93,.75)';
    ctx.beginPath(); ctx.moveTo(0,yy); ctx.lineTo(plotW,yy); ctx.stroke();
    ctx.fillStyle=ctx.strokeStyle;
    ctx.fillText((p.side==='long'?'LONG ':'SHORT ')+fmtPrice(m,p.entry),6,yy-4);
  }
  ctx.setLineDash([]);
  // last price line
  if(s.mark>0){
    const yy=y(s.mark);
    ctx.strokeStyle='rgba(80,210,193,.55)'; ctx.setLineDash([2,3]);
    ctx.beginPath(); ctx.moveTo(0,yy); ctx.lineTo(plotW,yy); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle='#173b37'; ctx.fillRect(plotW+2,yy-9,axisW-4,18);
    ctx.fillStyle='#50d2c1'; ctx.fillText(fmtPrice(m,s.mark),plotW+7,yy+3.5);
  }
}

/* ---------------- rendering: book & trades ---------------- */
function tickSize(price){
  const raw=price*0.0002, mag=Math.pow(10,Math.floor(Math.log10(raw)));
  return Math.max(mag/2, Math.pow(10,-4));
}
function renderBook(){
  const s=cur(), m=s.def; if(!(s.mark>0) || !s.amm) return;
  const rows=13;
  const mkRows=(dir)=>{
    const levels=ammBookLevels(s,dir,rows);
    const maxTotal=levels.length?levels[levels.length-1].total:1;
    const ordered=dir>0?[...levels].reverse():levels;
    return ordered.map(l=>{
      const w=(l.total/maxTotal*100).toFixed(1);
      return '<div class="book-row" data-price="'+l.price+'"><div class="depth" style="width:'+w+'%"></div>'+
        '<span class="bp">'+fmtPrice(m,l.price)+'</span><span>'+l.size.toFixed(m.sizeDec)+
        '</span><span>'+l.total.toFixed(m.sizeDec)+'</span></div>';
    }).join('');
  };
  $('bookAsks').innerHTML=mkRows(1);
  $('bookBids').innerHTML=mkRows(-1);
  const asks=ammBookLevels(s,1,1), bids=ammBookLevels(s,-1,1);
  const spread=(asks.length&&bids.length)?asks[0].price-bids[0].price:0;
  $('bookSpread').innerHTML=fmtPrice(m,s.mark)+
    ' <span class="spread-note">vAMM mark · curve spread '+fmtPrice(m,spread)+
    ' ('+(spread/s.mark*100).toFixed(3)+'%)</span>';
}
const tradesFeed=[];
function pushUserTrade(marketId, price, size, dir){
  tradesFeed.unshift({market:marketId,price,size,dir,t:Date.now(),own:true});
  if(tradesFeed.length>40) tradesFeed.length=40;
  if(!$('tradesView').hidden) renderTrades();
}
function pushTrade(){
  const s=cur(), m=s.def; if(!(s.mark>0)) return;
  const dir=Math.random()>0.5?1:-1;
  const price=s.mark*(1+dir*Math.random()*0.0004);
  const size=(Math.random()**2)*(m.id==='BTC'?0.9:m.id==='ETH'?16:340)+(m.id==='BTC'?0.005:m.id==='ETH'?0.1:2);
  tradesFeed.unshift({market:m.id,price,size,dir,t:Date.now()});
  if(tradesFeed.length>40) tradesFeed.length=40;
  if(!$('tradesView').hidden) renderTrades();
}
function renderTrades(){
  const m=cur().def;
  $('tradesList').innerHTML=tradesFeed.filter(t=>t.market===m.id).map(t=>
    '<div class="trade-row"><span class="'+(t.dir>0?'up':'down')+'">'+fmtPrice(m,t.price)+
    (t.own?' <span class="own-tag">you</span>':'')+
    '</span><span>'+t.size.toFixed(m.sizeDec)+'</span><span class="tt">'+fmtTime(t.t)+'</span></div>'
  ).join('')||'<div class="empty">Waiting for trades…</div>';
}

/* ---------------- rendering: order panel / account / positions ---------------- */
function syncOrderPanel(){
  const m=cur().def;
  $('sizeCoinSymbol').textContent=m.coin;
  $('sizeCoinSuffix').textContent=m.coin;
  $('placeBtn').textContent=(side==='long'?'Long ':'Short ')+m.pair;
  $('placeBtn').className='place-btn '+side;
  $('sideLong').classList.toggle('active',side==='long');
  $('sideShort').classList.toggle('active',side==='short');
  $('levValue').textContent=leverage+'x';
  syncSizeInputs('usd');
}
function syncSizeInputs(from){
  const s=cur();
  if(!(s.mark>0)) return;
  if(from==='usd'){
    const usd=parseFloat($('sizeUsd').value);
    $('sizeCoin').value=isFinite(usd)?(usd/s.mark).toFixed(s.def.sizeDec+2):'';
  }else{
    const coin=parseFloat($('sizeCoin').value);
    $('sizeUsd').value=isFinite(coin)?(coin*s.mark).toFixed(2):'';
  }
  renderOrderSummary();
}
function renderOrderSummary(){
  const s=cur(), m=s.def;
  if(s.mark>0 && !$('sizeCoin').value && parseFloat($('sizeUsd').value)>0)
    $('sizeCoin').value=(parseFloat($('sizeUsd').value)/s.mark).toFixed(m.sizeDec+2);
  const notional=parseFloat($('sizeUsd').value)||0;
  const q=(s.mark>0&&notional>0)?ammQuoteOpen(s,side,notional):null;
  const exec=q?q.exec:0;
  $('sumEntry').textContent=exec>0?fmtPrice(m,exec):'—';
  const imp=$('sumImpact');
  imp.textContent=q?q.impact.toFixed(3)+'%':'—';
  imp.className=q&&Math.abs(q.impact)>0.5?'down':'';
  const slp=$('sumSlippage');
  slp.textContent=q?(q.slippage>=0?'+':'−')+Math.abs(q.slippage).toFixed(3)+'% vs index':'—';
  slp.className=q&&Math.abs(q.slippage)>0.5?'down':'';
  $('sumLiq').textContent=exec>0?fmtPrice(m,liqPrice(side,exec,leverage)):'—';
  $('sumMargin').textContent=fmtUsd(notional/leverage)+' USDC';
  $('sumFee').textContent=fmtUsd(notional*FEE_RATE)+' USDC';
  $('sumAvail').textContent=fmtUsd(account.cash)+' USDC';
  $('placeBtn').disabled=!(s.mark>0)||!(notional>0);
}
function renderAccount(){
  const upnl=account.positions.reduce((sum,p)=>sum+posUpnl(p),0);
  const marginUsed=account.positions.reduce((sum,p)=>sum+p.margin,0);
  $('accEquity').textContent=fmtUsd(equity());
  $('accAvail').textContent=fmtUsd(account.cash);
  $('accMargin').textContent=fmtUsd(marginUsed);
  const u=$('accUpnl'); u.textContent=fmtSigned(upnl); u.className=upnl>=0?'up':'down';
  const r=$('accRpnl'); r.textContent=fmtSigned(account.realized);
  r.className=account.realized>=0?'up':'down';
  $('accLp').textContent=fmtUsd(userLpValue());
}
/* ---------------- liquidity vault panel ---------------- */
function renderLiquidity(){
  const s=cur(), m=s.def, v=V();
  $('vaultTvl').textContent=fmtUsd(v.balance)+' USDC';
  $('vaultSharePrice').textContent=vaultSharePrice().toFixed(4);
  $('vaultFees').textContent=fmtUsd(v.feesEarned)+' USDC';
  const sharePct=v.totalShares>0?v.userShares/v.totalShares*100:0;
  $('vaultYourLp').textContent=fmtUsd(userLpValue())+' USDC ('+sharePct.toFixed(2)+'%)';
  $('liqMarket').textContent=m.pair+' vAMM';
  if(s.amm){
    $('ammBase').textContent=fmtUsd(s.amm.base,m.sizeDec)+' '+m.coin;
    $('ammQuote').textContent=fmtUsd(s.amm.quote,0)+' USDC';
    $('ammK').textContent=(s.amm.base*s.amm.quote).toExponential(3);
    const prem=s.index>0?(s.mark-s.index)/s.index*100:0;
    $('ammMarkIndex').textContent=fmtPrice(m,s.mark)+' / '+(s.index>0?fmtPrice(m,s.index):'—')+
      ' ('+(prem>=0?'+':'−')+Math.abs(prem).toFixed(3)+'%)';
  }else{
    $('ammBase').textContent=$('ammQuote').textContent=$('ammK').textContent=$('ammMarkIndex').textContent='—';
  }
}
function lpDeposit(){
  const amt=parseFloat($('lpAmount').value);
  if(!(amt>0)){ toast('Invalid amount','Enter a deposit amount greater than zero.','error'); return; }
  if(amt>account.cash){
    toast('Insufficient balance','Only '+fmtUsd(account.cash)+' USDC available to deposit.','error');
    return;
  }
  const v=V(), shares=amt/vaultSharePrice();
  account.cash-=amt; v.balance+=amt; v.totalShares+=shares; v.userShares+=shares;
  logHistory('LP Deposit','Vault',fmtUsd(amt)+' USDC · '+shares.toFixed(2)+' shares',null);
  saveAccount(); renderAccount(); renderOrderSummary(); renderLiquidity(); renderPositions();
  toast('Deposited to vault',fmtUsd(amt)+' USDC · you now hold '+
    (v.userShares/v.totalShares*100).toFixed(2)+'% of the vault.','success');
}
function lpWithdraw(){
  const amt=parseFloat($('lpAmount').value);
  if(!(amt>0)){ toast('Invalid amount','Enter a withdrawal amount greater than zero.','error'); return; }
  const v=V(), maxOut=userLpValue();
  if(amt>maxOut+1e-9){
    toast('Insufficient LP balance','Your LP position is worth '+fmtUsd(maxOut)+' USDC.','error');
    return;
  }
  const shares=amt/vaultSharePrice();
  v.balance-=amt; v.totalShares-=shares; v.userShares-=shares; account.cash+=amt;
  logHistory('LP Withdraw','Vault',fmtUsd(amt)+' USDC · '+shares.toFixed(2)+' shares burned',null);
  saveAccount(); renderAccount(); renderOrderSummary(); renderLiquidity(); renderPositions();
  toast('Withdrawn from vault',fmtUsd(amt)+' USDC returned to your balance.','success');
}
function renderPositions(){
  const body=$('positionsBody');
  $('posCount').textContent=account.positions.length;
  $('positionsEmpty').hidden=account.positions.length>0;
  body.innerHTML=account.positions.map(p=>{
    const m=marketState[p.market].def, mark=markOf(p.market), upnl=posUpnl(p);
    const pct=p.margin>0?upnl/p.margin*100:0;
    return '<tr><td><strong>'+m.pair+'</strong></td>'+
      '<td><span class="side-pill '+p.side+'">'+p.side.toUpperCase()+' '+p.leverage+'x</span></td>'+
      '<td>'+p.size.toFixed(m.sizeDec)+' '+m.coin+'</td>'+
      '<td>'+fmtPrice(m,p.entry)+'</td><td>'+(mark>0?fmtPrice(m,mark):'—')+'</td>'+
      '<td class="down">'+fmtPrice(m,liqPrice(p.side,p.entry,p.leverage))+'</td>'+
      '<td>'+fmtUsd(p.margin)+'</td>'+
      '<td class="'+(upnl>=0?'up':'down')+'">'+fmtSigned(upnl)+' ('+(pct>=0?'+':'−')+Math.abs(pct).toFixed(1)+'%)</td>'+
      '<td><button class="close-btn" data-close="'+p.id+'" type="button">Close</button></td></tr>';
  }).join('');
  body.querySelectorAll('[data-close]').forEach(btn=>{
    btn.onclick=()=>closePosition(btn.getAttribute('data-close'));
  });
  // history
  $('historyEmpty').hidden=account.history.length>0;
  $('historyBody').innerHTML=account.history.map(h=>
    '<tr><td>'+fmtTime(h.t)+'</td><td>'+h.event+'</td><td>'+h.market+'</td><td>'+h.details+'</td>'+
    '<td class="'+(h.pnl==null?'':(h.pnl>=0?'up':'down'))+'">'+(h.pnl==null?'—':fmtSigned(h.pnl))+'</td></tr>'
  ).join('');
}
function renderAll(){
  renderMarketTabs(); renderStats(); drawChart();
  renderPositions(); renderAccount(); renderOrderSummary(); renderLiquidity();
}

/* ---------------- wallet (Phantom) ---------------- */
let walletAddress=null;
async function connectWallet(){
  const btn=$('walletBtn');
  if(walletAddress){
    try{ await window.solana.disconnect(); }catch(e){}
    walletAddress=null; btn.textContent='Connect Phantom'; btn.classList.remove('connected');
    return;
  }
  if(!window.solana || !window.solana.isPhantom){
    toast('Phantom not found','Install the Phantom wallet extension to connect. Paper trading works without it.','error');
    btn.textContent='Install Phantom';
    setTimeout(()=>{ if(!walletAddress) btn.textContent='Connect Phantom'; },2600);
    return;
  }
  try{
    const resp=await window.solana.connect();
    walletAddress=resp.publicKey.toString();
    const short=walletAddress.slice(0,4)+'…'+walletAddress.slice(-4);
    btn.textContent=short; btn.classList.add('connected');
    toast('Wallet connected',short+' — identity only, paper trading stays in USDC.','success');
    const bal=await fetchSolBalance(walletAddress);
    if(bal!=null) btn.textContent=short+' · '+bal.toFixed(3)+' SOL';
  }catch(e){
    toast('Connection cancelled','Phantom connection was not approved.','error');
  }
}
async function fetchSolBalance(address){
  const endpoints=['https://api.mainnet-beta.solana.com','https://solana-rpc.publicnode.com'];
  for(const url of endpoints){
    try{
      const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getBalance',params:[address]})});
      const d=await r.json();
      if(d && d.result && isFinite(d.result.value)) return d.result.value/1e9;
    }catch(e){/* try next */}
  }
  return null;
}

/* ---------------- wiring ---------------- */
$('sideLong').onclick=()=>{ side='long'; syncOrderPanel(); };
$('sideShort').onclick=()=>{ side='short'; syncOrderPanel(); };
$('levSlider').oninput=e=>{ leverage=parseInt(e.target.value,10)||1;
  $('levValue').textContent=leverage+'x'; renderOrderSummary(); };
$('sizeUsd').oninput=()=>syncSizeInputs('usd');
$('sizeCoin').oninput=()=>syncSizeInputs('coin');
document.querySelectorAll('.pct-row button').forEach(btn=>{
  btn.onclick=()=>{
    const pct=parseFloat(btn.getAttribute('data-pct'));
    const maxNotional=account.cash*leverage*0.995;
    $('sizeUsd').value=Math.max(0,maxNotional*pct/100).toFixed(2);
    syncSizeInputs('usd');
  };
});
$('placeBtn').onclick=placeOrder;
$('walletBtn').onclick=connectWallet;
$('resetBtn').onclick=()=>{
  account=freshAccount();
  for(const m of MARKETS){ const s=marketState[m.id];
    if(s.index>0){ ammInit(s,s.index); s.mark=ammMark(s); } }
  saveAccount(); renderPositions(); renderAccount(); renderOrderSummary(); renderLiquidity();
  toast('Account reset','Paper balance restored to 10,000 USDC, vault re-seeded.','success');
};
$('lpDeposit').onclick=lpDeposit;
$('lpWithdraw').onclick=lpWithdraw;
document.querySelectorAll('.tf-btn').forEach(btn=>{
  btn.onclick=()=>{
    timeframe=parseInt(btn.getAttribute('data-tf'),10)||60;
    document.querySelectorAll('.tf-btn').forEach(b=>
      b.classList.toggle('active',b===btn));
    renderStats(); drawChart();
  };
});
$('tabBook').onclick=()=>{ $('tabBook').classList.add('active'); $('tabTrades').classList.remove('active');
  $('bookView').hidden=false; $('tradesView').hidden=true; };
$('tabTrades').onclick=()=>{ $('tabTrades').classList.add('active'); $('tabBook').classList.remove('active');
  $('bookView').hidden=true; $('tradesView').hidden=false; renderTrades(); };
$('tabPositions').onclick=()=>{ $('tabPositions').classList.add('active'); $('tabHistory').classList.remove('active');
  $('positionsView').hidden=false; $('historyView').hidden=true; };
$('tabHistory').onclick=()=>{ $('tabHistory').classList.add('active'); $('tabPositions').classList.remove('active');
  $('historyView').hidden=false; $('positionsView').hidden=true; };
window.addEventListener('resize',drawChart);

/* slow-moving simulated stats (OI / volume; funding comes from the vAMM premium) */
setInterval(()=>{
  for(const m of MARKETS){
    const s=marketState[m.id];
    s.oi*=1+(Math.random()-0.5)*0.0012;
    s.vol*=1+(Math.random()-0.5)*0.002;
  }
},4000);

/* main loops */
(async function init(){
  renderMarketTabs(); syncOrderPanel(); renderPositions(); renderAccount();
  renderLiquidity(); updateFeedBadge();
  await Promise.all(MARKETS.map(seedMarket));
  await pollPrices();
  renderAll(); renderBook();
  setInterval(pollPrices,2000);
  setInterval(()=>{ renderMarketTabs(); renderStats(); drawChart();
    renderPositions(); renderAccount(); renderOrderSummary(); renderLiquidity(); },1000);
  setInterval(renderBook,900);
  setInterval(pushTrade,750);
  setInterval(()=>{
    if(Date.now()>=nextFundingAt){ applyFunding(); nextFundingAt=Date.now()+FUNDING_INTERVAL_MS; }
  },1000);
})();
