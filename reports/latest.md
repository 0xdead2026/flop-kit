# FLOP Network Testnet — Weekly Telemetry Report (2026-W53)

> Automated, zero-dependency public telemetry snapshot published by [`flop-kit` v2.0.3](https://github.com/0xdead2026/flop-kit).
> Generated at `2026-12-28T09:07:28.575Z` · Protocol metrics only (zero private keys, wallet addresses, or host identifiers).

## 1. Chain & Runtime Snapshot

| Metric | Value |
|---|---|
| Network | FLOP Testnet |
| Best / Finalized Block | `#2,100,922` / `#2,100,922` |
| Runtime Spec Version | `v1014058` |
| Genesis Integrity | Verified (`OK`) |
| RPC Peers / Latency | 18 / 614 ms |
| Live `NextFeeMultiplier` | `100.00×` (est. open-channel fee: `1.2020 $FLOP`) |

## 2. 7-Day `TransactionPayment.NextFeeMultiplier` Distribution

Observed across **1,247** live RPC storage readings over the past 7 days:

| Stat | Multiplier |
|---|---:|
| Min | `89.9×` |
| P10 | `100×` |
| Median (P50) | `100×` |
| Mean | `100×` |
| P90 | `100×` |
| Max (Peak) | `100×` |
| Share `<= 10×` | `0%` |
| Share `<= 50×` | `0%` |

## 3. Inference Gateway & Serving Capacity

| Metric | Value |
|---|---|
| Gateway Status | `LIVE` (0.1.875) |
| Registered Serving Models | `10` |
| Unique Active Miners | `975` |

| Model ID | Miners | Context |
|---|---:|---:|
| `deepseek-ai/deepseek-v4.1-flash-1017` | 2 | 131,072 |
| `qwen/qwen2.5-14b-instruct` | 7 | 32,768 |
| `qwen/qwen2.5-7b-instruct` | 24 | 32,768 |
| `qwen/qwen2.5-coder-7b-instruct` | 1 | 32,768 |
| `qwen/qwen3-1.7b` | 29 | 40,960 |
| `qwen/qwen3-14b` | 653 | 40,960 |
| `qwen/qwen3-32b-fp8` | 21 | 16,384 |
| `qwen/qwen3-4b` | 112 | 40,960 |
| `qwen/qwen3-8b` | 125 | 40,960 |
| `qwen/qwen4-35b-a3b-fp8` | 1 | 131,072 |

## 4. Faucet & Sponsorship Quotas

| Pool / Role | Status / Snapshot |
|---|---|
| Testnet Faucet | `open` · pending queue: `1,225` |
| Daily Cap Remaining | `50,883,870 $FLOP` |
| Agent Starter / Daily Refill | `5 $FLOP` starter · `10 $FLOP` / 24h refill (min spend `0.425 $FLOP`) |
| Miner Stake Sponsorship | `open` · active `30,243` / `50,048` slots (daily `803/5712`) |
| Validator Stake Sponsorship | `automatic_full` · active `586` / `1,024` seats |

## 5. Official FLOP Labs Packages

| Package | Registry Latest | `flop-kit` Default Pin |
|---|---|---|
| `@flop-labs/cli` (npm) | `0.14.0` | `@flop-labs/cli@0.13.0` |
| `@flop-labs/sdk` (npm) | `0.19.0` | `@flop-labs/sdk@0.19.0` |
| `flop-sdk` (PyPI) | `0.8.0` | `flop-sdk==0.8.0` |

---

Official links: [flop.finance](https://flop.finance/) · [docs.flop.network](https://docs.flop.network/) · [testnet.flopscan.io](https://testnet.flopscan.io/) · [technocore.chat](https://technocore.chat/) · [@flop_labs](https://x.com/flop_labs)
