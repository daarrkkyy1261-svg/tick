// TICK — shared client library (instruction encoding, PDAs, account decoding,
// tape math). Imported by the web app and by the Node test scripts.
import { PublicKey, TransactionInstruction, SystemProgram, SYSVAR_SLOT_HASHES_PUBKEY } from '@solana/web3.js';

export const PROGRAM_ID = new PublicKey('CUBLCqyPY71XfHZ3BK2FwhHzPcihcGhmFJyTDnvYhQaa');
export const BASE_RPC = 'https://api.devnet.solana.com';
export const ER_RPC = 'https://devnet-as.magicblock.app';
export const ER_WS = 'wss://devnet-as.magicblock.app';
export const ER_VALIDATOR = new PublicKey('MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57');

export const DELEGATION_PROGRAM_ID = new PublicKey('DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh');
export const VRF_PROGRAM_ID = new PublicKey('Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz');
export const VRF_EPHEMERAL_QUEUE = new PublicKey('5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc');
export const MAGIC_PROGRAM_ID = new PublicKey('Magic11111111111111111111111111111111111111');
export const MAGIC_CONTEXT_ID = new PublicKey('MagicContext1111111111111111111111111111111');

const enc = new TextEncoder();
export const PIT_SEED = enc.encode('pit');
export const TRADER_SEED = enc.encode('trader');
export const IDENTITY_SEED = enc.encode('identity');

const u32 = (n) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
};
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export const PIT_LEN = 128;
export const TRADER_LEN = 160;
export const START_BALANCE = 1_000_000_000n;
export const BASE_PRICE = 200_000_000n;
export const FEE_BPS = 5n;

export const ST = { IDLE: 0, PENDING: 1, LIVE: 2, CLOSED: 3 };
export const TR = { ACTIVE: 0, SETTLED: 1, BLOWN: 2 };

// ---------------------------------------------------------------- PDAs

export function pitPda() {
  return PublicKey.findProgramAddressSync([PIT_SEED], PROGRAM_ID)[0];
}
export function traderPda(owner, round) {
  return PublicKey.findProgramAddressSync(
    [TRADER_SEED, new PublicKey(owner).toBytes(), u32(round)],
    PROGRAM_ID,
  )[0];
}
export function delegateBufferPda(account) {
  return PublicKey.findProgramAddressSync([enc.encode('buffer'), new PublicKey(account).toBytes()], PROGRAM_ID)[0];
}
export function delegationRecordPda(account) {
  return PublicKey.findProgramAddressSync([enc.encode('delegation'), new PublicKey(account).toBytes()], DELEGATION_PROGRAM_ID)[0];
}
export function delegationMetadataPda(account) {
  return PublicKey.findProgramAddressSync([enc.encode('delegation-metadata'), new PublicKey(account).toBytes()], DELEGATION_PROGRAM_ID)[0];
}
export function requestIdentityPda() {
  return PublicKey.findProgramAddressSync([IDENTITY_SEED], PROGRAM_ID)[0];
}
export function scopedIdentityPda() {
  return PublicKey.findProgramAddressSync([IDENTITY_SEED, PROGRAM_ID.toBytes()], VRF_PROGRAM_ID)[0];
}

function delegationAccounts(account) {
  return [
    { pubkey: delegateBufferPda(account), isSigner: false, isWritable: true },
    { pubkey: delegationRecordPda(account), isSigner: false, isWritable: true },
    { pubkey: delegationMetadataPda(account), isSigner: false, isWritable: true },
    { pubkey: DELEGATION_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
}

// ---------------------------------------------------------------- ix builders

export function ixInitPit(payer, roundLen) {
  const data = new Uint8Array(5);
  data[0] = 0;
  new DataView(data.buffer).setUint32(1, roundLen >>> 0, true);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: pitPda(), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function ixDelegatePit(payer) {
  const pit = pitPda();
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: pit, isSigner: false, isWritable: true },
      { pubkey: PROGRAM_ID, isSigner: false, isWritable: false },
      ...delegationAccounts(pit),
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: ER_VALIDATOR, isSigner: false, isWritable: false },
    ],
    data: new Uint8Array([1]),
  });
}

export function ixEnter(payer, owner, round) {
  const trader = traderPda(owner, round);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: new PublicKey(owner), isSigner: false, isWritable: false },
      { pubkey: trader, isSigner: false, isWritable: true },
      { pubkey: pitPda(), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: PROGRAM_ID, isSigner: false, isWritable: false },
      ...delegationAccounts(trader),
      { pubkey: ER_VALIDATOR, isSigner: false, isWritable: false },
    ],
    data: (() => { const b = new Uint8Array(5); b[0] = 2; new DataView(b.buffer).setUint32(1, round >>> 0, true); return b; })(),
  });
}

