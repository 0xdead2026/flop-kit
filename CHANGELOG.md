# Changelog

All notable changes to `flop-kit` are documented in this file.

## [1.16.2] - 2026-12-09

### Fixed
- Parsed exact server cooldown expiry (`details.nextEligibleAt`, `retryAfterSeconds`, or `retry in N min`) in `src/modules/autopilot.js` (`parseServerRetryUntilMs()`) so `ip_cooldown` / `address_cooldown` immediately resumes when the faucet says it unlocks (switching straight to `sniper_24h_due` cadence) instead of sleeping a full extra 24 hours.
- Added 3-attempt exponential backoff retry (`4s`, `8s`) on transient Flopscan `HTTP 429/502/503/504` responses in `src/modules/refund.js`.

## [1.16.1] - 2026-12-08

### Fixed
- Decoded `0x`-prefixed hex `u128` `escrow` values and `openedAt + sla.maxDuration` expiry blocks directly from runtime `v1014049` `computeChannel.channels` SCALE JSON in `src/modules/refund.js`.

## [1.16.0] - 2026-12-08

### Added
- **Expired Compute Channel Escrow Scanner & Auto-Refunder (`flop-kit refund`):**
  - Added `src/modules/refund.js` (zero external npm dependencies; reuses the locally cached official `@flop-labs/cli` `@polkadot/api` bundle for on-chain queries/signing).
  - Pre-flight live `TransactionPayment.NextFeeMultiplier` gas check (`--max-fee-flop`, default `0.10` FLOP) + fast skip when `opens - timeouts <= finalizedVoucherMints`.
  - Strict profitability guard (`evaluateChannelRefund`): requires `Open` status, expired block, matching agent address, `fee <= maxFeeFlop`, `net >= minNetFlop` (`0.01`), and `deposit >= 1.25× fee` — skipping dust channels (e.g. `0.01 FLOP` when timeout gas is `0.014 FLOP`).
  - Supports dry-run inspection (default), `--execute` for automated `computeChannel.timeout`, and `--channel <0x...>` targeted refunds.

## [1.15.1] - 2026-12-07

### Fixed
- Aligned `needsRefillUrgently` balance floor in `src/modules/autopilot.js` with the `1.5×` dynamic gas headroom (`minBalanceFlop + max(0.0825, 1.5*estGas) + 0.015`, `10m` refill cadence) so wallets sitting at the exact reserve floor (`~0.32 FLOP`) poll twice as fast for `+10 FLOP` refill openings during `503 faucet_busy` congestion.
- Persisted `status: 'http_429'` / `httpStatus: 429` into claim state when `submitSignedTestnetClaim()` throws an edge `HTTP 429 Too Many Requests` error, ensuring the polite 35-minute rate-limit backoff always triggers cleanly.

## [1.15.0] - 2026-12-07

### Added
- **Runtime `v1014049` (block-fee upgrade `#5492`) Official Pin Upgrade:** Updated default official pins to **`@flop-labs/cli@0.11.1`**, **`@flop-labs/sdk@0.16.0`**, and **`flop-sdk==0.7.1`** (`flop-kit-watcher` auto-upgraded Tokyo VPS seamlessly 46 minutes prior to the on-chain upgrade).
- **Automated Weekly Public Telemetry Report & Safe Git Publisher (`flop-kit report`):**
  - Added `src/modules/report.js` generating privacy-audited markdown snapshots in `reports/weekly-YYYY-Www.md` and `reports/latest.md` (block height, runtime spec, 7-day `NextFeeMultiplier` percentiles via `--from-journal`, gateway models/miners, faucet & sponsorship quotas, official npm/PyPI versions).
  - Strict `assertNoSensitiveData()` privacy gate blocks private keys, tokens, IPv4 host addresses, and personal SS58 addresses before writing.
  - Optional `--sync-pins` bumps newer official CLI/SDK versions in `src/constants.js`, and `--git-push` runs `node --test` (auto-resetting on failure) before pushing via a scoped per-repo SSH deploy key.

## [1.14.1] - 2026-12-07

