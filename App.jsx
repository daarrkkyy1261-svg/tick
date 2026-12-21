import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import * as T from '../shared/tick.js';
import {
  loadKeypair, sendEr, fetchPit, fetchTrader, fetchBaseTrader, enterPit,
  waitForTrader, waitForLive, leaderboard, rememberBook, TxError, er,
} from './engine.js';

const SIZES = [1, 5, 10];
const ROUND_SECONDS = 45;

const fmt = (micro, dp = 2) =>
  (Number(micro) / 1e6).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
const signed = (micro, dp = 2) => {
  const v = Number(micro) / 1e6;
  return (v >= 0 ? '+' : '') + v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
};
const short = (s, n = 6) => (s ? s.slice(0, n) + '…' + s.slice(-4) : '');

function useKeypair() {
  const [kp] = useState(() => loadKeypair());
  return kp;
}

export default function App() {
  const kp = useKeypair();
  const [pit, setPit] = useState(null);
  const [trader, setTrader] = useState(null);
  const [phase, setPhase] = useState('boot');
  const [statusLine, setStatusLine] = useState('reading the tape…');
  const [history, setHistory] = useState([]);
  const [trades, setTrades] = useState([]);
  const [log, setLog] = useState([]);
  const [lat, setLat] = useState(null);
  const [rate, setRate] = useState(null);
  const tickTimes = useRef([]);
  const [size, setSize] = useState(5);
  const [result, setResult] = useState(null);
  const [board, setBoard] = useState([]);
  const [err, setErr] = useState(null);
  const [fatal, setFatal] = useState(null);

  const pitRef = useRef(null);
  const traderRef = useRef(null);
  const phaseRef = useRef('boot');
  const tickInFlight = useRef(0);
  const anchor = useRef(null);
  const settling = useRef(false);
  const tradeRef = useRef(null);
  const roundRef = useRef(0);

  const setPhaseBoth = (p) => { phaseRef.current = p; setPhase(p); };

  // ---------- poll the market ----------
  useEffect(() => {
    let alive = true;
    let n = 0;
    const tick = async () => {
      try {
        const p = await fetchPit();
        if (!alive) return;
        if (!p) { setFatal('market account not visible on the rollup'); return; }
        pitRef.current = p;
        setPit(p);
        roundRef.current = p.round;
        setHistory((h) => {
          const last = h[h.length - 1];
          if (last && last.tick === p.tick && last.round === p.round) return h;
          const next = [...h, { tick: p.tick, price: Number(p.price) / 1e6, round: p.round }];
          return next.slice(-400);
        });
        if (phaseRef.current === 'boot') setPhaseBoth('ready');
        const now = Date.now();
        const arr = tickTimes.current;
        if (!arr.length || arr[arr.length - 1].tick !== p.tick || arr[arr.length - 1].round !== p.round) {
          arr.push({ tick: p.tick, round: p.round, at: now });
          while (arr.length > 40) arr.shift();
          const recent = arr.filter((x) => x.round === p.round && now - x.at < 6000);
          if (recent.length > 3) {
            const span = (recent[recent.length - 1].at - recent[0].at) / 1000;
            if (span > 0.5) setRate(((recent.length - 1) / span).toFixed(1));
          }
        }
        n++;
        if (n % 2 === 0 && p.round) {
          const tr = await fetchTrader(kp.publicKey.toBase58(), p.round);
          if (!alive) return;
          if (tr) { traderRef.current = tr; setTrader(tr); }
        }
      } catch (e) {
        // transient rollup hiccup — keep polling
      }
    };
    tick();
    const iv = setInterval(tick, 350);
    return () => { alive = false; clearInterval(iv); };
  }, [kp]);

  // ---------- ticker: advance the tape on-chain every 250 ms ----------
  useEffect(() => {
    const iv = setInterval(async () => {
      const p = pitRef.current;
      if (!p || p.status !== T.ST.LIVE) return;
      if (tickInFlight.current > 0) return;
      if (phaseRef.current !== 'live') return;
      const now = Date.now();
      if (!anchor.current || anchor.current.round !== p.round || anchor.current.tick > p.tick) {
        anchor.current = { tick: p.tick, at: now, round: p.round };
        return;
      }
      if (anchor.current.tick !== p.tick) anchor.current = { tick: p.tick, at: now, round: p.round };
      const due = Math.floor((now - anchor.current.at) / 250) + anchor.current.tick;
      const gap = due - p.tick;
      if (gap < 1) return;
      tickInFlight.current += 1;
      try {
        await sendEr([T.ixTick(kp.publicKey, Math.min(gap, 8))], kp, { cu: 200000, wait: false });
      } catch (e) {
        // a competing ticker won the race, or the round just closed
      } finally {
        tickInFlight.current -= 1;
      }
    }, 250);
    return () => clearInterval(iv);
  }, [kp]);

  // ---------- round end → settle ----------
  useEffect(() => {
    if (!pit) return;
    const ended = pit.status === T.ST.CLOSED || (pit.status === T.ST.LIVE && pit.tick >= pit.roundLen);
    if (phaseRef.current === 'live' && ended) {
      setPhaseBoth('settling');
      finishRound();
    }
  }, [pit]);

  const pushLog = (entry) =>
    setLog((l) => [{ ...entry, id: Math.random().toString(36).slice(2), at: Date.now() }, ...l].slice(0, 40));

  const noteLatency = (ms) => setLat((prev) => (prev == null ? ms : Math.round(prev * 0.6 + ms * 0.4)));

  async function finishRound() {
    if (settling.current) return;
    settling.current = true;
    const p = pitRef.current;
    try {
      const tr = traderRef.current;
      if (tr && tr.status === T.TR.ACTIVE) {
        setStatusLine('settling on Solana…');
        const { sig, ms } = await sendEr([T.ixSettle(kp.publicKey, tr.pda)], kp, { cu: 400000 });
        pushLog({ kind: 'settle', sig, ms, label: 'settle → commit to Solana' });
        noteLatency(ms);
        await new Promise((r) => setTimeout(r, 6000));
        const final = await fetchBaseTrader(kp.publicKey.toBase58(), p.round);
        if (final) {
          rememberBook({ pda: final.pda, owner: kp.publicKey.toBase58(), round: p.round, balance: final.balance.toString(), trades: final.trades });
          setResult({
            balance: final.balance,
            peak: final.peak,
            trades: final.trades,
            volume: final.volume,
            pda: final.pda,
            round: p.round,
          });
        }
      } else {
        setResult({ balance: tr?.balance ?? T.START_BALANCE, trades: tr?.trades ?? 0, volume: tr?.volume ?? 0n, round: p.round });
      }
      setPhaseBoth('ended');
      setStatusLine('round closed');
      leaderboard().then(setBoard);
    } catch (e) {
      setPhaseBoth('ended');
      setErr(e.message);
      leaderboard().then(setBoard);
    } finally {
      settling.current = false;
    }
  }

  const startRound = useCallback(async () => {
    setErr(null);
    try {
      const p = pitRef.current;
      if (!p) return;
      // open a book for this round first (server-side, sponsored)
      setPhaseBoth('entering');
      setStatusLine('opening your book on Solana…');
      const me = kp.publicKey.toBase58();
      let tr = await fetchTrader(me, p.round);
      if (!tr) {
        const r = await enterPit(me, p.round);
        pushLog({ kind: 'enter', sig: r.signature, label: 'book delegated to the rollup', ms: null });
        tr = await waitForTrader(me, p.round);
        if (!tr) throw new Error('the rollup did not pick up your book — try again');
      }
      traderRef.current = tr;
      setTrader(tr);

      if (pitRef.current.status === T.ST.LIVE) {
        setPhaseBoth('live');
        setStatusLine('live — trade the tape');
        return;
      }

      setPhaseBoth('starting');
      setStatusLine('requesting verifiable randomness…');
      const { sig, ms } = await sendEr([T.ixNewRound(kp.publicKey)], kp, { cu: 300000 });
      pushLog({ kind: 'vrf', sig, ms, label: 'round seed requested from VRF' });
      noteLatency(ms);
      const live = await waitForLive();
      if (!live) throw new Error('the VRF oracle did not answer — try starting again');
      pitRef.current = live;
      setPit(live);
      setHistory([]);
      setTrades([]);
      setResult(null);
      setPhaseBoth('live');
      setStatusLine('live — trade the tape');
    } catch (e) {
      setErr(e.message);
      setPhaseBoth('ready');
      setStatusLine('ready');
    }
  }, [kp]);

  const trade = useCallback(async (dir) => {
    const p = pitRef.current;
    const tr = traderRef.current;
    if (!p || !tr || p.status !== T.ST.LIVE || phaseRef.current !== 'live') return;
    const atTick = p.tick;
    const notional = dir === 0 ? null : size;
    try {
      const { sig, ms } = await sendEr(
        [T.ixTrade(kp.publicKey, tr.pda, dir, notional ? Math.round(size * 1e6) : 1, atTick)],
        kp,
        { cu: 220000 },
      );
      noteLatency(ms);
      pushLog({ kind: dir === 0 ? 'flat' : dir > 0 ? 'buy' : 'sell', sig, ms, label: `${dir === 0 ? 'close' : (dir > 0 ? 'buy' : 'sell') + ' ' + size + ' SOL'} @ tick ${atTick}` });
      setTrades((t) => [...t, { tick: atTick, price: Number(p.price) / 1e6, dir, size }]);
    } catch (e) {
      pushLog({ kind: 'reject', label: e.message, sig: e.sig, ms: null });
    }
  }, [kp, size]);

  tradeRef.current = trade;

  // ---------- keyboard ----------
  useEffect(() => {
    const onKey = (e) => {
      if (e.repeat) return;
      const k = e.key.toLowerCase();
      if (k === 'w' || k === 'arrowup') { e.preventDefault(); tradeRef.current?.(1); }
      else if (k === 's' || k === 'arrowdown') { e.preventDefault(); tradeRef.current?.(-1); }
      else if (k === ' ' || k === 'escape') { e.preventDefault(); tradeRef.current?.(0); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => { leaderboard().then(setBoard); }, []);

  const price = pit ? Number(pit.price) / 1e6 : null;
  const live = pit?.status === T.ST.LIVE;
  const tickProgress = pit ? Math.min(1, pit.tick / pit.roundLen) : 0;
  const equity = useMemo(() => {
    if (!trader || !pit) return null;
    const unreal = (trader.position * (pit.price - trader.entry)) / 1000000n;
    return trader.balance + unreal;
  }, [trader, pit]);
  const pnl = equity != null ? equity - T.START_BALANCE : null;

  if (fatal) {
    return (
      <div className="shell">
        <div className="fatal">
          <h2>The tape is not reachable</h2>
          <p>{fatal}</p>
          <button className="cta" onClick={() => location.reload()}>Try again</button>
        </div>
      </div>
    );
  }

  return (
    <div className="shell">
      <header className="bar">
        <div className="brand">
          <Mark />
          <span className="wordmark">TICK</span>
          <span className="tag">ephemeral rollup · devnet</span>
        </div>
        <div className="barRight">
          <div className={`lat ${lat && lat < 120 ? 'good' : ''}`} title="measured round-trip to the rollup">
            <span className="dot" />
            {lat == null ? '—' : `${lat} ms`}
            <em>rollup</em>
          </div>
          <div className="wallet" title={kp.publicKey.toBase58()}>
            <span>{short(kp.publicKey.toBase58(), 4)}</span>
            <em>burner</em>
          </div>
        </div>
      </header>

      {phase === 'ready' && !result ? (
        <Hero pit={pit} price={price} onStart={startRound} busy={false} err={err} board={board} />
      ) : (
        <main className="grid">
          <section className="market card">
            <div className="marketHead">
              <div>
                <div className="label">SOL / USD · round {pit?.round ?? '—'}</div>
                <div className="price">
                  {price != null ? '$' + fmt(pit.price) : '—'}
                  {pnl != null && <span className={`chg ${pnl >= 0 ? 'up' : 'down'}`}>{signed(pnl)}</span>}
                </div>
              </div>
              <div className="tapeMeta">
                <div><span className="k">tick</span><b>{pit?.tick ?? 0}</b><span className="of">/{pit?.roundLen ?? 0}</span></div>
                <div><span className="k">tape</span><b>{rate ?? '—'}</b><span className="of">/s</span></div>
                <div><span className="k">seed</span><code>{pit ? pit.seed.slice(0, 10) : '—'}</code></div>
              </div>
            </div>
            <Chart history={history} trades={trades} live={live} />
            <div className="progress"><i style={{ width: `${tickProgress * 100}%` }} /></div>
            <div className="marketFoot">
              <span className={`state ${live ? 'on' : ''}`}>{phase === 'live' ? 'LIVE' : phase === 'settling' ? 'SETTLING' : phase === 'starting' ? 'REQUESTING SEED' : phase === 'entering' ? 'OPENING BOOK' : phase === 'ended' ? 'CLOSED' : 'READY'}</span>
              <span className="statusLine">{statusLine}</span>
              {pit && (
                <a className="prog" href={`https://explorer.solana.com/address/${T.PROGRAM_ID.toBase58()}?cluster=devnet`} target="_blank" rel="noreferrer">
                  program ↗
                </a>
              )}
            </div>
          </section>

          <aside className="side">
            <div className="card book">
              <div className="label">your book</div>
              <div className="equity">{equity != null ? '$' + fmt(equity) : '$' + fmt(T.START_BALANCE)}</div>
              <div className="rows">
                <Row k="position" v={trader ? `${signed(trader.position / 1n)} SOL` : '0.00 SOL'} raw={trader?.position} />
                <Row k="avg entry" v={trader && trader.entry ? '$' + fmt(trader.entry) : '—'} />
                <Row k="fees" v={trader ? '$' + fmt(BigInt(Math.round(trader.fees))) : '$0.00'} />
                <Row k="trades" v={trader ? String(trader.trades) : '0'} />
              </div>

              <div className="sizeRow">
                {SIZES.map((s) => (
                  <button key={s} className={`size ${size === s ? 'on' : ''}`} onClick={() => setSize(s)}>{s} SOL</button>
                ))}
              </div>
              <div className="pad">
                <button className="buy" disabled={!live || phase !== 'live'} onClick={() => trade(1)}>
                  BUY <kbd>W</kbd>
                </button>
                <button className="sell" disabled={!live || phase !== 'live'} onClick={() => trade(-1)}>
                  SELL <kbd>S</kbd>
                </button>
                <button className="flat" disabled={!live || phase !== 'live'} onClick={() => trade(0)}>
                  FLAT <kbd>space</kbd>
                </button>
              </div>
              {phase !== 'live' && (
                <button className="cta wide" onClick={startRound} disabled={phase === 'entering' || phase === 'starting'}>
                  {phase === 'entering' ? 'opening your book…' : phase === 'starting' ? 'waiting for the seed…' : phase === 'settling' ? 'settling…' : 'start the next round'}
                </button>
              )}
              {err && <div className="err">{err}</div>}
            </div>

            <div className="card tape">
              <div className="label">rollup tape</div>
              <div className="log">
                {log.length === 0 && <div className="empty">every action lands as a transaction on the rollup</div>}
                {log.map((l) => (
                  <div className={`entry ${l.kind}`} key={l.id}>
                    <span className="ms">{l.ms != null ? l.ms + 'ms' : l.kind === 'reject' ? 'rejected' : '—'}</span>
                    <span className="lbl">{l.label}</span>
                    {l.sig && <code>{short(l.sig, 4)}</code>}
                  </div>
                ))}
              </div>
            </div>
          </aside>

          {result && <Result result={result} onAgain={startRound} board={board} me={kp.publicKey.toBase58()} />}
          {!result && <Board board={board} me={kp.publicKey.toBase58()} />}
          <Explainer />
        </main>
      )}
      <footer className="foot">
        <span>TICK · every order is a transaction on a MagicBlock Ephemeral Rollup</span>
        <span className="sep">·</span>
        <a href={`https://explorer.solana.com/address/${T.PROGRAM_ID.toBase58()}?cluster=devnet`} target="_blank" rel="noreferrer">program</a>
        <a href="https://docs.magicblock.gg" target="_blank" rel="noreferrer">magicblock</a>
      </footer>
    </div>
  );
}

function Row({ k, v, raw }) {
  let text = v;
  if (raw !== undefined && raw !== null) {
    const n = Number(raw) / 1e6;
    text = (n >= 0 ? '+' : '') + n.toFixed(2) + ' SOL';
  }
  return (
    <div className="row">
      <span>{k}</span>
      <b>{text}</b>
    </div>
  );
}

function Mark() {
  return (
    <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="7" fill="#141416" stroke="#26262a" />
      <path d="M6 20 L11 14 L16 18 L21 9 L26 13" stroke="#d7ff3e" strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Hero({ pit, price, onStart, busy, err, board }) {
  return (
    <main className="hero">
      <div className="heroCopy">
        <div className="kicker">Solana Blitz V11 · Play the Market</div>
        <h1>
          The market moves every <span className="hl">250&nbsp;milliseconds</span>.
        </h1>
        <p className="lede">
          TICK is a trading floor that lives inside a MagicBlock Ephemeral Rollup. The price tape is advanced by
          on-chain transactions, four times a second, and the program rejects any order that references a stale tick.
          Your order has to land inside the tick — something a 400&nbsp;ms block cannot do.
        </p>
        <div className="ctaRow">
          <button className="cta" onClick={onStart} disabled={busy}>
            {busy ? 'opening…' : 'Enter the pit'}
          </button>
          <span className="hint">no wallet, no funds, no sign-up — a burner key is made in your browser</span>
        </div>
        {err && <div className="err">{err}</div>}
        <div className="proofs">
          <div>
            <b>Fair by construction</b>
            <span>Each round's tape is seeded by MagicBlock VRF, requested and fulfilled inside the rollup.</span>
          </div>
          <div>
            <b>Verifiable exit</b>
            <span>When the round closes your book is committed back to Solana, so the leaderboard is on-chain.</span>
          </div>
          <div>
            <b>Latency is the game</b>
            <span>The tape, your fills and the settlement are all transactions you can watch land.</span>
          </div>
        </div>
      </div>
      <div className="heroCard">
        <div className="miniChart">
          <Chart history={[]} trades={[]} live={false} preview price={price} />
        </div>
        <div className="heroStats">
          <div><span>round</span><b>45 s</b></div>
          <div><span>ticks</span><b>180</b></div>
          <div><span>start</span><b>$1,000</b></div>
        </div>
        <div className="heroNote">One round is 180 on-chain ticks. Every fill is a transaction.</div>
      </div>
    </main>
  );
}

function Chart({ history, trades, live, preview, price }) {
  const ref = useRef(null);
  const [hover, setHover] = useState(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    cv.width = w * dpr;
    cv.height = h * dpr;
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    let pts = history.filter((p) => p.round === (history[history.length - 1]?.round ?? 0));
    if (preview) {
      // draw a synthetic tape for the landing page
      let v = 200;
      let seed = 12345;
      pts = Array.from({ length: 120 }, (_, i) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        v = v * (1 + ((seed % 41) - 20) / 10000);
        v = Math.min(240, Math.max(170, v));
        return { tick: i, price: v };
      });
    }
    if (!pts.length) {
      ctx.strokeStyle = '#1e1e22';
      ctx.lineWidth = 1;
      for (let i = 1; i < 4; i++) {
        ctx.beginPath();
        ctx.moveTo(0, (h / 4) * i);
        ctx.lineTo(w, (h / 4) * i);
        ctx.stroke();
      }
      return;
    }
    const prices = pts.map((p) => p.price);
    let lo = Math.min(...prices);
    let hi = Math.max(...prices);
    const padP = Math.max((hi - lo) * 0.25, 0.35);
    lo -= padP; hi += padP;
    const x = (i) => (i / Math.max(1, pts.length - 1)) * (w - 8) + 4;
    const y = (v) => h - ((v - lo) / (hi - lo)) * (h - 16) - 8;

    // grid
    ctx.strokeStyle = '#17171a';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      ctx.beginPath();
      ctx.moveTo(0, (h / 4) * i);
      ctx.lineTo(w, (h / 4) * i);
      ctx.stroke();
    }

    // area
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(215,255,62,0.16)');
    grad.addColorStop(1, 'rgba(215,255,62,0)');
    ctx.beginPath();
    ctx.moveTo(x(0), y(pts[0].price));
    pts.forEach((p, i) => ctx.lineTo(x(i), y(p.price)));
    ctx.lineTo(x(pts.length - 1), h);
    ctx.lineTo(x(0), h);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // line
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(x(i), y(p.price)) : ctx.moveTo(x(i), y(p.price))));
    ctx.strokeStyle = '#d7ff3e';
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(215,255,62,0.45)';
    ctx.shadowBlur = 10;
    ctx.stroke();
    ctx.shadowBlur = 0;

    // head dot
    const lastI = pts.length - 1;
    ctx.beginPath();
    ctx.arc(x(lastI), y(pts[lastI].price), 3.4, 0, Math.PI * 2);
    ctx.fillStyle = '#eaffa0';
    ctx.fill();

    // trade markers
    trades.forEach((t) => {
      const i = pts.findIndex((p) => p.tick === t.tick);
      if (i < 0) return;
      ctx.beginPath();
      ctx.arc(x(i), y(t.price), 3, 0, Math.PI * 2);
      ctx.fillStyle = t.dir > 0 ? '#d7ff3e' : t.dir < 0 ? '#ff5a5f' : '#9a9a94';
      ctx.fill();
    });
  }, [history, trades, preview]);

  return <canvas className="chart" ref={ref} />;
}

