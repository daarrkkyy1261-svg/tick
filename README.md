# TICK — the market that moves every 250 milliseconds

**Live demo: https://daarrkkyy1261-svg.github.io/tick/**

**Demo video (33s): https://daarrkkyy1261-svg.github.io/tick/tick-demo-audio.mp4**

TICK is a trading floor that only exists inside a [MagicBlock Ephemeral Rollup](https://docs.magicblock.gg). The price tape is advanced by on-chain transactions four times a second, and the program itself rejects any order that references a stale tick. Your order has to land inside the tick — something a 400 ms Solana block cannot do.

Built for **Solana Blitz V11 — Play the Market**.

---

## Why this needs a rollup

Every other trading game could be a web2 app with a leaderboard. This one can't, and the reason is in one instruction:

```rust
// program.rs  (trade)
if at_tick + 8 < pit_tick {
    return Err(ProgramError::InvalidArgument);   // your order missed the tick
}
```

- The tape is **on-chain state**. A permissionless `tick` instruction advances it on the rollup, on a 250 ms grid.
- An order carries the tick it was priced at. If the tape has moved more than eight ticks (2 s) by the time the transaction is processed, the order is rejected by the program, not by the UI.
- On Solana L1 the block time is ~400 ms and confirmation is slower than that, so a venue at this cadence cannot exist there. On an ephemeral rollup it is the default: fills land in tens of milliseconds, and the account is committed back to Solana when the round closes.

## The four rollup-native pieces

| Piece | Where it runs | Why it matters |
|---|---|---|
| **Tape** | `tick` instruction on the ER, every 250 ms | 4 state updates per second on one account, paid for as normal transactions |
| **Randomness** | MagicBlock VRF, requested from *inside* the rollup (`DEFAULT_EPHEMERAL_QUEUE`) | Each round's price path is derived from a seed the oracle delivers with an on-chain proof. Nobody picks the tape. |
| **Fills** | `trade` on the ER | Freshness rule above, enforced on-chain |
| **Exit** | `settle` schedules a commit + undelegation | The final book lands on Solana base layer, so the leaderboard is read straight off Solana |

## How a round works

1. **Open a book.** `enter` creates a trader PDA and delegates it to the rollup in the same transaction. The house wallet pays the base-layer rent, so a visitor needs no wallet and no SOL.
2. **Request the seed.** `new_round` CPIs into the VRF program from the rollup; the oracle calls back into `consume_seed`, which writes the seed and starts the round.
3. **Trade the tape.** `tick` moves the price; `trade` fills at the live price with margin (5× max) and a 5 bps fee. 180 ticks = 45 seconds.
4. **Settle.** `settle` closes the book at the last price and calls `commit_and_undelegate`, so the result becomes a Solana account anyone can read.

## On-chain

| | |
|---|---|
| Program (devnet) | [`CUBLCqyPY71XfHZ3BK2FwhHzPcihcGhmFJyTDnvYhQaa`](https://explorer.solana.com/address/CUBLCqyPY71XfHZ3BK2FwhHzPcihcGhmFJyTDnvYhQaa?cluster=devnet) |
| Rollup | `devnet-as.magicblock.app` (Asia devnet validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57`) |
| VRF queue | `DEFAULT_EPHEMERAL_QUEUE` `5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc` |
| Delegation program | `DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh` |

Instructions: `InitPit`, `DelegatePit`, `Enter{round}`, `NewRound`, `ConsumeSeed{randomness}` (VRF callback), `Tick{n}`, `Trade{dir,size,at_tick}`, `Settle`, `CommitPit`.

The program is plain Rust against `solana-program` + `ephemeral-rollups-sdk` 0.18 (no Anchor), so the delegation CPI, the VRF request and the commit/undelegate calls are all visible in one file: [`program.rs`](program.rs).

## Repo layout

Every file sits at the repo root, because the demo ships as one self-contained page:

```
index.html      the built demo (single file, no external assets) - this is what the live URL serves
program.rs      the on-chain program: delegation, VRF, tape, fills, settlement
program-cargo.toml
tick-client.js  PDAs, instruction encoding, account decoding, tape math (shared by app + tests)
App.jsx         the trading floor UI
engine.js       rollup connection, transaction send path, polling
sponsor.js      the house wallet that opens a visitor's book
styles.css
main.jsx
package.json
vite.config.js
```

The live page is the artifact: open the URL, press **Enter the pit**, and buy or sell with the on-screen buttons. No wallet, no install.

## Notes

- **Devnet only.** Every number in the UI is test money.
- The **house key** in `src/sponsor.js` holds devnet SOL and does one thing: pay the rent and fee that open a visitor's book, so a judge can try the venue without installing a wallet. It never holds user funds and there is nothing to steal but test SOL.
- Your trading key is generated in your browser and stored in `localStorage`. Nothing else is stored on the device.
- A round is 45 seconds. If you arrive between rounds, press **Enter the pit** to request a fresh VRF seed and start the next one.
