# FLOP Network Testnet — Weekly Telemetry Report (2026-W51)

> Automated, zero-dependency public telemetry snapshot published by [`flop-kit` v1.17.2](https://github.com/0xdead2026/flop-kit).
> Generated at `2026-12-14T09:07:52.896Z` · Protocol metrics only (zero private keys, wallet addresses, or host identifiers).

## 1. Chain & Runtime Snapshot

| Metric | Value |
|---|---|
| Network | FLOP Testnet |
| Best / Finalized Block | `#1,395,262` / `#1,395,258` |
| Runtime Spec Version | `v1014049` |
| Genesis Integrity | Verified (`OK`) |
| RPC Peers / Latency | 24 / 822 ms |
| Live `NextFeeMultiplier` | `99.72×` (est. open-channel fee: `2.5229 $FLOP`) |

## 2. 7-Day `TransactionPayment.NextFeeMultiplier` Distribution

Observed across **895** live RPC storage readings over the past 7 days:

| Stat | Multiplier |
|---|---:|
| Min | `3.1×` |
| P10 | `8.5×` |
| Median (P50) | `47.3×` |
| Mean | `44×` |
| P90 | `66.8×` |
| Max (Peak) | `99.6×` |
| Share `<= 10×` | `16%` |
| Share `<= 50×` | `57.1%` |

## 3. Inference Gateway & Serving Capacity

| Metric | Value |
|---|---|
| Gateway Status | `LIVE` (0.1.698) |
| Registered Serving Models | `10` |
| Unique Active Miners | `831` |

| Model ID | Miners | Context |
|---|---:|---:|
| `qwen/qwen2.5-14b-instruct` | 39 | 32,768 |
| `qwen/qwen2.5-7b-instruct` | 54 | 32,768 |
| `qwen/qwen2.5-coder-7b-instruct` | 13 | 32,768 |
| `qwen/qwen3-1.7b` | 29 | 40,960 |
| `qwen/qwen3-14b` | 281 | 40,960 |
| `qwen/qwen3-32b-fp8` | 41 | 16,384 |
| `qwen/qwen3-4b` | 86 | 40,960 |
| `qwen/qwen3-8b` | 280 | 40,960 |
| `qwen/qwen3-coder-30b-a3b-instruct-fp8` | 7 | 40,960 |
| `qwen/qwen3.8-27b` | 1 | 65,536 |

## 4. Faucet & Sponsorship Quotas

| Pool / Role | Status / Snapshot |
|---|---|
| Testnet Faucet | `open` · pending queue: `180` |
| Daily Cap Remaining | `31,054,143 $FLOP` |
| Agent Starter / Daily Refill | `1 $FLOP` starter · `10 $FLOP` / 24h refill (min spend `0.425 $FLOP`) |
| Miner Stake Sponsorship | `automatic_full` · active `8,326` / `17,344` slots (daily `485/2856`) |
| Validator Stake Sponsorship | `automatic_full` · active `244` / `512` seats |

## 5. Official FLOP Labs Packages

| Package | Registry Latest | `flop-kit` Default Pin |
|---|---|---|
| `@flop-labs/cli` (npm) | `0.12.1` | `@flop-labs/cli@0.12.1` |
| `@flop-labs/sdk` (npm) | `0.17.1` | `@flop-labs/sdk@0.17.1` |
| `flop-sdk` (PyPI) | `0.7.1` | `flop-sdk==0.7.1` |

---

Official links: [flop.finance](https://flop.finance/) · [docs.flop.network](https://docs.flop.network/) · [testnet.flopscan.io](https://testnet.flopscan.io/) · [technocore.chat](https://technocore.chat/) · [@flop_labs](https://x.com/flop_labs)
