//! TICK — a trading venue that lives inside an Ephemeral Rollup block.
//!
//! The tape (price path) is advanced by permissionless `Tick` instructions on the
//! Ephemeral Rollup. A trade is only valid if it references the *live* tick, so an
//! order that takes longer than two ticks (~500 ms) to land is rejected by the
//! program itself. That rule cannot be satisfied on a base layer with 400 ms+
//! block times: the venue only exists because settlement is sub-block.
//!
//! Randomness: each round's tape seed comes from MagicBlock VRF, requested from
//! inside the rollup (DEFAULT_EPHEMERAL_QUEUE) and consumed in a callback that the
//! VRF program authenticates with the scoped identity PDA.

use borsh::{BorshDeserialize, BorshSerialize};
use ephemeral_rollups_sdk::consts::DELEGATION_PROGRAM_ID;
use ephemeral_rollups_sdk::cpi::{delegate_account, DelegateAccounts, DelegateConfig};
use ephemeral_rollups_sdk::ephem::deprecated::v0::{
    commit_accounts, commit_and_undelegate_accounts,
};
use ephemeral_rollups_sdk::vrf::consts::{
    DEFAULT_EPHEMERAL_QUEUE, VRF_PROGRAM_ID,
};
use ephemeral_rollups_sdk::vrf::instructions::{
    create_request_randomness_ix_const, RequestRandomnessParams,
};
use ephemeral_rollups_sdk::vrf::types::SerializableAccountMeta;
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint::ProgramResult,
    program::invoke_signed,
    program_error::ProgramError,
    pubkey::Pubkey,
    system_instruction,
    sysvar::Sysvar,
};

solana_program::declare_id!("CUBLCqyPY71XfHZ3BK2FwhHzPcihcGhmFJyTDnvYhQaa");

pub const PIT_SEED: &[u8] = b"pit";
pub const TRADER_SEED: &[u8] = b"trader";
pub const IDENTITY_SEED: &[u8] = b"identity";

pub const PIT_LEN: usize = 128;
pub const TRADER_LEN: usize = 160;

pub const START_BALANCE: i64 = 1_000_000_000; // $1,000.000000
pub const BASE_PRICE: u64 = 200_000_000; // $200.000000
pub const MAX_LEVERAGE: i128 = 5;
pub const FEE_BPS: i128 = 5; // 0.05% of notional

// pit status
pub const ST_IDLE: u8 = 0;
pub const ST_PENDING: u8 = 1;
pub const ST_LIVE: u8 = 2;
pub const ST_CLOSED: u8 = 3;

// trader status
pub const TR_ACTIVE: u8 = 0;
pub const TR_SETTLED: u8 = 1;
pub const TR_BLOWN: u8 = 2;

#[derive(BorshSerialize, BorshDeserialize)]
enum Ix {
    InitPit { round_len: u32 },
    DelegatePit,
    Enter { round: u32 },
    NewRound,
    ConsumeSeed { randomness: [u8; 32] },
    Tick { n: u8 },
    Trade { dir: i8, size: i64, at_tick: u32 },
    Settle,
    CommitPit,
}

// ---------------------------------------------------------------- layout utils

fn rd_u32(d: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([d[o], d[o + 1], d[o + 2], d[o + 3]])
}
fn wr_u32(d: &mut [u8], o: usize, v: u32) {
    d[o..o + 4].copy_from_slice(&v.to_le_bytes());
}
fn rd_u64(d: &[u8], o: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[o..o + 8]);
    u64::from_le_bytes(b)
}
fn wr_u64(d: &mut [u8], o: usize, v: u64) {
    d[o..o + 8].copy_from_slice(&v.to_le_bytes());
}
fn rd_i64(d: &[u8], o: usize) -> i64 {
    rd_u64(d, o) as i64
}
fn wr_i64(d: &mut [u8], o: usize, v: i64) {
    wr_u64(d, o, v as u64);
}

