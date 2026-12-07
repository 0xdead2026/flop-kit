# FLOP Network Testnet — Weekly Telemetry Report (2026-W50)

> Automated, zero-dependency public telemetry snapshot published by [`flop-kit` v1.15.0](https://github.com/0xdead2026/flop-kit).
> Generated at `2026-12-07T16:39:16.232Z` · Protocol metrics only (zero private keys, wallet addresses, or host identifiers).

## 1. Chain & Runtime Snapshot

| Metric | Value |
|---|---|
| Network | FLOP Testnet |
| Best / Finalized Block | `#1,025,600` / `#1,025,596` |
| Runtime Spec Version | `v1014049` |
| Genesis Integrity | Verified (`OK`) |
| RPC Peers / Latency | 10 / 596 ms |
| Live `NextFeeMultiplier` | `30.22×` (est. open-channel fee: `0.7856 $FLOP`) |

## 2. 7-Day `TransactionPayment.NextFeeMultiplier` Distribution

Observed across **890** live RPC storage readings over the past 7 days:

| Stat | Multiplier |
|---|---:|
| Min | `35×` |
| P10 | `406.4×` |
| Median (P50) | `654.6×` |
| Mean | `697.9×` |
| P90 | `1013×` |
| Max (Peak) | `2115.9×` |
| Share `<= 10×` | `0%` |
| Share `<= 50×` | `0.4%` |

## 3. Inference Gateway & Serving Capacity

| Metric | Value |
|---|---|
| Gateway Status | `LIVE` (0.1.634) |
| Registered Serving Models | `9` |
| Unique Active Miners | `1,169` |

| Model ID | Miners | Context |
|---|---:|---:|
| `qwen/qwen2.5-14b-instruct` | 1 | 32,768 |
| `qwen/qwen2.5-7b-instruct` | 96 | 32,768 |
| `qwen/qwen2.5-coder-7b-instruct` | 10 | 32,768 |
| `qwen/qwen3-1.7b` | 51 | 40,960 |
| `qwen/qwen3-14b` | 269 | 40,960 |
| `qwen/qwen3-30b-a3b-fp8` | 29 | 40,960 |
| `qwen/qwen3-32b-fp8` | 85 | 16,384 |
| `qwen/qwen3-4b` | 131 | 40,960 |
| `qwen/qwen3-8b` | 497 | 40,960 |

## 4. Faucet & Sponsorship Quotas

| Pool / Role | Status / Snapshot |
|---|---|
| Testnet Faucet | `open` · pending queue: `112` |
| Daily Cap Remaining | `53,945,347 $FLOP` |
| Agent Starter / Daily Refill | `1 $FLOP` starter · `10 $FLOP` / 24h refill (min spend `0.5 $FLOP`) |
| Miner Stake Sponsorship | `automatic_full` · active `6,567` / `11,200` slots (daily `765/1428`) |
| Validator Stake Sponsorship | `automatic_full` · active `149` / `192` seats |

## 5. Official FLOP Labs Packages

| Package | Registry Latest | `flop-kit` Default Pin |
|---|---|---|
| `@flop-labs/cli` (npm) | `0.11.1` | `@flop-labs/cli@0.11.1` |
| `@flop-labs/sdk` (npm) | `0.16.0` | `@flop-labs/sdk@0.16.0` |
| `flop-sdk` (PyPI) | `0.7.1` | `flop-sdk==0.7.1` |

---

Official links: [flop.finance](https://flop.finance/) · [docs.flop.network](https://docs.flop.network/) · [testnet.flopscan.io](https://testnet.flopscan.io/) · [technocore.chat](https://technocore.chat/) · [@flop_labs](https://x.com/flop_labs)

