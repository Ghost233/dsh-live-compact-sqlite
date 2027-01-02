# DSH Live Compact v1.4.5

<p align="center">
  <img src="docs/penro-v121-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.1 4-Repo Capability Alignment Matrix" width="100%">
</p>

[中文说明](README.md) · [Installation](#installation) · [Benchmarks](#benchmarks) · [Changelog and contributor credits](CHANGELOG.md)

## Changes in v1.4.5 (2027-01-02)

- With `firstStepPrefix` enabled, the first step and the first batch after a native checkpoint can include up to four valid `ptc-mode` reminders. Only eligible instructions and skill catalogs move forward. Reminders and the task keep their relative order (#301, thanks @TholeRab).
- Raw tool-result backups retry asynchronously on `ESHADOWBUSY` after successive delays of 50, 100, 200 and 400 ms. Successful backups and session teardown cancel pending retries (#302, thanks @ldhhp).

## Changes in v1.4.4 (2027-01-02)

- Preset takeover no longer causes `unmanaged-plugin` or `restart-required` during updates or removal. Uninstalling restores the original preset engine (#297).
- Hosted providers without a `baseURL` use cloud billing. Token meter failures identify the provider and appear once when the turn ends without new content (#298).
- Set `summarizationProvider` and `summarizationModel` together in compaction settings, or clear both to use the current session model by default. Configure per-model `modelPolicies` in `cordis.patch.yml` (#299).
- Fold rejections report valid ranges, change counts, token budgets and retries left. Two rejections still pause folding for the turn (#300).

![DSH Live Compact v1.4.3 Native 1M Paper §4.2 Benchmark](docs/benchmark-dsh-v143-ds41flash-1m.png)

## Changes in v1.4.3 (2027-01-01)

- Fixed a P0 multi-turn L3 folding deadlock introduced in v1.4.1 (#272). As in Penro Loop v1.2.1, only `PolicyController.decide()` evaluates whole-pool economics. Small batches no longer pay for rewriting the entire remaining suffix.
- `offer()` retains per-range profitability checks (#286) and checks up to four displayed ranges against `minEconomicRelief` and the 800-token notice budget. It starts with the oldest ranges and slides past a prefix that saves too little.

## Changes in v1.4.2 (2026-12-31)

- DSH 0.4 routes using `defaultMaxTokens` now skip turn-end cuts that would rewrite too much cache for too little gain. Guarded requests still require matching `maxTokens` (#290).
- DeepSeek V4 aliases use the corresponding Flash or Pro rates. Unlisted models on paid proxies use fallback cloud rates when the host supplies only partial pricing (#292).
- Oversized backups from native compaction are rejected before older backups rotate (#295). Shadow recovery tests now run reliably alongside other tests (#291).

## Changes in v1.4.1 (2026-12-30)

- DSH 0.4.x support extends to later prereleases and stable patches. Mounted presets inherit root changes while keeping explicit overrides. Enabling `firstStepPrefix` takes effect on the next new session.
- In `auto` mode, explicit positive prices identify paid models on loopback and private proxies. Unpriced and zero-cost models on the same proxy stay local. When DS Bot hides the composer dock, the status pill moves to the input dock with a single poller.
- The 15 community PRs improve archive writes, subagent tracking, replay fidelity and L3 fold budgets. See the [changelog](CHANGELOG.md).

## v1.4.0 Full alignment with `Penro Loop v1.2.1` — L3 takes the lead, L2 provides lossless relief under pressure, and local models pay zero rent

- **L3 gets the first look at the original work.** In the default 1M hybrid configuration, L3 can summarize completed work from about 83K tokens (83,108) when the savings justify it. The adaptive L2 threshold starts at about 251K (251,658). At low pressure, L2 protects the last two user turns. Each layer gives the other four steps after a commit. The default `bigGate` follows the host limit, closing the `650K→838.9K` gap.
- **Local, zero-cost and flat-rate routes keep the KV cache.** Choose `billingMode` from `auto | metered | local | flat`. Penro's `rentCost: () => 0` eliminates cloud rent for local inference, `$0` routes and subscriptions. `LOCAL_COMPUTE_RATES = [10, 1, 25]` estimates relative compute costs. Skipping routine L2 cuts and L3 folds avoids repeated prefill and helps preserve time to first token (TTFT) and exact details in 3D modeling and analysis. L1 still archives long outputs. Near the limit, `hardUrgent` can trigger emergency relief.
- **#246 aligns `usableWindow` with DSH from the first request.** At 128K the defaults give 49,152 tokens on DSH 0.2/0.3 and 65,536 on 0.4. Both give 838,860 at 1M. Set `penroUsableWindow` to lower that budget. The `latest` preset again accumulates `archiveMisses` to discourage premature folds. Routine L3 uses a sublinear occupancy floor and caps the estimated cache-read rate at 10% of the input rate under automatic pricing. Each routine batch covers up to four ranges. Rent pauses for eight steps after a fold.
- **All six community PRs are included.** Thanks to @Carvyo (#241, #242, #243), @ggfgfgf-on (#238, #244, #245), @a135309, @IThinkItsaName and @xlinshan. The release retains the session handover checks, archive write and recall safeguards, Windows file checks and linear-time reclamation under `EBUSY` (#236).

## Benchmarks

### v1.4.3 Native 1M Paper §4.2 Benchmark (`DeepSeek-V4.1-Flash` · K3.2 Flash Judge)

Aligned with **`arXiv:2612.27532` §4.2 Table 3** (`1,000K` context window, `maxTokens=16,384`; paired Stock vs `v1.4.3` on LongDS-145 judged uniformly by **Kimi Code `K3.2 Flash` (`temp=1`)**; full structured JSON in [`docs/benchmark-dsh-v143-1m.json`](docs/benchmark-dsh-v143-1m.json)):

- **React-8 SWE**: strict binary solves jumped from **`0/8` (Stock) to `6/8`** (`S1–S6` six consecutive `100.00%`, `S7 98.57%`, S1–S7 mean **`99.80%`**, 8-stage mean **`89.14%`** vs Stock `26.76%` **`+62.38 pp`**), peak context **`793.2K → 591.9K (−25.4%)`**, uncached input **`2,203.0K` below Stock (`2,219.2K`)**, KV hit **`98.96% (+1.02 pp)`**, **`0`** native compactions.
- **LongDS-145**: **`62/145 (42.76%)`** beating Stock `54/145` by **`+8` tasks (`+5.52 pp`, `football 20→29`)** with **`−8.8%` total input (`−26.35M` tokens)**, **`−18.1%` wall clock (`17.6 min` faster)**, peak **`757.7K < 800.0K`**, **`0` native compactions (`1 → 0`)**, and combined KV **`98.92%` > Stock `98.83%`**.

## Installation

Supported DSH range is `>=0.2.0-rc.2 <0.3.0-0 || 0.2.2-rc.1 || >=0.3.0-rc.2 <=0.3.0 || >=0.4.0-alpha.1 <0.5.0-0 || >=0.4.1-alpha.1 <0.5.0-0`. DSH includes prereleases when matching this range. npm may warn about peers on later patch prereleases.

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
| **DSH Live Compact** | `v1.4.5` | `dsh plugin --profile web add dsh-live-compact` |
| **[Pi Live Compact](https://github.com/MerkyorLynn/pi-live-compact)** | `v0.4.3` | `pi install npm:pi-live-compact` |
| **[Codex Live Compact](https://github.com/MerkyorLynn/codex-live-compact)** | `v0.3.2` | [Codex guide](https://github.com/MerkyorLynn/codex-live-compact#readme) |
| **[AGY Live Compact](https://github.com/MerkyorLynn/agy-live-compact)** | `v0.3.2` | [Antigravity guide](https://github.com/MerkyorLynn/agy-live-compact#readme) |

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