function Board({ board, me }) {
  return (
    <section className="card board">
      <div className="boardHead">
        <div className="label">leaderboard · settled on Solana</div>
        <span className="sub">final books, committed out of the rollup</span>
      </div>
      {board.length === 0 ? (
        <div className="empty">no books have settled yet — be the first</div>
      ) : (
        <div className="rows2">
          {board.slice(0, 8).map((r, i) => (
            <div className={`brow ${r.owner === me ? 'me' : ''}`} key={r.pda}>
              <span className="rank">{i + 1}</span>
              <code>{short(r.owner, 5)}</code>
              <span className="bRound">r{r.round}</span>
              <b>${fmt(BigInt(r.balance))}</b>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function Result({ result, onAgain, board, me }) {
  const pnl = result.balance - T.START_BALANCE;
  return (
    <section className="card result">
      <div className="label">round {result.round} closed · book settled on Solana</div>
      <div className="resultMain">
        <div>
          <div className="equity big">${fmt(result.balance)}</div>
          <div className={`chg ${pnl >= 0 ? 'up' : 'down'}`}>{signed(pnl)} vs $1,000.00</div>
        </div>
        <div className="resultStats">
          <div><span>trades</span><b>{result.trades}</b></div>
          <div><span>peak</span><b>${fmt(result.peak ?? result.balance)}</b></div>
          <div><span>volume</span><b>${fmt(result.volume ?? 0n)}</b></div>
        </div>
      </div>
      <div className="resultFoot">
        <a href={`https://explorer.solana.com/address/${result.pda}?cluster=devnet`} target="_blank" rel="noreferrer">
          your book on Solana ↗
        </a>
        <button className="cta" onClick={onAgain}>Next round</button>
      </div>
      <Board board={board} me={me} />
    </section>
  );
}

function Explainer() {
  return (
    <section className="card how">
      <div className="label">how it works</div>
      <div className="steps">
        <div>
          <b>1 · the tape is on-chain</b>
          <span>
            Every 250 ms a permissionless <code>tick</code> instruction advances the price on a MagicBlock
            Ephemeral Rollup. Four state updates a second, per account — a base layer cannot schedule that.
          </span>
        </div>
        <div>
          <b>2 · fills must land inside the tick</b>
          <span>
            An order carries the tick it was priced at. The program rejects it if the tape has moved more than four
            ticks, so you get the price you saw or nothing at all.
          </span>
        </div>
        <div>
          <b>3 · the seed is verifiable</b>
          <span>
            Each round's price path is derived from MagicBlock VRF, requested from inside the rollup and delivered by
            an oracle with an on-chain proof. Nobody picks the tape.
          </span>
        </div>
        <div>
          <b>4 · the exit is on Solana</b>
          <span>
            At the close, settlement commits and undelegates your book back to the base layer. The leaderboard is
            read straight off Solana.
          </span>
        </div>
      </div>
    </section>
  );
}
