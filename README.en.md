# DSH Live Compact v1.4.0

[中文说明](README.md) · [Installation](#installation) · [Changelog and contributor credits](CHANGELOG.md)

## Full alignment with `Penro Loop v1.2.1` — L3 takes the lead, L2 provides lossless relief under pressure, and local models pay zero rent

- **L3 gets the first look at the original work.** In the default 1M hybrid configuration, L3 can summarize completed work from about 83K tokens (83,108) when the savings justify it. The adaptive L2 threshold starts at about 251K (251,658). At low pressure, L2 protects the last two user turns. Each layer gives the other four steps after a commit. The default `bigGate` follows the host limit, closing the `650K→838.9K` gap.
- **Local, zero-cost and flat-rate routes keep the KV cache.** Choose `billingMode` from `auto | metered | local | flat`. Penro's `rentCost: () => 0` eliminates cloud rent for local endpoints, `$0` routes and subscriptions. `LOCAL_COMPUTE_RATES = [10, 1, 25]` estimates relative compute costs. Skipping routine L2 cuts and L3 folds avoids repeated prefill and helps preserve time to first token (TTFT) and exact details in 3D modeling and analysis. L1 still archives long outputs. Near the limit, `hardUrgent` can trigger emergency relief.
- **#246 aligns `usableWindow` with DSH from the first request.** At 128K the defaults give 49,152 tokens on DSH 0.2/0.3 and 65,536 on 0.4. Both give 838,860 at 1M. Set `penroUsableWindow` to lower that budget. The `latest` preset again accumulates `archiveMisses` to discourage premature folds. Routine L3 uses a sublinear occupancy floor and caps the estimated cache-read rate at 10% of the input rate under automatic pricing. Each routine batch covers up to four ranges. Rent pauses for eight steps after a fold.
- **All six community PRs are included.** Thanks to @Carvyo (#241, #242, #243), @ggfgfgf-on (#238, #244, #245), @a135309, @IThinkItsaName and @xlinshan. The release retains the session handover checks, archive write and recall safeguards, Windows file checks and linear-time reclamation under `EBUSY` (#236).

## Installation

For the web profile, run

```sh
dsh plugin --profile web add dsh-live-compact
```

The headless profile has a separate installation.

```sh
dsh plugin --profile headless add dsh-live-compact
```

## Live Compact family

| Project | Version | Installation |
| --- | --- | --- |
| **DSH Live Compact** | `v1.4.0` | `dsh plugin --profile web add dsh-live-compact` |
| **[Pi Live Compact](https://github.com/MerkyorLynn/pi-live-compact)** | `v0.4.0` | `pi install npm:pi-live-compact` |
| **[Codex Live Compact](https://github.com/MerkyorLynn/codex-live-compact)** | `v0.3.0` | [Codex guide](https://github.com/MerkyorLynn/codex-live-compact#readme) |
| **[AGY Live Compact](https://github.com/MerkyorLynn/agy-live-compact)** | `v0.3.0` | [Antigravity guide](https://github.com/MerkyorLynn/agy-live-compact#readme) |

## How the layers work

Live Compact archives verbose tool output before it enters context (L1), trims older tool rounds locally (L2), and lets the model fold completed work (L3). DSH retains control of native compaction (L4). Use `live_compact_context` with `action="read"` and the archive ID to recover exact lines.

## Window alignment in #246

The first prepared request supplies the window and output reserve. `usableWindow` is the smallest of the physical input budget, the valid DSH pressure limit, and an optional user cap. All positive host limits apply when automatic compaction is enabled, including limits below 4,096 tokens.

With a 131,072-token window, 16,384 tokens reserved for output, 65,536 tokens of headroom and a ratio of 0.8, DSH 0.2/0.3 subtracts headroom from the message budget and gives 49,152 tokens. DSH 0.4 subtracts it from the full window and gives 65,536. At 1,048,576 tokens the ratio sets the limit at 838,860. Set `penroUsableWindow: 500000` to trigger urgent folding before 500,000 tokens without changing DSH's own limit.

| Setting | Environment | Behavior |
| --- | --- | --- |
| `penroUsableWindow` | `SPINE_PENRO_USABLE_WINDOW` or `PENRO_USABLE_WINDOW` | Unset or 0 follows the host. A positive cap must be an integer of at least 4,096. |
| `billingMode` | `SPINE_BILLING_MODE` | Choose `auto` (default), `metered`, `local` or `flat`. |
| `minTokens` | `SPINE_MIN_TOKENS` | The default L2 start scales with the usable window and whether stage folding is active. |
| `bigGate` | `SPINE_BIG_GATE` | L2 stops at the usable window by default, including above 650,000 tokens. |

Explicit settings take precedence over environment variables. In automatic mode, a local engine, endpoint or provider, all-zero rates or a zero-cost card selects local behavior even when other prices are positive. Use `metered` to override these signals for a paid proxy. Local and flat-rate sessions preserve the KV cache with zero routine rent. L1 stays available, mid-turn cuts stop, and urgent L3 remains available near the limit. A safe turn-end cut can help in that region if folding is unavailable. Append-only replay protections still apply.

## Penro Loop v1.2.1

The `latest` preset retains cumulative archive misses. Only `experimental` decays this feedback. For an unlisted cloud model, the automatic multiplier starts at 2 and rises to 3 after three consecutive qualifying prompts of 4,096 tokens or more with no cache reads. A cache hit resets it to 2. Routine folding requires sufficient occupancy and net relief. It accepts up to four changes per call. Urgent and pricing-cliff offers allow eight. Use `queries` for `find` and `changes` for `fold` or `replace`, in separate calls.

After an L3 commit, routine rent pauses for eight steps. An L2 commit pauses it for at least four. The pause holds even when an urgent fold cannot be granted. Ignoring a notice delays delivery while rent continues to accrue. Below the urgent region, cross-turn cuts protect the two most recent user turns. The status response distinguishes committed calls (`foldCallCount`) from folded ranges (`folds`).