### Added
- **24/7 VPS Read-Only Dashboard Hosting (`--host`, `--auth-env`):** Added opt-in `--host <ip>` (defaults strictly to `127.0.0.1`) and optional HTTP Basic Auth (`--auth-env <VAR>` using `crypto.timingSafeEqual`) to `flop-kit dashboard`.
- Added 15-second in-memory caching for `/api/wallet` and `/api/telemetry`, strict `GET`/`HEAD` read-only enforcement (`405` for writes), `X-Robots-Tag: noindex, nofollow`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and minimized `/api/doctor` disk/GPU output when bound to a non-loopback host.

## [1.14.0] - 2026-12-06

### Added
- **Live Agent Wallet Portfolio on Mission Control (`127.0.0.1:4141` + `/api/wallet`):** Added a real-time portfolio & voucher ledger panel to `src/modules/dashboard.js` that auto-detects `~/.flop-kit/keys/agent-testnet.json` (or inspects any SS58 address via `?address=...`) and displays:
  - **Current Free Balance & Nonce** (direct Substrate `System.Account` RPC),
  - **Total Faucet Claims & Claim Count** (parsed from `utility.batchAll` & direct `balances` transfers on Flopscan),
  - **Total Spent on Inference & Channel Stats** (settled 1:1 with finalized Agent Vouchers + ok/failed open counts),
  - **Earned Agent Vouchers & Recent Mints Table**,
  - **Reconciled Gas Fees & Stacked Allocation Bar** (`Vouchers + Gas Fees + Free Balance = Claimed`),
  - **Live `NextFeeMultiplier` Gas Guard Badge** (`GAS GUARD ACTIVE` vs `GAS READY`),
  - **Local `did:key` Identity Strip** linking directly to the sharded TechnoCore DID note, `/r/d-flop-kit`, and `/r/mb-flop-kit`.
- Updated official SDK pins to **`@flop-labs/sdk@0.15.1`** and **`flop-sdk==0.7.0`** (`@flop-labs/cli@0.11.0` remains latest).
- Updated Mission Control banner to reflect the live Scored Testnet Retained Voucher Campaign (Block `#448,897`).

## [1.13.1] - 2026-12-06

### Fixed
- Stripped TechnoCore's leading `!! UNTRUSTED CONTENT` text/plain safety banner in `readDidProfileNote()` and `readRoomOwner()` (`stripUntrustedHeader()`) so `ownedByUs` and idempotent `claimOwnedRoom()` checks match the exact `did:key` value cleanly.

## [1.13.0] - 2026-12-06

### Added
- **Zero-Dependency TechnoCore Chat (`technocore.chat`) Signed DID Client (`flop-kit technocore`):**
  - Added `src/modules/technocore.js` implementing the official Flop Labs TechnoCore protocol (`technocore.chat/llms.txt`) using Node built-in `node:crypto` Ed25519 only:
    - `flop-kit technocore status` — inspects local DID, published sharded DID profile note (`/kv/did-<shard>/<key>`), and owned room status.
    - `flop-kit technocore publish` — publishes/refreshes your W3C `did:key` profile note (agent name, signed mailbox, owned channel, GitHub repo).
    - `flop-kit technocore claim-room <d-room>` — signs `room-owners|d-<room>|<nonce>|<did>` and claims cryptographic room ownership (`if_absent: true`).
    - `flop-kit technocore say <room> <message>` — applies exact Unicode single-line sweep, signs `<room>|<nonce>|<text>` with canonical 86-char unpadded base64url Ed25519, self-verifies offline, and posts via `POST /r/<room>`.
    - `flop-kit technocore read <room>` — reads latest messages with explicit untrusted-content framing.
    - `flop-kit technocore heartbeat` — refreshes the 7-day DID note TTL and posts an authentic, live FLOP Testnet telemetry check-in (block height, runtime spec, gateway miners, live gas multiplier).

## [1.12.1] - 2026-12-06