export function ixNewRound(payer) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: pitPda(), isSigner: false, isWritable: true },
      { pubkey: VRF_EPHEMERAL_QUEUE, isSigner: false, isWritable: true },
      { pubkey: VRF_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: requestIdentityPda(), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_SLOT_HASHES_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: new Uint8Array([3]),
  });
}

export function ixTick(payer, n = 1) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: pitPda(), isSigner: false, isWritable: true },
    ],
    data: new Uint8Array([5, Math.max(1, Math.min(16, n | 0))]),
  });
}

export function ixTrade(owner, trader, dir, size, atTick) {
  const data = new Uint8Array(14);
  data[0] = 6;
  const dv = new DataView(data.buffer);
  dv.setInt8(1, dir);
  dv.setBigInt64(2, BigInt(size), true);
  dv.setUint32(10, atTick >>> 0, true);
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: new PublicKey(owner), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(trader), isSigner: false, isWritable: true },
      { pubkey: pitPda(), isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function ixSettle(owner, trader) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: new PublicKey(owner), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(trader), isSigner: false, isWritable: true },
      { pubkey: pitPda(), isSigner: false, isWritable: false },
      { pubkey: MAGIC_CONTEXT_ID, isSigner: false, isWritable: true },
      { pubkey: MAGIC_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: new Uint8Array([7]),
  });
}

export function ixCommitPit(payer) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: pitPda(), isSigner: false, isWritable: true },
      { pubkey: MAGIC_CONTEXT_ID, isSigner: false, isWritable: true },
      { pubkey: MAGIC_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: new Uint8Array([8]),
  });
}

// ---------------------------------------------------------------- decoding

export function decodePit(buf) {
  if (!buf || buf.length < PIT_LEN) return null;
  const d = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    version: buf[0],
    status: buf[1],
    round: d.getUint32(4, true),
    tick: d.getUint32(8, true),
    roundLen: d.getUint32(12, true),
    base: d.getBigUint64(16, true),
    price: d.getBigUint64(24, true),
    seed: hex(buf.subarray(32, 64)),
    rng: d.getUint32(64, true),
    traders: d.getUint32(68, true),
    ticks: d.getUint32(72, true),
    lastReqSlot: Number(d.getBigUint64(76, true)),
    authority: new PublicKey(buf.subarray(84, 116)).toBase58(),
  };
}

export function decodeTrader(buf) {
  if (!buf || buf.length < TRADER_LEN) return null;
  const d = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    version: buf[0],
    status: buf[1],
    round: d.getUint32(4, true),
    balance: d.getBigInt64(8, true),
    position: d.getBigInt64(16, true),
    entry: d.getBigUint64(24, true),
    realized: d.getBigInt64(32, true),
    volume: d.getBigUint64(40, true),
    trades: d.getUint32(48, true),
    lastTick: d.getUint32(52, true),
    peak: d.getBigInt64(56, true),
    owner: new PublicKey(buf.subarray(64, 96)).toBase58(),
    pit: new PublicKey(buf.subarray(96, 128)).toBase58(),
    startSlot: Number(d.getBigUint64(128, true)),
    lastTradeSlot: Number(d.getBigUint64(136, true)),
    fees: Number(d.getBigUint64(144, true)),
  };
}

// ---------------------------------------------------------------- tape math

export function xorshift(x) {
  if (x === 0) x = 0x9e3779b9;
  x ^= x << 13; x >>>= 0;
  x ^= x >>> 17;
  x ^= x << 5; x >>>= 0;
  return x >>> 0;
}

export function stepPrice(price, rng, base) {
  const nx = xorshift(rng >>> 0);
  const d = BigInt(nx % 41) - 20n;
  let p = (BigInt(price) * (10000n + d)) / 10000n;
  const lo = BigInt(base) / 2n;
  const hi = BigInt(base) * 2n;
  if (p < lo) p = lo;
  if (p > hi) p = hi;
  return { price: p, rng: nx };
}

export function equity(balance, position, entry, price) {
  const unreal = (BigInt(position) * (BigInt(price) - BigInt(entry))) / 1000000n;
  return BigInt(balance) + unreal;
}

export const fmtUsd = (micro) => {
  const v = Number(micro) / 1e6;
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
export const fmtSigned = (micro) => {
  const v = Number(micro) / 1e6;
  return (v >= 0 ? '+' : '') + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