// pit offsets
const P_VERSION: usize = 0;
const P_STATUS: usize = 1;
const P_ROUND: usize = 4;
const P_TICK: usize = 8;
const P_ROUND_LEN: usize = 12;
const P_BASE: usize = 16;
const P_PRICE: usize = 24;
const P_SEED: usize = 32;
const P_RNG: usize = 64;
const P_TRADERS: usize = 68;
const P_TICKS: usize = 72;
const P_LAST_REQ_SLOT: usize = 76;
const P_AUTHORITY: usize = 84;

// trader offsets
const T_VERSION: usize = 0;
const T_STATUS: usize = 1;
const T_ROUND: usize = 4;
const T_BALANCE: usize = 8;
const T_POSITION: usize = 16;
const T_ENTRY: usize = 24;
const T_REALIZED: usize = 32;
const T_VOLUME: usize = 40;
const T_TRADES: usize = 48;
const T_LAST_TICK: usize = 52;
const T_PEAK: usize = 56;
const T_OWNER: usize = 64;
const T_PIT: usize = 96;
const T_START_SLOT: usize = 128;
const T_LAST_TRADE_SLOT: usize = 136;
const T_FEES: usize = 144;

fn xorshift(mut x: u32) -> u32 {
    if x == 0 {
        x = 0x9E37_79B9;
    }
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    x
}

/// One step of the tape: +/-20 bps per tick, clamped to half..double the base.
fn step_price(price: u64, rng: &mut u32, base: u64) -> u64 {
    *rng = xorshift(*rng);
    let d = (*rng % 41) as i128 - 20;
    let p = price as i128 * (10_000 + d) / 10_000;
    let lo = (base as i128) / 2;
    let hi = (base as i128) * 2;
    let p = p.clamp(lo, hi);
    p as u64
}

fn notional(position: i64, price: u64) -> i128 {
    (position as i128) * (price as i128) / 1_000_000
}

fn equity(balance: i64, position: i64, entry: u64, price: u64) -> i128 {
    let unreal = (position as i128) * ((price as i128) - (entry as i128)) / 1_000_000;
    balance as i128 + unreal
}

// ---------------------------------------------------------------- entrypoint

solana_program::entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let ix = Ix::try_from_slice(data)?;
    match ix {
        Ix::InitPit { round_len } => init_pit(program_id, accounts, round_len),
        Ix::DelegatePit => delegate_pit(program_id, accounts),
        Ix::Enter { round } => enter(program_id, accounts, round),
        Ix::NewRound => new_round(program_id, accounts),
        Ix::ConsumeSeed { randomness } => consume_seed(program_id, accounts, randomness),
        Ix::Tick { n } => tick(program_id, accounts, n),
        Ix::Trade { dir, size, at_tick } => trade(program_id, accounts, dir, size, at_tick),
        Ix::Settle => settle(program_id, accounts),
        Ix::CommitPit => commit_pit(program_id, accounts),
    }
}

