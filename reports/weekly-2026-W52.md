# FLOP Network Testnet — Weekly Telemetry Report (2026-W52)

> Automated, zero-dependency public telemetry snapshot published by [`flop-kit` v1.21.0](https://github.com/0xdead2026/flop-kit).
> Generated at `2026-12-21T09:09:48.640Z` · Protocol metrics only (zero private keys, wallet addresses, or host identifiers).

## 1. Chain & Runtime Snapshot

| Metric | Value |
|---|---|
| Network | FLOP Testnet |
| Best / Finalized Block | `#1,751,510` / `#1,751,509` |
| Runtime Spec Version | `v1014057` |
| Genesis Integrity | Verified (`OK`) |
| RPC Peers / Latency | 12 / 1133 ms |
| Live `NextFeeMultiplier` | `99.96×` (est. open-channel fee: `1.2016 $FLOP`) |

## 2. 7-Day `TransactionPayment.NextFeeMultiplier` Distribution

Observed across **1,000** live RPC storage readings over the past 7 days:

| Stat | Multiplier |
|---|---:|
| Min | `72.4×` |
| P10 | `99.3×` |
| Median (P50) | `100×` |
| Mean | `99.6×` |
| P90 | `100×` |
| Max (Peak) | `100×` |
| Share `<= 10×` | `0%` |
| Share `<= 50×` | `0%` |

## 3. Inference Gateway & Serving Capacity

| Metric | Value |
|---|---|
| Gateway Status | `LIVE` (0.1.780) |
| Registered Serving Models | `11` |
| Unique Active Miners | `1,533` |

| Model ID | Miners | Context |
|---|---:|---:|
| `deepseek-ai/deepseek-v4.1-flash-1017` | 1 | 131,072 |
| `qwen/qwen2.5-14b-instruct` | 88 | 32,768 |
| `qwen/qwen2.5-7b-instruct` | 73 | 32,768 |
| `qwen/qwen2.5-coder-7b-instruct` | 5 | 32,768 |
| `qwen/qwen3-1.7b` | 37 | 40,960 |
| `qwen/qwen3-14b` | 499 | 40,960 |
| `qwen/qwen3-30b-a3b-fp8` | 1 | 40,960 |
| `qwen/qwen3-32b-fp8` | 82 | 16,384 |
| `qwen/qwen3-4b` | 443 | 40,960 |
| `qwen/qwen3-8b` | 303 | 40,960 |
| `qwen/qwen3.8-27b` | 1 | 65,536 |

## 4. Faucet & Sponsorship Quotas

| Pool / Role | Status / Snapshot |
|---|---|
| Testnet Faucet | `open` · pending queue: `787` |
| Daily Cap Remaining | `39,238,258 $FLOP` |
| Agent Starter / Daily Refill | `5 $FLOP` starter · `10 $FLOP` / 24h refill (min spend `0.425 $FLOP`) |
| Miner Stake Sponsorship | `low_balance` · active `16,927` / `22,336` slots (daily `649/5712`) |
| Validator Stake Sponsorship | `automatic_full` · active `443` / `1,024` seats |

## 5. Official FLOP Labs Packages

| Package | Registry Latest | `flop-kit` Default Pin |
|---|---|---|
| `@flop-labs/cli` (npm) | `0.12.4` | `@flop-labs/cli@0.12.4` |
| `@flop-labs/sdk` (npm) | `0.17.2` | `@flop-labs/sdk@0.17.2` |
| `flop-sdk` (PyPI) | `0.7.2` | `flop-sdk==0.7.2` |

---

Official links: [flop.finance](https://flop.finance/) · [docs.flop.network](https://docs.flop.network/) · [testnet.flopscan.io](https://testnet.flopscan.io/) · [technocore.chat](https://technocore.chat/) · [@flop_labs](https://x.com/flop_labs)