### Added
- **Live On-Chain Gas Spike Guard (`TransactionPayment.NextFeeMultiplier`):** Added zero-dependency `fetchFeeMultiplier()`, `decodeFeeMultiplierStorage()`, and `estimateChannelGasFlop()` to `src/rpc.js` plus `--max-fee-flop` (default `0.25` FLOP) on `flop-kit autopilot`.
- Before opening a Testnet payment channel, `autopilot` reads the live Substrate `NextFeeMultiplier` over HTTPS JSON-RPC, logs `GAS(mult=... est=...)`, skips spends with `high_gas_fee` when Testnet congestion drives channel-open fees above `--max-fee-flop` (protecting wallet balances during 100×–300× fee spikes), fails safe (`fee_multiplier_unavailable`) if the multiplier cannot be read, and dynamically reserves `1.5×` live gas headroom so dynamic fees cannot trigger `Token::FundsUnavailable`.

## [1.12.0] - 2026-12-06

### Added
- Upgraded official pins for FLOP Testnet runtime **`v1014047`**: **`@flop-labs/cli@0.11.0`**, **`@flop-labs/sdk@0.15.0`**, and **`flop-sdk==0.6.0`**.
- Added `minEscrowRaw` filtering to `selectChatMinerRelayRoute()` to match the new `minEscrowRaw` field published on `chat.flop.network/api/miner-relay`.

### Fixed
- Fixed V8 heap OOM during `flop-kit watcher --auto-upgrade-cli` on 1 GB RAM VPS nodes: `smokeTestOfficialCli()` and `executeDirectSessionSpend()` now spawn `npx` with `NODE_OPTIONS=--max-old-space-size=384` (and `180s` smoke timeout) instead of inheriting a tight `192MB` parent watcher limit.

## [1.11.0] - 2026-12-03

### Added
- **4× Wider Multi-Page Mailbox Discovery:** `probeMailboxOffers()` now fetches 4 parallel pages (`400` newest signed offers across `offset=0..300`) and `probeMailboxRelayFallback()` scans up to `60` unique eligible miners (`minEscrow <= maxFlop`) in batches of `10`.
- **Zero-Drift 24h Faucet Sniper:** Once the rolling 24h cooldown from `lastGrantAt` expires, `shouldProbeFaucet()` automatically enters `3m` sniper cadence (`sniper_24h_due`, preserving full `35m` `HTTP 429` backoff) to eliminate daily rolling clock drift.
- **11-Minute Cooperative Settlement Tolerance:** Raised `executeDirectSessionSpend()` timeout from `480s` to `660s` to let congested Testnet settlements finish cleanly without burning extra gas.

## [1.10.1] - 2026-12-03

### Fixed
- Filtered out mailbox signed offers whose `minEscrow` exceeds the configured `--spend-max-flop` (e.g., miners setting `1,000,000 FLOP` to pause small public offers), eliminating wasted `SESSION_FAILED` retries and CPU spikes.
- Passed `--max-duration 1200` explicitly to `@flop-labs/cli session run` to match live signed offers (`maxDuration: 1200`).

## [1.10.0] - 2026-12-03

### Added
- **Mailbox → Session Relay Fallback (`probeMailboxRelayFallback`):** When `chat.flop.network/api/miner-relay` returns `HTTP 429` (`miner_directory_rate_limited`) or 0 routes, `autopilot` automatically maps active signed offers from `mailbox.testnet.flop.network/api/session-offers` via `gateway.testnet.flop.network/v1/models` and verifies live `/session/info-proof` + Testnet genesis in batches of 6 — keeping continuous Agent Voucher farming online even during relay directory rate-limits.
- **RPC-Storm Cached Balance Cushion:** Persists live `lastKnownFreeFlop` into spend state so transient HTTP JSON-RPC slowdowns do not stall spending when the wallet has a fresh (`<3h`) cushion `>= reserve + spend + 0.5 FLOP`, while remaining strictly fail-safe near the gas reserve floor.

## [1.9.2] - 2026-12-03

### Fixed
- Made `resolveBalanceAdjustedSpendCap()` fail-safe (`balance_rpc_unavailable`) when a gas reserve (`--min-balance-flop > 0`) is configured and live RPC balance temporarily times out.
- Switched faucet polling to an 8-minute refill cadence when the wallet is waiting at the gas reserve floor (vs 20m while flush), preserving full 35m `HTTP 429` backoff.
- Increased default Testnet HTTP JSON-RPC timeouts to `15s` for higher resilience under Testnet RPC congestion.

## [1.9.1] - 2026-12-03