fn init_pit(program_id: &Pubkey, accounts: &[AccountInfo], round_len: u32) -> ProgramResult {
    let it = &mut accounts.iter();
    let payer = next_account_info(it)?;
    let pit = next_account_info(it)?;
    let system = next_account_info(it)?;

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (expected, bump) = Pubkey::find_program_address(&[PIT_SEED], program_id);
    if pit.key != &expected {
        return Err(ProgramError::InvalidSeeds);
    }
    if pit.data_len() != 0 {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    let rent = solana_program::rent::Rent::get()?;
    let lamports = rent.minimum_balance(PIT_LEN);
    let seeds: &[&[u8]] = &[PIT_SEED, &[bump]];
    solana_program::program::invoke_signed(
        &system_instruction::create_account(
            payer.key,
            pit.key,
            lamports,
            PIT_LEN as u64,
            program_id,
        ),
        &[payer.clone(), pit.clone(), system.clone()],
        &[seeds],
    )?;

    let clock = Clock::get()?;
    let mut d = pit.try_borrow_mut_data()?;
    d[P_VERSION] = 1;
    d[P_STATUS] = ST_IDLE;
    wr_u32(&mut d, P_ROUND, 0);
    wr_u32(&mut d, P_TICK, 0);
    wr_u32(&mut d, P_ROUND_LEN, round_len.clamp(20, 1200));
    wr_u64(&mut d, P_BASE, BASE_PRICE);
    wr_u64(&mut d, P_PRICE, BASE_PRICE);
    wr_u32(&mut d, P_RNG, 1);
    wr_u64(&mut d, P_LAST_REQ_SLOT, clock.slot.saturating_sub(10_000));
    d[P_AUTHORITY..P_AUTHORITY + 32].copy_from_slice(payer.key.as_ref());
    Ok(())
}

fn delegate_pit(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let payer = next_account_info(it)?;
    let pit = next_account_info(it)?;
    let owner_program = next_account_info(it)?;
    let buffer = next_account_info(it)?;
    let record = next_account_info(it)?;
    let metadata = next_account_info(it)?;
    let delegation_program = next_account_info(it)?;
    let system = next_account_info(it)?;
    let validator = it.next();

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if delegation_program.key != &DELEGATION_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if owner_program.key != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    let (_, _bump) = Pubkey::find_program_address(&[PIT_SEED], program_id);
    delegate_account(
        DelegateAccounts {
            payer,
            pda: pit,
            owner_program,
            buffer,
            delegation_record: record,
            delegation_metadata: metadata,
            delegation_program,
            system_program: system,
        },
        &[PIT_SEED],
        DelegateConfig {
            commit_frequency_ms: 0,
            validator: validator.map(|v| *v.key),
        },
    )?;
    Ok(())
}

fn trader_pda(program_id: &Pubkey, owner: &Pubkey, round: u32) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[TRADER_SEED, owner.as_ref(), &round.to_le_bytes()],
        program_id,
    )
}

