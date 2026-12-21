// The house key. On devnet it holds only test SOL, and its only job is to pay
// the base-layer rent and fees that open a visitor's book, so a judge never has
// to install a wallet or hold SOL to try the market.
import { Keypair, Transaction, ComputeBudgetProgram, Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import * as T from '../shared/tick.js';

const HOUSE = '3z2mGW7CBbbeD44wVnYSc5kVFXGGcukJxE5vAAbBLQS4';
// base58 of the 64-byte secret key (devnet only)
const HOUSE_SECRET = '41NJ833NTG1vAun5HierUYULT6mBFEgh62v7oZGBVyH4qhhqJLLwc5mLg4xtmQttGQ7JuuCKsSp97DgH2VhH4k7a';

let house = null;
export function houseKey() {
  if (!house) house = Keypair.fromSecretKey(bs58.decode(HOUSE_SECRET));
  return house;
}
export const houseAddress = () => HOUSE;

const base = new Connection(T.BASE_RPC, 'confirmed');

export async function openBook(owner, round) {
  const trader = T.traderPda(owner, round);
  const existing = await base.getAccountInfo(trader);
  if (existing) return { existed: true, trader: trader.toBase58(), signature: null };

  const kp = houseKey();
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }));
  tx.add(T.ixEnter(kp.publicKey, owner, round));
  tx.feePayer = kp.publicKey;
  const { blockhash, lastValidBlockHeight } = await base.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.sign(kp);
  try {
    const sig = await base.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
    const conf = await base.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
    if (conf.value.err) throw new Error(JSON.stringify(conf.value.err));
    return { existed: false, trader: trader.toBase58(), signature: sig };
  } catch (e) {
    const again = await base.getAccountInfo(trader).catch(() => null);
    if (again) return { existed: true, trader: trader.toBase58(), signature: null };
    throw new Error(friendly(e));
  }
}

function friendly(e) {
  const m = String(e?.message || e);
  if (m.includes('insufficient')) return 'the house wallet is out of devnet SOL';
  if (m.includes('0x1')) return 'the house wallet is out of devnet SOL';
  return m.slice(0, 180);
}

export async function houseBalance() {
  try {
    return await base.getBalance(new (await import('@solana/web3.js')).PublicKey(HOUSE));
  } catch {
    return 0;
  }
}

// Books that have finished undelegating live on the program account; read them
// straight off Solana.
export async function chainBooks(limit = 20) {
  const accounts = await base.getProgramAccounts(T.PROGRAM_ID, {
    filters: [{ dataSize: T.TRADER_LEN }],
    commitment: 'confirmed',
  });
  const rows = [];
  for (const { account } of accounts) {
    const d = T.decodeTrader(account.data);
    if (!d) continue;
    if (d.status !== T.TR.SETTLED && d.status !== T.TR.BLOWN) continue;
    rows.push({ pda: account.pubkey.toBase58(), owner: d.owner, round: d.round, balance: d.balance.toString(), trades: d.trades });
  }
  rows.sort((a, b) => (BigInt(b.balance) > BigInt(a.balance) ? 1 : -1));
  return rows.slice(0, limit);
}
