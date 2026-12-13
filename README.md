# Grid

**Call UP or DOWN on the next close of a stock, index or commodity. Back a meme on your side. Built on Base.**

Players stake USDC on UP or DOWN for the next market close. Identical predictions share one pool, the losing pool pays the winners (5% fee), and FLAT rounds refund. Creators launch **meme tokens on a bonding curve** tied to a side and earn from the pool they rally. Position tokens (ERC-1155) can be sold early on an **Offer Board**. Settlement is a bonded reporter with dual-source attestation, a challenge window, and a 3-of-5 signer vote, so a wrong result can be caught and unwound.

Built for Base *Stocks Maxxing Season* (track: Meme and Community Economies).

> **Testnet prototype.** Stakes use a mintable test USDC on Base Sepolia. Not audited. Not investment advice. Not affiliated with any referenced company. The US is excluded at launch; each integrator and user is responsible for their own legal compliance.

## What is in here

| Path | What |
|---|---|
| `contracts/` | `GridPool`, `OfferBoard`, `Settlement`, `MemeFactory`, `MemeCurve`, `Blocklist`, `MockUSDC` (Solidity 0.8.24, OpenZeppelin 5) |
| `service/` | Scheduler (opens one round per market, calendar-aware) and reporter (report, attest, challenge, finalize) |
| `service/markets.json` | 24 markets: 13 US stocks (TSLA, NVDA, AAPL, AMZN, GOOGL, META, MSFT, SNDK, SPXC, COIN, MSTR, HOOD, PLTR) plus regional indexes, Gold, Brent, Copper, Silver |
| `app/` | Static frontend (no build step). Demo mode works offline; testnet mode uses your wallet |
| `scripts/` | `deploy-base-sepolia.js`, `deploy-local.js` |
| `test/` | 152 tests incl. an end-to-end run of the app's live adapter against the real contracts |

## Run the tests

```bash
npm install --legacy-peer-deps
npm test
```

## Try the app (demo mode, no wallet)

```bash
npm run serve    # http://localhost:8080
```

Use the demo clock to jump to lock and settle.

## Deploy to Base Sepolia

```bash
cp .env.example .env     # fill PRIVATE_KEY (throwaway funded wallet)
export $(grep -v '^#' .env | xargs)
npm run deploy:sepolia
```

The script deploys the stack, wires it, seeds pools, opens the first rounds, launches three demo memes, writes `deployments/baseSepolia.json`, and prints the addresses to paste into the app (Config sheet). Optional env: `USDC_ADDRESS`, `TREASURY`, `SCHEDULER`, `SIGNERS`, `REPORTER_A`, `REPORTER_B`, `WATCHER`. Without `SIGNERS`, five throwaway signer keys are written to `deployments/baseSepolia-signer-keys.json` (gitignored).

Then open the app, switch to **Testnet**, connect the wallet on Base Sepolia, paste the addresses, tap the faucet for test USDC, and stake.

## Builder Code

The app appends an [ERC-8021](https://docs.base.org/) attribution suffix to every transaction when a Builder Code is set in Config (`app/live.js`, `builderSuffix`). A test checks the calldata of every transaction ends with the suffix.

## Mechanics in brief

- Entries lock 5 minutes before the prior close (10 for Brent and Ibovespa). The next close decides UP, DOWN or FLAT.
- Payout = stake + stake / winPool x losePool x 0.95. Seed liquidity 50 USDC per side.
- Meme price = 0.0001 + 4e-8 x sold (1M tokens, about 20,100 USDC to buy all). 1% trade fee split creator/Grid. Sells are never blocked.
- Position tokens transfer only through the Offer Board at launch (1% seller fee). Open transfers are a one-way switch, off until regulation and mechanics permit.
- Settlement hardening: bonded reporter, continuity check, large-move guard, dual-source attestation, 2h challenge, 3h attest window, 3-of-5 signer vote with veto, slashing, 48h signer-change timelock, and a 48h refund backstop.
## Deployed on Base Sepolia (chain ID 84532)

| Contract | Address |
|---|---|
| GridPool | [0xFc53F0e6D3755a4Ca79aB0870E3d6f26B07f25bd](https://sepolia.basescan.org/address/0xFc53F0e6D3755a4Ca79aB0870E3d6f26B07f25bd) |
| OfferBoard | [0x28ce3736aC63ED44841285066FbE20018025cf1D](https://sepolia.basescan.org/address/0x28ce3736aC63ED44841285066FbE20018025cf1D) |
| MemeFactory | [0xBd71C453C5b5a9E15411B29d2498DA119cEC2033](https://sepolia.basescan.org/address/0xBd71C453C5b5a9E15411B29d2498DA119cEC2033) |
| Settlement | [0x9debA50E30b73F8eb16f590c39D4eA09ad85707d](https://sepolia.basescan.org/address/0x9debA50E30b73F8eb16f590c39D4eA09ad85707d) |
| Test USDC (mock) | [0xDCa2131155578fcaFd85c89C7524c9Df96214bED](https://sepolia.basescan.org/address/0xDCa2131155578fcaFd85c89C7524c9Df96214bED) |
| Blocklist | [0xE217226b46aaeb350c134473Ee854c0F42911CB9](https://sepolia.basescan.org/address/0xE217226b46aaeb350c134473Ee854c0F42911CB9) |

14 rounds are open (13 US stocks plus Nasdaq-100). Demo memes: Tesla Bulls, Nvidia Diamond Hands, Coin Flip Bears.

**Builder Code:** `bc_ua4wt0vl` (ERC-8021). Example stake carrying it, 10 USDC on UP backing a meme:
[0x8a98867ddc7d69dd35ffd72c2cf8bebca731512c039bdf172023f245d836bd64](https://sepolia.basescan.org/tx/0x8a98867ddc7d69dd35ffd72c2cf8bebca731512c039bdf172023f245d836bd64). The transaction input data ends with the code and the `8021…` marker.
## Known gaps

- Tokenized-stock tokens (the `...c` assets on Base mainnet) are not integrated yet; stock markets track the underlying close. Planned: token links and a Chainlink tokenized-equity feed as an onchain second source.
- Price sources in `service/sources.js` are mock/HTTP placeholders. No live feed is wired.
- Only the Nasdaq calendar is verified; other markets fail closed in the scheduler.
## Live app
https://egbe-labs.github.io/Grid/ (GitHub Pages). Demo mode works with no wallet. For testnet mode, use a wallet on Base Sepolia, switch the pill at the top right to Testnet, connect, tap the faucet for test USDC, then stake. The Base Sepolia addresses above are preloaded.
## License

MIT