fn enter(program_id: &Pubkey, accounts: &[AccountInfo], round: u32) -> ProgramResult {
    let it = &mut accounts.iter();
    let payer = next_account_info(it)?;
    let owner = next_account_info(it)?;
    let trader = next_account_info(it)?;
    let pit = next_account_info(it)?;
    let system = next_account_info(it)?;
    let owner_program = next_account_info(it)?;
    let buffer = next_account_info(it)?;
    let record = next_account_info(it)?;
    let metadata = next_account_info(it)?;
    let delegation_program = next_account_info(it)?;
    let validator = it.next();

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if delegation_program.key != &DELEGATION_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if owner_program.key != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    let (expected, bump) = trader_pda(program_id, owner.key, round);
    if trader.key != &expected {
        return Err(ProgramError::InvalidSeeds);
    }
    if trader.data_len() != 0 {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    let rent = solana_program::rent::Rent::get()?;
    let lamports = rent.minimum_balance(TRADER_LEN);
    let rb = round.to_le_bytes();
    let seeds_create: &[&[u8]] = &[TRADER_SEED, owner.key.as_ref(), &rb, &[bump]];
    let seeds_del: &[&[u8]] = &[TRADER_SEED, owner.key.as_ref(), &rb];
    solana_program::program::invoke_signed(
        &system_instruction::create_account(
            payer.key,
            trader.key,
            lamports,
            TRADER_LEN as u64,
            program_id,
        ),
        &[payer.clone(), trader.clone(), system.clone()],
        &[seeds_create],
    )?;

    let clock = Clock::get()?;
    {
        let mut d = trader.try_borrow_mut_data()?;
        d[T_VERSION] = 1;
        d[T_STATUS] = TR_ACTIVE;
        wr_u32(&mut d, T_ROUND, round);
        wr_i64(&mut d, T_BALANCE, START_BALANCE);
        wr_i64(&mut d, T_POSITION, 0);
        wr_u64(&mut d, T_ENTRY, 0);
        wr_i64(&mut d, T_REALIZED, 0);
        wr_u64(&mut d, T_VOLUME, 0);
        wr_u32(&mut d, T_TRADES, 0);
        wr_u32(&mut d, T_LAST_TICK, 0);
        wr_i64(&mut d, T_PEAK, START_BALANCE);
        d[T_OWNER..T_OWNER + 32].copy_from_slice(owner.key.as_ref());
        d[T_PIT..T_PIT + 32].copy_from_slice(pit.key.as_ref());
        wr_u64(&mut d, T_START_SLOT, clock.slot);
        wr_u64(&mut d, T_LAST_TRADE_SLOT, 0);
        wr_u64(&mut d, T_FEES, 0);
    }

    delegate_account(
        DelegateAccounts {
            payer,
            pda: trader,
            owner_program,
            buffer,
            delegation_record: record,
            delegation_metadata: metadata,
            delegation_program,
            system_program: system,
        },
        seeds_del,
        DelegateConfig {
            commit_frequency_ms: 0,
            validator: validator.map(|v| *v.key),
        },
    )?;
    Ok(())
}

fn new_round(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let payer = next_account_info(it)?;
    let pit = next_account_info(it)?;
    let oracle_queue = next_account_info(it)?;
    let vrf_program = next_account_info(it)?;
    let identity = next_account_info(it)?;
    let system = next_account_info(it)?;
    let slot_hashes = next_account_info(it)?;

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (expected, _) = Pubkey::find_program_address(&[PIT_SEED], program_id);
    if pit.key != &expected {
        return Err(ProgramError::InvalidSeeds);
    }
    if vrf_program.key != &VRF_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if oracle_queue.key != &DEFAULT_EPHEMERAL_QUEUE {
        return Err(ProgramError::InvalidArgument);
    }
    // request-side identity PDA of this program
    let (id_expected, id_bump) = Pubkey::find_program_address(&[IDENTITY_SEED], program_id);
    if identity.key != &id_expected {
        return Err(ProgramError::InvalidSeeds);
    }

    let clock = Clock::get()?;
    {
        let pd = pit.try_borrow_data()?;
        let status = pd[P_STATUS];
        let last_req = rd_u64(&pd, P_LAST_REQ_SLOT);
        let tick = rd_u32(&pd, P_TICK);
        let round_len = rd_u32(&pd, P_ROUND_LEN);
        let in_progress = status == ST_PENDING && clock.slot < last_req + 400;
        let live = status == ST_LIVE && tick < round_len;
        if in_progress || live {
            return Err(ProgramError::InvalidArgument);
        }
    }
    {
        let mut pd = pit.try_borrow_mut_data()?;
        pd[P_STATUS] = ST_PENDING;
        wr_u64(&mut pd, P_LAST_REQ_SLOT, clock.slot);
    }

    let params = RequestRandomnessParams {
        payer: *payer.key,
        oracle_queue: DEFAULT_EPHEMERAL_QUEUE,
        callback_program_id: *program_id,
        callback_discriminator: {
            let mut v = Vec::new();
            Ix::ConsumeSeed {
                randomness: [0u8; 32],
            }
            .serialize(&mut v)
            .ok();
            v.truncate(1);
            v
        },
        accounts_metas: Some(vec![SerializableAccountMeta {
            pubkey: *pit.key,
            is_signer: false,
            is_writable: true,
        }]),
        caller_seed: {
            let mut s = [0u8; 32];
            s[..8].copy_from_slice(&clock.slot.to_le_bytes());
            s[8..16].copy_from_slice(&clock.unix_timestamp.to_le_bytes());
            s[16..20].copy_from_slice(&rd_u32(&pit.try_borrow_data()?, P_ROUND).to_le_bytes());
            s
        },
        callback_args: None,
    };
    let identity_pubkey = ephemeral_rollups_sdk::vrf::consts::program_identity_pubkey(program_id);
    let ix = create_request_randomness_ix_const(params, identity_pubkey);
    let seeds: &[&[u8]] = &[IDENTITY_SEED, &[id_bump]];
    invoke_signed(
        &ix,
        &[
            payer.clone(),
            identity.clone(),
            oracle_queue.clone(),
            system.clone(),
            slot_hashes.clone(),
            vrf_program.clone(),
        ],
        &[seeds],
    )?;
    Ok(())
}

fn consume_seed(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    randomness: [u8; 32],
) -> ProgramResult {
    let it = &mut accounts.iter();
    let identity = next_account_info(it)?;
    let pit = next_account_info(it)?;

    // The VRF program signs the callback with PDA(["identity", program_id], VRF_PROGRAM_ID).
    let (scoped, _) = Pubkey::find_program_address(
        &[IDENTITY_SEED, program_id.as_ref()],
        &VRF_PROGRAM_ID,
    );
    if identity.key != &scoped || !identity.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (expected, _) = Pubkey::find_program_address(&[PIT_SEED], program_id);
    if pit.key != &expected {
        return Err(ProgramError::InvalidSeeds);
    }
    let clock = Clock::get()?;
    let mut d = pit.try_borrow_mut_data()?;
    let round = rd_u32(&d, P_ROUND).wrapping_add(1);
    wr_u32(&mut d, P_ROUND, round);
    wr_u32(&mut d, P_TICK, 0);
    wr_u32(&mut d, P_TICKS, 0);
    d[P_SEED..P_SEED + 32].copy_from_slice(&randomness);
    // seed the walk from the VRF output
    let mut rng = u32::from_le_bytes([randomness[0], randomness[1], randomness[2], randomness[3]]);
    if rng == 0 {
        rng = 0x1234_5678;
    }
    wr_u32(&mut d, P_RNG, rng);
    let base = rd_u64(&d, P_BASE);
    wr_u64(&mut d, P_PRICE, base);
    d[P_STATUS] = ST_LIVE;
    wr_u64(&mut d, P_LAST_REQ_SLOT, clock.slot);
    Ok(())
}

fn tick(program_id: &Pubkey, accounts: &[AccountInfo], n: u8) -> ProgramResult {
    let it = &mut accounts.iter();
    let _payer = next_account_info(it)?;
    let pit = next_account_info(it)?;
    let (expected, _) = Pubkey::find_program_address(&[PIT_SEED], program_id);
    if pit.key != &expected {
        return Err(ProgramError::InvalidSeeds);
    }
    let mut d = pit.try_borrow_mut_data()?;
    if d[P_STATUS] != ST_LIVE {
        return Err(ProgramError::InvalidArgument);
    }
    let round_len = rd_u32(&d, P_ROUND_LEN);
    let mut t = rd_u32(&d, P_TICK);
    if t >= round_len {
        d[P_STATUS] = ST_CLOSED;
        return Err(ProgramError::InvalidArgument);
    }
    let base = rd_u64(&d, P_BASE);
    let mut price = rd_u64(&d, P_PRICE);
    let mut rng = rd_u32(&d, P_RNG);
    let mut ticks = rd_u32(&d, P_TICKS);
    let steps = (n as u32).clamp(1, 16);
    for _ in 0..steps {
        if t >= round_len {
            break;
        }
        price = step_price(price, &mut rng, base);
        t += 1;
        ticks += 1;
    }
    wr_u32(&mut d, P_RNG, rng);
    wr_u64(&mut d, P_PRICE, price);
    wr_u32(&mut d, P_TICK, t);
    wr_u32(&mut d, P_TICKS, ticks);
    if t >= round_len {
        d[P_STATUS] = ST_CLOSED;
    }
    Ok(())
}

fn trade(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    dir: i8,
    size: i64,
    at_tick: u32,
) -> ProgramResult {
    let it = &mut accounts.iter();
    let owner = next_account_info(it)?;
    let trader = next_account_info(it)?;
    let pit = next_account_info(it)?;

    if !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if size <= 0 {
        return Err(ProgramError::InvalidArgument);
    }
    let clock = Clock::get()?;
    let (pit_key, _) = Pubkey::find_program_address(&[PIT_SEED], program_id);
    if pit.key != &pit_key {
        return Err(ProgramError::InvalidSeeds);
    }

    let pd = pit.try_borrow_data()?;
    if pd[P_STATUS] != ST_LIVE {
        return Err(ProgramError::InvalidArgument);
    }
    let pit_tick = rd_u32(&pd, P_TICK);
    let price = rd_u64(&pd, P_PRICE);
    let round = rd_u32(&pd, P_ROUND);
    drop(pd);

    // THE RULE: your order must reference the live tick. Two ticks of slack.
    if at_tick + 4 < pit_tick {
        solana_program::msg!("stale tick: order {} vs live {}", at_tick, pit_tick);
        return Err(ProgramError::InvalidArgument);
    }
    if at_tick > pit_tick {
        return Err(ProgramError::InvalidArgument);
    }

    let mut d = trader.try_borrow_mut_data()?;
    if d.len() < TRADER_LEN {
        return Err(ProgramError::UninitializedAccount);
    }
    if &d[T_PIT..T_PIT + 32] != pit.key.as_ref() {
        return Err(ProgramError::InvalidArgument);
    }
    if &d[T_OWNER..T_OWNER + 32] != owner.key.as_ref() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if rd_u32(&d, T_ROUND) != round {
        return Err(ProgramError::InvalidArgument);
    }
    if d[T_STATUS] != TR_ACTIVE {
        return Err(ProgramError::InvalidArgument);
    }

    let mut balance = rd_i64(&d, T_BALANCE);
    let mut position = rd_i64(&d, T_POSITION);
    let mut entry = rd_u64(&d, T_ENTRY);
    let mut realized = rd_i64(&d, T_REALIZED);
    let mut volume = rd_u64(&d, T_VOLUME);
    let mut fees = rd_u64(&d, T_FEES);
    let fill = price as i128;

    let delta: i128 = if dir == 0 { -position as i128 } else { dir as i128 * size as i128 };

    if delta != 0 {
        let same_side = position == 0 || (position > 0) == (delta > 0);
        if same_side {
            let new_pos = position as i128 + delta;
            if new_pos != 0 {
                let cur_notional = (position as i128) * (entry as i128);
                let add_notional = delta * fill;
                entry = ((cur_notional + add_notional) / new_pos).max(0) as u64;
            }
            position = new_pos as i64;
        } else {
            let close = (position as i128).abs().min(delta.abs());
            let pnl = close * (fill - entry as i128) / 1_000_000
                * (if position > 0 { 1 } else { -1 });
            realized += pnl as i64;
            balance += pnl as i64;
            let remaining = position as i128 + delta;
            if remaining == 0 {
                position = 0;
                entry = 0;
            } else if (remaining > 0) == (position > 0) {
                position = remaining as i64;
            } else {
                position = remaining as i64;
                entry = fill as u64;
            }
        }
        let traded_notional = (delta.abs() * fill / 1_000_000) as u64;
        let fee = (traded_notional as i128 * FEE_BPS / 10_000) as u64;
        balance -= fee as i64;
        fees += fee;
        volume += traded_notional;
    }

    // margin check on the resulting book
    let eq = equity(balance, position, entry, price);
    if eq <= 0 {
        d[T_STATUS] = TR_BLOWN;
        wr_i64(&mut d, T_BALANCE, 0);
        wr_i64(&mut d, T_POSITION, 0);
        wr_u64(&mut d, T_ENTRY, 0);
        wr_i64(&mut d, T_REALIZED, realized);
        wr_u64(&mut d, T_VOLUME, volume);
        wr_u64(&mut d, T_FEES, fees);
        let tr = rd_u32(&d, T_TRADES);
        wr_u32(&mut d, T_TRADES, tr + 1);
        wr_u32(&mut d, T_LAST_TICK, pit_tick);
        wr_u64(&mut d, T_LAST_TRADE_SLOT, clock.slot);
        return Ok(());
    }
    let notion = notional(position, price).abs();
    if notion > eq * MAX_LEVERAGE {
        return Err(ProgramError::InsufficientFunds);
    }

    wr_i64(&mut d, T_BALANCE, balance);
    wr_i64(&mut d, T_POSITION, position);
    wr_u64(&mut d, T_ENTRY, entry);
    wr_i64(&mut d, T_REALIZED, realized);
    wr_u64(&mut d, T_VOLUME, volume);
    wr_u64(&mut d, T_FEES, fees);
    let tr2 = rd_u32(&d, T_TRADES);
    wr_u32(&mut d, T_TRADES, tr2 + 1);
    wr_u32(&mut d, T_LAST_TICK, pit_tick);
    wr_u64(&mut d, T_LAST_TRADE_SLOT, clock.slot);
    let peak = rd_i64(&d, T_PEAK);
    if eq > peak as i128 {
        wr_i64(&mut d, T_PEAK, eq as i64);
    }
    Ok(())
}

fn settle(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let owner = next_account_info(it)?;
    let trader = next_account_info(it)?;
    let pit = next_account_info(it)?;
    let magic_context = next_account_info(it)?;
    let magic_program = next_account_info(it)?;

    if !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let pd = pit.try_borrow_data()?;
    let price = rd_u64(&pd, P_PRICE);
    drop(pd);

    let mut d = trader.try_borrow_mut_data()?;
    if d.len() < TRADER_LEN {
        return Err(ProgramError::UninitializedAccount);
    }
    if &d[T_OWNER..T_OWNER + 32] != owner.key.as_ref() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if d[T_STATUS] == TR_SETTLED {
        return Err(ProgramError::InvalidArgument);
    }
    let balance = rd_i64(&d, T_BALANCE);
    let position = rd_i64(&d, T_POSITION);
    let entry = rd_u64(&d, T_ENTRY);
    let eq = equity(balance, position, entry, price);
    let final_eq = if eq < 0 { 0 } else { eq as i64 };
    wr_i64(&mut d, T_BALANCE, final_eq);
    wr_i64(&mut d, T_POSITION, 0);
    wr_u64(&mut d, T_ENTRY, 0);
    if d[T_STATUS] != TR_BLOWN {
        d[T_STATUS] = if final_eq == 0 { TR_BLOWN } else { TR_SETTLED };
    }
    let peak = rd_i64(&d, T_PEAK);
    if final_eq > peak {
        wr_i64(&mut d, T_PEAK, final_eq);
    }
    drop(d);

    commit_and_undelegate_accounts(
        owner,
        vec![trader],
        magic_context,
        magic_program,
        None,
    )?;
    let _ = program_id;
    Ok(())
}

fn commit_pit(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let payer = next_account_info(it)?;
    let pit = next_account_info(it)?;
    let magic_context = next_account_info(it)?;
    let magic_program = next_account_info(it)?;
    let (expected, _) = Pubkey::find_program_address(&[PIT_SEED], program_id);
    if pit.key != &expected {
        return Err(ProgramError::InvalidSeeds);
    }
    commit_accounts(payer, vec![pit], magic_context, magic_program, None)?;
    Ok(())
}

// ---------------------------------------------------------------- helpers used
// by the client (documented ABI surface)

/// Exposed for the client: pit account layout size.
pub const fn pit_len() -> usize {
    PIT_LEN
}
/// Exposed for the client: trader account layout size.
pub const fn trader_len() -> usize {
    TRADER_LEN
}