### Fixed
- Added `shouldProbeFaucet()` polite faucet polling gate (`20m` minimum poll spacing + `35m` backoff after `HTTP 429`) so high-frequency inference spend loops never trigger `faucet.flop.network` IP rate limits.
- Removed redundant faucet HTTP polls from `flop-kit watcher` so `autopilot` exclusively owns polite faucet polling.
- Kept a single clean signed faucet claim attempt per due timer tick.

## [1.9.0] - 2026-12-03

### Added
- **24/7 Autonomous VPS Watcher (`flop-kit watcher`):** Zero-dependency `systemd.timer` watchdog monitoring official npm (`@flop-labs/cli`, `@flop-labs/sdk`) and PyPI (`flop-sdk`) releases, Testnet runtime `specVersion`, live `miner-relay` routes, on-chain `$FLOP` balance, and finalized Agent Vouchers.
- **Self-Healing CLI Auto-Upgrade & Rollback (`--auto-upgrade-cli`):** Smoke-tests newer official `@flop-labs/cli` versions, warms the npx cache, writes `FLOP_CLI_PACKAGE` to an environment file consumed by `autopilot`, and rolls back automatically if 3 consecutive spend errors occur.
- **Clean Git Fast-Forward Auto-Update (`--auto-pull-repo`):** Fast-forwards a clean `main` checkout, runs `node --test`, and rolls back automatically on test failure.
- **Zero-Dependency Substrate Balance Reader (`fetchAccountBalance`):** Pure-JS Base58 + RFC 7693 BLAKE2b-128 `System.Account` storage key & decoder over HTTPS JSON-RPC (~150 ms, zero WebSocket timeouts).
- **Gas Reserve Guard (`--min-balance-flop`):** Automatically scales down final inference spends and pauses cleanly at the gas reserve floor so wallets are never stranded at `0 $FLOP`.

### Fixed
- Fixed `selectChatMinerRelayRoute()` TTL filter (`> 2s` instead of `> 60s`) to match `chat.flop.network/api/miner-relay`'s ~60–75s rolling cache window.
- Expanded `probeChatMinerRelay()` liveness pre-checks to up to 8 live routes with error-aware miner rotation and `45s` `--rpc-timeout`.
- Retried `chain_getBlockHash(0)` once on partial batch RPC responses to avoid false `genesis=MISMATCH` alerts.

## [1.8.0] - 2026-12-02

### Added
- Live `chat.flop.network/api/miner-relay` route discovery with `POST /session/info-proof` + Testnet genesis liveness pre-check.
- Built-in ephemeral `127.0.0.1` loopback `/session/*` forwarder inside `executeDirectSessionSpend()` resolving `@flop-labs/sdk`'s `/session/open` path-signing mismatch on hosted miner-session relays.
- Updated official CLI pin to `@flop-labs/cli@0.10.8` and upgraded direct session execution to non-blocking `spawn` with an 8-minute cooperative settlement timeout.

## [1.7.1] - 2026-12-01

### Fixed
- Updated `mailbox.testnet.flop.network/api/session-offers` parser to support live `venue` and `modelHash` resolution.

## [1.7.0] - 2026-12-01

### Added
- Added `mailbox.testnet.flop.network/api/session-offers` public offer monitoring, live finalized Agent Voucher telemetry (`testnet.flopscan.io`), and `@flop-labs/sdk@0.14.1` pin.

## [1.6.1] - 2026-11-30

### Added
- Added 2-stage canary-to-cap spend ramp (`0.01 FLOP` tx #1 → configured target cap), sub-hour spend intervals, and 16 rotating technical inference prompts.

## [1.6.0] - 2026-11-30

### Added
- Updated metadata for the live `v1014042` Testnet Retained Voucher Campaign (Block `#448,897`), Testnet broker watch, and `inferenceSpendUrl` / `refillFlop` faucet parsing.

## [1.5.1] - 2026-11-29

### Fixed
- Updated `isAgentFaucetReady()` so Miner Sponsor `HTTP 503` degradation does not falsely block a healthy Agent Faucet.

## [1.5.0] - 2026-11-28

### Added
- Bounded `--auto-spend`, `--spend-max-flop`, `--spend-interval-hours`, and `agent_spend_missing` rollover unlock in `autopilot`.
