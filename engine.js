// TICK engine — owns the keypair, the two RPC connections, and the round loops.
import { Connection, Keypair, Transaction, ComputeBudgetProgram } from '@solana/web3.js';
import * as T from '../shared/tick.js';
import { openBook, chainBooks } from './sponsor.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const er = new Connection(T.ER_RPC, 'confirmed');
export const base = new Connection(T.BASE_RPC, 'confirmed');

const KEY_STORE = 'tick.key.v1';

export function loadKeypair() {
  try {
    const raw = localStorage.getItem(KEY_STORE);
    if (raw) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
  } catch {}
  const kp = Keypair.generate();
  try {
    localStorage.setItem(KEY_STORE, JSON.stringify(Array.from(kp.secretKey)));
  } catch {}
  return kp;
}

export class TxError extends Error {
  constructor(msg, sig, logs) {
    super(msg);
    this.sig = sig;
    this.logs = logs || [];
  }
}

// One blockhash is reused for a few seconds: on a long-haul connection the
// extra round trip costs more than the blockhash ages.
let bh = { hash: null, at: 0 };
async function blockhash() {
  if (bh.hash && Date.now() - bh.at < 8000) return bh.hash;
  const r = await er.getLatestBlockhash('processed');
  bh = { hash: r.blockhash, at: Date.now(), lastValidBlockHeight: r.lastValidBlockHeight };
  return bh.hash;
}

export async function sendEr(ixs, signer, { cu = 300000, wait = true } = {}) {
  const tx = new Transaction();
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: cu }));
  for (const ix of ixs) tx.add(ix);
  tx.feePayer = signer.publicKey;
  tx.recentBlockhash = await blockhash();
  tx.sign(signer);
  const t0 = performance.now();
  const sig = await er.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 0 });
  if (!wait) return { sig, ms: Math.round(performance.now() - t0), slot: null };
  for (let i = 0; i < 400; i++) {
    let st;
    try {
      st = await er.getSignatureStatuses([sig], { searchTransactionHistory: false });
    } catch {
      st = null;
    }
    const v = st?.value?.[0];
    if (v?.err) {
      let logs = [];
      try {
        const txr = await er.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
        logs = txr?.meta?.logMessages || [];
      } catch {}
      throw new TxError(prettyErr(v.err), sig, logs);
    }
    if (v && (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized')) {
      return { sig, ms: Math.round(performance.now() - t0), slot: v.slot };
    }
    await sleep(12);
  }
  throw new TxError('timed out waiting for the rollup', sig);
}

function prettyErr(err) {
  const s = JSON.stringify(err);
  if (s.includes('"Custom":1')) return 'rejected: stale tick';
  if (s.includes('"Custom":5')) return 'rejected: margin';
  if (s.includes('"Custom":6')) return 'rejected: wrong program';
  if (s.includes('"Custom":7')) return 'rejected: signature';
  return 'rejected: ' + s;
}

export async function fetchPit() {
  const acc = await er.getAccountInfo(T.pitPda());
  if (!acc) return null;
  return T.decodePit(acc.data);
}

export async function fetchTrader(owner, round) {
  const pda = T.traderPda(owner, round);
  const acc = await er.getAccountInfo(pda);
  if (!acc) return null;
  return { pda: pda.toBase58(), ...T.decodeTrader(acc.data) };
}

export async function fetchBaseTrader(owner, round) {
  const pda = T.traderPda(owner, round);
  const acc = await base.getAccountInfo(pda);
  if (!acc) return null;
  return { pda: pda.toBase58(), owner: acc.owner.toBase58(), ...T.decodeTrader(acc.data) };
}

export async function enterPit(owner, round) {
  return openBook(owner, round);
}

export async function waitForTrader(owner, round, timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const tr = await fetchTrader(owner, round);
    if (tr) return tr;
    await sleep(700);
  }
  return null;
}

export async function waitForLive(timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const pit = await fetchPit();
    if (pit && pit.status === T.ST.LIVE) return pit;
    await sleep(500);
  }
  return null;
}

export async function leaderboard() {
  const mine = [];
  try {
    const raw = localStorage.getItem('tick.books.v1');
    if (raw) mine.push(...JSON.parse(raw));
  } catch {}
  let rows = [];
  try {
    rows = await chainBooks(20);
  } catch {
    rows = [];
  }
  const seen = new Set(rows.map((r) => r.pda));
  for (const m of mine) if (!seen.has(m.pda)) rows.push(m);
  rows.sort((a, b) => (BigInt(b.balance) > BigInt(a.balance) ? 1 : -1));
  return rows.slice(0, 20);
}

export function rememberBook(row) {
  try {
    const raw = localStorage.getItem('tick.books.v1');
    const arr = raw ? JSON.parse(raw) : [];
    if (!arr.some((r) => r.pda === row.pda)) arr.push(row);
    localStorage.setItem('tick.books.v1', JSON.stringify(arr.slice(-12)));
  } catch {}
}
