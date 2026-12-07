# Hill Climb for Antigravity

**Autonomous coding agents hack loose evals, overfit dev splits, and mark unverified work done unless a locked optimizer enforces every commit and contract transition.** Hill Climb pairs a two-loop optimization engine in Python with a 59-tool local SQLite MCP server and interactive Antigravity MCP App UI, prebuilt to run with zero `npm install`.

![Node.js 22.5+](https://img.shields.io/badge/node-22.5%2B-339933)
![Python 3](https://img.shields.io/badge/python-3%2B-3776AB)
![Tests 32 passing](https://img.shields.io/badge/tests-32%20integration%20passing-brightgreen)
![MCP Tools 59](https://img.shields.io/badge/MCP%20tools-59%20annotated-0F766E)
![Invariants 6950 states](https://img.shields.io/badge/invariants-6950%20states%20verified-0F766E)
![Runtime prebuilt](https://img.shields.io/badge/runtime-prebuilt%20ESM%20%2B%20Python%20stdlib-blue)
![License MIT](https://img.shields.io/badge/license-MIT-blue)

Generic prompt-tuning scripts chase one visible score and stop when the dev split turns green. [agent-behavior-eval](https://github.com/MarkLernReBar/agent-behavior-eval) measures whether a change holds up using paired treatment and control arms, negative controls, and null-replay calibration. Hill Climb runs the closed-loop optimization engine and human governance workspace on top of locked verifiers. It connects repository code climbs, interactive browser UX flows, and ranked outcome contracts into one local workspace.

## Why naive autonomous agent loops fail

| Failure mode | What naive loops do | What Hill Climb guarantees mechanically |
| --- | --- | --- |
| Reward hacking | Agent edits tests, weakens assertions, or games brittle scorers while claiming gains. | SHA-256 fingerprints via `--lock` block commits if any locked file changes. Adversarial preflight (`preflight-adversarial`) and metamorphic invariance checks (`check-invariance`) expose weak scorers before locking. |
| Dev-set overfitting | Agent memorizes visible examples and declares victory while unseen inputs stall or drop. | 3-split evaluation separates visible `--check` dev, blind `--val` selection via `--select-on val` or `--select-on min`, and sealed `--holdout` gated by `--holdout-target` inside a `0700` vault in `hc/sandbox.py`. Dwork et al. Thresholdout (`--thresholdout`) bounds holdout privacy leakage, and Move-37 introspection triggers when transfer falls below 30% or holdout gains plateau below 15%. |
| Silent regressions and metric trade-offs | Raising accuracy hurts latency, bloats code, or passes on single-run variance. | Paired statistical gates (`bootstrap`, `permutation`, `mcnemar`, `wilcoxon`), F-Race early stopping, and exact HSO multi-objective Pareto hypervolume in `hc/pareto.py` gate every kept edit. Complexity regularization via `--prefer-simpler` picks smaller diffs on ties. |
| Prose-only done claims | Agent writes "all tests pass" or rewrites acceptance criteria so broken code passes. | Outcome status derives strictly from current-version, criterion-bound verifier receipts in SQLite. Contract edits (`approve_change`) and track promotions require human confirmation in inline chat cards or the **Decisions** tab, and CI checks HMAC-SHA256 tree-bound PR attestations via `verify-attestation.mjs --verify-tree`. |
| Slow sequential search and local optima | Agent runs one hypothesis per slow test cycle and discards stepping stones that dip one metric. | Parallel race lanes (`climb.py race start --clone`) duplicate caches using APFS or Linux reflink copy-on-write, score up to 4 lanes concurrently, promote winners serially with `git apply --3way`, and keep diverse stepping stones in a MAP-Elites archive (`hc/archive.py`) with crossover merging via `race graft`. |

## Architecture

```mermaid
flowchart TB
    subgraph Inner["Inner loop: climb.py and hc/*.py"]
        direction TB
        Edits["Candidate edit or parallel APFS and reflink CoW race lanes (max 4)"]
        Eval["Locked SHA-256 check, blind val split, and 0700 vault holdout"]
        Gates["Paired stats, F-Race, Thresholdout, HSO Pareto, MAP-Elites, Move-37 audit"]
        Commit["Git commit or clean revert, plus signed hc-attest/1 PR attestation"]
        Edits --> Eval --> Gates --> Commit
    end

    subgraph Visual["Visual UX loop: flow-ux and hillclimb_design"]
        direction TB
        Explore["Naive-user Playwright capture with @N overlays and repro video"]
        UXGuards["6 hard UX guards and multimodal filmstrip judge"]
        Review["Inline Before and After chat cards with drag-to-draw pins"]
        Explore --> UXGuards --> Review
    end

    subgraph Outer["Outer loop: SQLite MCP server and Antigravity MCP App"]
        direction TB
        Track["Auto-tracker across main repo and Antigravity swarm worktrees"]
        Contracts["Ranked Goals, Outcomes, Given-When-Then criteria, 22-rule linter"]
        Human["Human approval gate in Decisions and inline chat cards"]
        Track --> Contracts --> Human
    end

    Commit --> Track
    Review --> Contracts
    Human --> Edits
```

## Verify in 30 seconds

Every check below runs locally with zero API keys and zero external network calls.

```bash
# 1. Verify 6,950 engine states, 8 safety invariants, and 7 live git conformance checks
python3 assets/engine/hc/invariants.py --verify --live-conformance

# 2. Inject a deliberate lock-bypass bug and watch the model checker catch it with a trace
python3 assets/engine/hc/invariants.py --inject-bug lock_bypass

# 3. Run the flow-ux benchmark kit preflight against 6 hard UX guards and 9 known-bad controls
python3 -B assets/kits/preflight.py preflight --kit flow-ux

# 4. Run TypeScript typecheck and the 32-test integration suite covering all 59 MCP tools
npm run typecheck && npm test
```

Captured output from running those commands in this repository:

```text
Hill Climb formal invariants: VERIFIED (6950 states, 8 invariants)
Live conformance: PASS (7/7 checks)
  PASS live_lock_tamper_rejected: rc=1, head_unchanged=True
  PASS live_vault_budget_enforced: reached_before=True, over_rc=1
  PASS live_relock_invalidates_bar_reached: reached_before=True, relock_rc=0, audit_rc=1
  PASS live_unverified_head_attest_rejected: audit_rc=1, att_rc=0, strict_audit_clean=False, head_finding=True
  PASS live_dirty_pareto_select_rejected: init_rc=0, rc=1, preserved=True
  PASS live_race_lane_cap_enforced: init_rc=0, cap_rc=1
  PASS live_dirty_race_promote_rejected: start=0, check=0, prom=1, dirty_kept=True

Hill Climb formal invariants: VIOLATED (1 invariant(s)) (29 states, 8 invariants)
  VIOLATION inv_locked_files_never_committed: trace=edit_working_tree -> try_lock_tamper_bypass

OK assets/kits/flow-ux (sample)
  baseline: 8.8 (declared 8.8)
  guards: completeness, task_completion, no_runtime_errors, no_layout_breaks, a11y_clean, visual_evidence
  known-bad: 9 caught
  repeats: 2 runs, spread 0.0

ℹ tests 32
ℹ suites 1
ℹ pass 32
ℹ fail 0
```

## Quickstart in 60 seconds

### Requirements

- Node.js 22.5+ for built-in `node:sqlite` (unflagged on Node.js 24+)
- Python 3 for `.hill-climb/engine/climb.py`, `hc/*.py`, and the 6 benchmark kits
- Git

### Install into Antigravity

`dist/mcp-server.mjs`, `dist/cli.mjs`, and `dist/app.html` ship prebuilt and self-contained, so no `npm install` is required to run the plugin.

```bash
git clone https://github.com/MarkLernReBar/antigravity-plugin-hillclimb.git ~/.gemini/config/plugins/hillclimb
```

Open **Customizations**, then **Plugins** in Antigravity and enable **Hill Climb**. For Claude Code, Cursor, or Codex CLI MCP setup, read [AGENTS-QUICKSTART.md](./AGENTS-QUICKSTART.md).

### Start a locked 3-split climb in any repository

Open **Hill Climb** in the Antigravity sidebar or run the CLI directly from your checkout:

```bash
# Install .hill-climb/engine/ and 6 benchmark kits (ignored via .git/info/exclude)
./bin/hillclimb setup --dir /path/to/repo

# Initialize a locked climb with visible dev, blind validation, and sealed holdout checks
python3 .hill-climb/engine/climb.py init parser-fix \
  --goal "Raise parser accuracy with blind validation and holdout transfer" \
  --check "python3 eval_dev.py" \
  --val "python3 eval_val.py" \
  --select-on val \
  --holdout "python3 eval_holdout.py" \
  --holdout-target 0.90 \
  --direction max \
  --target 0.92 \
  --lock eval_dev.py eval_val.py

# Score a candidate edit and commit only on verified gain
python3 .hill-climb/engine/climb.py try "Handle escaped quotes in tokenizer"

# Audit generalization and sign a tree-bound PR attestation
python3 .hill-climb/engine/climb.py audit parser-fix --strict
python3 .hill-climb/engine/climb.py attest parser-fix --out hillclimb-attestation.json

# Read live status without re-running checks
./bin/hillclimb status --dir /path/to/repo
```

Active climbs in your main checkout and linked Antigravity swarm worktrees appear in both **Climbs** and **Outcomes** automatically.

### Build from source and ingest CI evidence

```bash
npm install
npm run build
npm run typecheck
npm test

# Optional: post version-pinned JUnit evidence against a project outcome tree
./bin/hillclimb ingest-junit \
  --report junit.xml \
  --project <project-id> \
  --dir /path/to/repo \
  --source "https://ci.example.com/runs/123" \
  --apply
```

## How the three loops work

### Inner loop in `climb.py` and `hc/*.py`

The vendored Python engine uses only the Python standard library and runs inside `.hill-climb/engine/`.

| Module or command | Key flags and entry points | Mechanical guarantee |
| --- | --- | --- |
| Lock and blind vault (`hc/sandbox.py`) | `--lock`, `--holdout-vault`, `--holdout-budget` | Executes holdout checks from clean `git archive` snapshots inside an external `0700` vault with a strict query budget and HMAC-SHA256 `hc-vault-receipt/1` receipts. |
| 3-split, stats, and Thresholdout (`hc/stats.py`) | `--val`, `--select-on val\|min`, `--holdout-target`, `--stat-test`, `--race-early-stop`, `--auto-min-gain`, `--thresholdout` | Prevents dev-only wins from landing, gates keeps with paired bootstrap, permutation, McNemar, or Wilcoxon tests, cuts losing runs early with F-Race, and bounds holdout leakage with Dwork et al. Thresholdout. |
| Parallel CoW race lanes (`climb.py race`) | `race start --clone`, `race check`, `race status`, `race promote`, `race graft`, `race clean` | Isolates up to 4 concurrent worktrees with APFS or Linux reflink cache clones, excludes holdout files from lanes, merges winners serially via `git apply --3way`, and crosses complementary lanes. |
| Pareto frontier and MAP-Elites (`hc/pareto.py`, `hc/archive.py`) | `--objectives`, `pareto list\|select`, `archive list\|checkout`, `--prefer-simpler` | Tracks exact HSO hypervolume across 2D and 3+D objectives, retains stepping stones across complexity and pass-profile niches, and rewards simpler refactors on ties. |
| Move-37 generalization audit (`climb.py audit --strict`) | `--holdout-every`, `--probe`, `--fix --accept-drop` | Detects holdout transfer under 30%, incremental plateau under 15%, widening dev-to-holdout gaps, monolith regex accretion, and hardcoded case-ID leaks before shipping. |
| Verifier hardening and judge (`hc/adversarial.py`, `judge.py`) | `preflight-adversarial`, `check-invariance`, `judge.py --mode pairwise` | Red-teams scorers for shortcut exploits, verifies metamorphic invariance, and runs order-swapped pairwise grading with position-bias detection and human escalation. |
| Per-case telemetry and memory (`hc/telemetry.py`, `src/telemetry-store.ts`) | `climb.py telemetry --json`, `hillclimb memory` | Captures `cases.jsonl` case outcomes, quarantines flaky cases, clusters failures, identifies complementary race lanes, and syncs cross-climb transfer memory in SQLite. |
| PR attestation and formal invariants (`hc/attest.py`, `hc/invariants.py`) | `climb.py attest`, `verify-attestation.mjs --verify-tree`, `invariants.py --verify --live-conformance` | Verifies HMAC-SHA256 content-tree signatures in CI without breaking on merge commits and model-checks 6,950 states across 8 safety invariants plus 7 live git conformance tests. |

### Visual UX loop in `flow-ux` and `hillclimb_design`

The `flow-ux` kit (`assets/kits/flow-ux/`) turns interactive browser usability into a locked climb across three phases.

1. Run a blind exploratory walk with zero source-code access using `issue-taxonomy.md` and `capture.py auth` for authenticated apps.
2. Run a locked Playwright climb with `capture.py`, optional `@N` element overlays, and failure `.webm` videos. Six deterministic UX guards gate every run (`completeness`, `task_completion`, `no_runtime_errors`, `no_layout_breaks`, `a11y_clean`, and `visual_evidence`), while `judge.py --mode filmstrip` scores screenshots and `hillclimb_design(mode="sync_filmstrip")` publishes frames to **Flows**.
3. Run a post-climb blind exploratory QA check after reaching the target bar before merging.

For chat-first UI edits, `hillclimb_design(mode="kit")` scans your repository's real UI components and CSS tokens. `hillclimb_design(mode="propose")` renders an interactive Before and After visual review card in chat with drag-to-draw `Pin`, `Box`, `Arrow`, and `Draw` annotations. Resolve addressed pins with `hillclimb_design(mode="resolve_pin")`.

### Outer loop in ranked outcomes and the MCP App

The TypeScript MCP server in `src/mcp-server.ts` registers 59 tools across 35 agent-facing `hillclimb_*` tools and 24 UI RPC `app_*` tools. Every tool declares explicit 4-hint `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`).

- **Interactive MCP App (`hillclimb_open`).** Opens in the Antigravity sidebar, side pane, and inline chat threads. Tabs include **Goals** (List and pan-and-zoom Map), **Outcome Drawer**, **Flows**, **Decisions**, **Roadmap**, **Insights**, and `Cmd+K` SQLite FTS5 search. The **Climbs** Live Cockpit shows in-flight `running.json` banners, a Health and Trust Strip, a Pareto Frontier Explorer, a MAP-Elites Archive, a Parallel Race Track, and one-click Sign Attestation and Verify Invariants actions.
- **Inline human governance.** `hillclimb_propose_change`, `hillclimb_comment` with `options`, and `hillclimb_design(mode="propose")` render interactive cards right in chat and sync with **Decisions**. Agents never self-approve contract edits or track promotions.
- **Contracts and benchmark kits.** Ships a 22-rule contract linter, 5 contract blueprints, and 6 stdlib benchmark kits (`correctness`, `latency-cost`, `retrieval`, `agent-outcomes`, `tuning`, and `flow-ux` in [assets/kits/README.md](./assets/kits/README.md)).
- **CI proofs, production feedback, and local API.** Includes version-pinned CI evidence hooks and PR attestation workflows in [assets/ci/README.md](./assets/ci/README.md), secret-redacted production failure fixtures (`hillclimb ingest-failure`), and an opt-in loopback REST API (`hillclimb serve` on `127.0.0.1`).
- **Design rationale and contribution rules.** Read [ADR-experiment-evidence.md](./ADR-experiment-evidence.md) for measurement parsing rules and [CONTRIBUTING.md](./CONTRIBUTING.md) for architecture invariants.

## Data and storage

All contract trees, verifier rigs, receipts, transfer memory, and climb links stay local in SQLite (`node:sqlite` in WAL mode):

```text
${PLUGIN_DATA}/hillclimb.db
# Default: ~/.gemini/antigravity/plugin_data/hillclimb/hillclimb.db
```

Nothing is transmitted to any external server.

## Credits and licenses

- Hill Climb Plugin for Antigravity is licensed under the MIT License. See [LICENSE](./LICENSE).
- The vendored repo climb engine (`assets/engine/climb.py` and `assets/engine/judge.py`) is adapted from [Bil0000/Hill-Climb](https://github.com/Bil0000/Hill-Climb) under the MIT License. See [LICENSE-hill-climb](./LICENSE-hill-climb).
- The vendored methodology references (`skills/hill-climb/references/`) are adapted from [Desiderata-Labs/hillclimb-skills](https://github.com/Desiderata-Labs/hillclimb-skills) under the MIT License. See [skills/hill-climb/references/LICENSE-mit](./skills/hill-climb/references/LICENSE-mit) and [PROVENANCE.md](./skills/hill-climb/references/PROVENANCE.md).
- Optional evolutionary search integration supports the MIT-licensed [hillclimb.sh](https://hillclimb.sh) CLI (`rebase-energy/hillclimb`).

<!-- PORTFOLIO_STACK_START -->
## Part of the Proof-Carrying Agents stack

Every repository in this open-source portfolio replaces agent guesswork with a mechanical proof boundary.

| Layer | Repository | Mechanical guarantee |
| --- | --- | --- |
| Perception and decisions | [evidence-web](https://github.com/MarkLernReBar/evidence-web) | SSRF-pinned web fetching with 200-status CAPTCHA and block detection |
| Perception and decisions | [decision-spec](https://github.com/MarkLernReBar/decision-spec) | Constrained selection over generation with conformal calibration |
| Perception and decisions | [mail-oracle](https://github.com/MarkLernReBar/mail-oracle) | RFC 1035 DNS topology checks and four-tier contact email verification |
| Perception and decisions | [measured-osint-skills](https://github.com/MarkLernReBar/measured-osint-skills) | Holdout-measured agent research skills with source-bound extraction |
| Tools, streams, and effects | [mcp-grant-proxy](https://github.com/MarkLernReBar/mcp-grant-proxy) | Zero-secret MCP proxy with single-use HMAC capability grants |
| Tools, streams, and effects | [agui-replay-ledger](https://github.com/MarkLernReBar/agui-replay-ledger) | Hash-chained SSE replay ledger with signed resume cursors |
| Tools, streams, and effects | [django-tenant-outbox](https://github.com/MarkLernReBar/django-tenant-outbox) | Pre-effect authority checks and two-phase effect-once execution |
| Evals and optimization | **antigravity-plugin-hillclimb** (this repo) | Two-loop autonomous optimization engine with 3-split holdout locks and MCP App |
| Evals and optimization | [agent-behavior-eval](https://github.com/MarkLernReBar/agent-behavior-eval) | Paired arm evals with negative controls and null-replay calibration |
| Governance and fleet ops | [arch-check](https://github.com/MarkLernReBar/arch-check) | AST architecture tier enforcement and claim-verified documentation |
| Governance and fleet ops | [deepfleet](https://github.com/MarkLernReBar/deepfleet) | Self-hostable LangChain Deep Agents fleet platform |
| Governance and fleet ops | [survive-cap](https://github.com/MarkLernReBar/survive-cap) | Kaplan-Meier survival capacity forecasting for multi-step agent queues |
| Governance and fleet ops | [bb-change-gate](https://github.com/MarkLernReBar/bb-change-gate) | Zero-LLM `flock` SHA-256 change gate for scheduled agent loops |
<!-- PORTFOLIO_STACK_END -->
