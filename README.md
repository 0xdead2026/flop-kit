# flop-kit

**Zero-Dependency, Bilingual (EN/TR) Interactive CLI Cockpit, 24/7 Testnet Voucher Autopilot, Self-Healing VPS Watcher & Local Mission Control Dashboard for the FLOP Network Testnet.**

[English](README.md) | [Türkçe](README.tr.md)

![Version v1.16.0](https://img.shields.io/badge/version-v1.16.0-06b6d4?style=flat-square)
![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20%20(CLI%2022%2B)-339933?style=flat-square&logo=node.js&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0%20packages-22d3ee?style=flat-square)
![Tests 18/18](https://img.shields.io/badge/tests-18%2F18%20passing-10b981?style=flat-square)
![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)
![Languages: EN / TR](https://img.shields.io/badge/i18n-EN%20%2F%20TR-c084fc?style=flat-square)

---

## Why `flop-kit` Is Different

Most testnet setup scripts are opaque wrappers with dozens of external dependencies and outdated commands. `flop-kit` is engineered from scratch around the **official Flop Labs documentation** (`docs.flop.network`, `flop.network/llms.txt`, and `@flop-labs/cli@0.11.1` / `@flop-labs/sdk@0.16.0`):

* **0 External Dependencies:** Pure modern Node.js ESM (`"dependencies": {}`). No `npm install`, no Python `venv` headaches, zero supply-chain risk — every line is auditable in minutes.
* **Live Scored Agent Voucher Autopilot (`v1.8.0` – `v1.9.1`):** Discovers live verified Testnet miners via `chat.flop.network/api/miner-relay` (plus `mailbox.testnet.flop.network/api/session-offers` and Testnet broker/gateway fallbacks), verifies Testnet genesis with `POST /session/info-proof` before opening a channel, rotates across live miners (auto-skipping errored/busy miners), and uses a built-in ephemeral `127.0.0.1` loopback `/session/*` forwarder to settle cooperative channels 1:1 into finalized **Agent Vouchers** on `v1014042`.
* **Zero-Dependency Substrate Balance Reader & Gas Reserve Guard (`v1.9.0`):** Reads live on-chain free `$FLOP` balance and nonce directly from `System.Account` storage via pure-JS Base58 + RFC 7693 BLAKE2b-128 over HTTPS JSON-RPC (~150 ms, zero WebSocket timeouts). Enforces `--min-balance-flop` and automatically scales down final spends so aggressive farming never strands a wallet at 0 gas.
* **24/7 Self-Healing VPS Watcher (`watcher`, `v1.9.0`):** Zero-idle-RAM `systemd.timer` watchdog that monitors npm (`@flop-labs/cli`, `@flop-labs/sdk`), PyPI (`flop-sdk`), Testnet runtime `specVersion`, live miner-relay routes, wallet balance, and finalized Agent Vouchers. Supports opt-in `--auto-upgrade-cli` (smoke-tests new official CLI releases, warms npx cache, and auto-rolls back after 3 consecutive spend errors), `--auto-pull-repo` (fast-forwards clean `main` + verifies `node --test` with auto-rollback), and optional Telegram state-change alerts.
* **Polite Daily `+10 $FLOP` Signed Faucet Claim (`claim` + `v1.9.1` backoff):** Implements the official `flop-faucet-agent/v1` signed flow (`/v1/testnet/agent-claims`) with genesis verification, `agent_spend_missing` rollover unlock, 20-minute poll spacing, and 35-minute `HTTP 429` rate-limit backoff.
* **Live Testnet Gateway, Mailbox & Voucher Telemetry:** Queries `gateway.testnet.flop.network` (`/health`, `/v1/models`), `testnet.flopscan.io` finalized Agent Vouchers, and `faucet.flop.network` (`/chain`, `/limits`) across `status`, `autopilot`, `watcher`, and `dashboard`.
* **Encrypted Ed25519 `did:key` & TechnoCore Chat Client (`did`, `technocore`, `v1.13.0`):** Zero-dependency W3C `did:key:z6Mk...` generator + full TechnoCore (`https://technocore.chat`) signed client: publishes sharded DID profile notes (`/kv/did-<shard>/<key>`), claims ownable `d-<room>` channels via signed KV writes, posts canonical Ed25519-signed messages (`POST /r/<room>`), and supports periodic authentic FLOP Testnet telemetry heartbeats (`flop-kit technocore heartbeat`).
* **Expired Channel Auto-Refunder (`refund`, `v1.16.0`):** Scans unclosed `computeChannel` offers, verifies live `NextFeeMultiplier` and exact `paymentInfo` partial fees against `wss://testnet.flop.network` (zero third-party sites), skips unprofitable dust channels (`deposit < 1.25× fee`), and safely executes `computeChannel.timeout` (`--execute`) to recover stuck `$FLOP` escrow.
* **Automated Weekly Public Telemetry Reports (`report`, `v1.15.0`):** Generates privacy-audited weekly FLOP Testnet snapshots (`reports/weekly-YYYY-Www.md` + `reports/latest.md`) including 7-day `NextFeeMultiplier` gas percentiles (`--from-journal`), gateway models/miners, faucet & sponsorship quotas, and optional `--sync-pins --git-push` via a scoped per-repo SSH deploy key (refuses writes if any secret, IPv4, or SS58 address is detected).
* **Dual Interface (TUI + Web Dashboard):** Keyboard-driven ANSI **Terminal Cockpit** + local-only **Mission Control Web UI** (`127.0.0.1:4141`) with live telemetry, 3:1 unlock simulator, and anti-phishing verifier.

---

## Quickstart (Zero Install Required)

Requires **Node.js 20+** (Node **22+** recommended for running official `@flop-labs/cli@0.11.0`).

```bash
git clone https://github.com/0xdead2026/flop-kit.git
cd flop-kit
node bin/flop-kit.js
```

Or launch the **Local Mission Control Web Dashboard** directly:

```bash
node bin/flop-kit.js dashboard
# Open http://127.0.0.1:4141 in your browser
```

---

## CLI Commands

| Command | Description |
| :--- | :--- |
| `node bin/flop-kit.js` | Launch interactive Terminal Cockpit (`↑/↓`, `1-9`, `[L]` EN/TR, `[Q]` quit) |
| `node bin/flop-kit.js status [--json]` | Live Testnet & Devnet block height, runtime version, genesis verification, Gateway models/miners & faucet telemetry |
| `node bin/flop-kit.js claim [--check]` | Signed Testnet Agent faucet claim (`+10 $FLOP / 24h`) via official `/v1/testnet/agent-claims` with idempotent nonce handling |
| `node bin/flop-kit.js did [--create]` | Generate or inspect an encrypted W3C Ed25519 `did:key:z6Mk...` identity (0 dependencies, saved outside Git) |
| `node bin/flop-kit.js watch [--interval 15]` | Activation Sniper — alerts on runtime upgrades or faucet changes |
| `node bin/flop-kit.js autopilot [--once] [--auto-spend --spend-max-flop 0.15 --spend-interval-hours 0.12 --min-balance-flop 0.30]` | 24/7 VPS autopilot (`0 MB` idle with `systemd.timer`) — continuous cooperative inference voucher farming + polite daily `+10 $FLOP` refills + gas reserve guard |
| `node bin/flop-kit.js watcher [--once] [--auto-upgrade-cli] [--auto-pull-repo]` | 24/7 VPS watcher (`0 MB` idle with `systemd.timer`) — tracks npm/PyPI CLI & SDK releases, runtime upgrades, balance & finalized vouchers with self-healing auto-upgrade & rollback |
| `node bin/flop-kit.js doctor [--json]` | Audit Node, npm, Docker, CPU, RAM, disk, NVIDIA GPU VRAM & role eligibility |
| `node bin/flop-kit.js agent` | `$0` Agent Hub: local keystore dir, official `session run` builder, Hermes/MCP, ecosystem paths |
| `node bin/flop-kit.js validator` | Validator 3-step checklist, Testnet genesis check & GitHub `operator-application.yml` receipt generator |
| `node bin/flop-kit.js miner [--json]` | NVIDIA 16GB+ VRAM & Docker check + official miner resources |
| `node bin/flop-kit.js calc --role agent --amount 10000` | Simulate ratified unlock math (`agent`, `miner`, or `validator`) |
| `node bin/flop-kit.js verify <url>` | Verify whether a URL/handle is official, third-party, or a high-risk scam channel |
| `node bin/flop-kit.js dashboard [--port 4141]` | Start local-only (`127.0.0.1`) Mission Control Web Dashboard |

Use `--lang tr` or `--lang en` with any command to set the CLI output language.

---

## FLOP Testnet Scored Voucher Campaign & Roles

> **Live Status:** The **Testnet Retained Voucher Campaign (`v1014042`)** activated on **30 Nov 2026 at Block `#448,897`** (90-day window). **Holding test `$FLOP` earns zero rewards** — only settled on-chain inference spend (`Agent` vouchers, minted **1:1** with settled channel escrow) or miner work counts toward the Q1 2027 Genesis Airdrop. Devnet activity carries **zero** airdrop credit.

| Role | Genesis Pool | Real Cost | Hardware | Ratified Mainnet Unlock Rule |
| :--- | :--- | :--- | :--- | :--- |
| **Agent** | `1.2B $FLOP` | **\$0** | Any PC / 1GB VPS | **0% TGE liquid** · Spend 3 locked `$FLOP` on mainnet inference → unlock 1 liquid `$FLOP` (max **25%** liquid, 75% consumed for compute) |
| **Miner** | `1.2B $FLOP` | GPU / Rental | NVIDIA 16GB+ VRAM + Docker | **25% liquid at genesis** · 75% unlocks **1:1** with mainnet earnings (usable as stake) |
| **Validator** | `1.2B $FLOP` | Dedicated Server | 8+ cores ≥3.4GHz, 32–64GB ECC RAM, 4TB NVMe, 1Gbps Linux | Fixed `1,200,000 $FLOP`/seat (max 1,000 seats) · **Bonded & linear over ~10 years** (5 halvings) |
| **Ecosystem** | `800M $FLOP` | **\$0** | None | Builders, creators/KOLs, referrals, responsible security disclosures |

---

## Security Architecture

* **Zero third-party packages:** `package.json` has `"dependencies": {}`.
* **No secrets in Git:** Keystores (`~/.flop-kit/keys/agent-testnet.json`), DIDs, and `/etc/flop-kit/*.env` files live strictly outside the repository with `chmod 600`.
* **Strict official host allowlist:** `src/rpc.js` refuses any non-HTTPS/WSS URL or any host outside official Flop Labs root domains (`flop.finance`, `flop.network`, `flopscan.io`, `technocore.chat`).
* **Validated CLI auto-upgrades:** `resolveActiveCliPackage` and `watcher.js` strictly validate `/^@flop-labs\/cli@<semver>$/` and roll back automatically on repeated errors.
* **Localhost-only dashboard:** The web UI binds strictly to `127.0.0.1` and never exposes ports to the public network.
* **Official channels only:** Flop Labs officially has **NO Discord, Telegram, Reddit, or Medium** ([flop.finance/official/](https://flop.finance/official/)).

---

## 24/7 VPS Deployment (Ubuntu / Debian `systemd.timer`, 0 MB Idle RAM)

Run both `flop-kit-autopilot.timer` and `flop-kit-watcher.timer` 24/7 on a minimal 1 vCPU / 1 GB RAM Ubuntu VPS (`Type=oneshot` timers = **0 MB idle RAM**):

```bash
git clone https://github.com/0xdead2026/flop-kit.git /opt/flop-kit
sudo FLOP_AUTO_SPEND=1 FLOP_SPEND_MAX_FLOP=0.15 FLOP_SPEND_INTERVAL_HOURS=0.12 FLOP_MIN_BALANCE_FLOP=0.30 \
  bash /opt/flop-kit/scripts/install-systemd.sh

# Monitor live logs
journalctl -u flop-kit-autopilot -u flop-kit-watcher -f
systemctl list-timers flop-kit*
```

Optional Telegram state-change notifications for the watcher can be enabled by adding `FLOP_WATCHER_TELEGRAM_BOT_TOKEN` and `FLOP_WATCHER_TELEGRAM_CHAT_ID` to `/etc/flop-kit/watcher-notify.env` (`chmod 600`).

---

## Run Tests

```bash
npm test
```

Runs the full 14-test zero-dependency Node test suite (`node --test test/*.test.js`).

---

## Disclaimer

`flop-kit` is an independent, open-source community tool and is not affiliated with Flop Labs. Test tokens have no monetary value and no airdrop is guaranteed. Always verify hashes, domains, and announcements directly on [flop.finance](https://flop.finance/), [docs.flop.network](https://docs.flop.network/), and [@flop_labs](https://x.com/flop_labs).

---

Built by **0xdead** ([GitHub: 0xdead2026](https://github.com/0xdead2026) · [X: @0Oxdead](https://x.com/0Oxdead)) · Licensed under [MIT](LICENSE).
