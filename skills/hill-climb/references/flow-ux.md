# Visual User-Story & Flow Hill Climbs (`flow-ux`)

Code tests verify DOM mechanics (`button exists`, `POST returns 200`), not whether a real human understands the screen, notices contradictory metrics, or finishes the user story without dead-ends. The **`flow-ux`** kit turns interactive user stories into a locked, visual, un-cheatable hill climb synced straight to Hill Climb's **Flows** tab.

## The 3-Phase Visual UX Loop

### Phase 0 — Blind Exploratory Discovery (Before Locking the Suite)
- Read `.hill-climb/kits/flow-ux/issue-taxonomy.md` (7 defect categories + 8-point checklist: visual scan, interactive controls, forms & double-submit, navigation & reload persistence, empty/loading/error/overflow states, console/network, responsiveness/themes, auth boundaries).
- Spawn a fresh-context `browser` subagent (or optional external exploratory QA tool) given **ONLY** the start URL and persona goals — **never read target source code, DOM selectors, or hidden-tab hints**.
- Reproduce every interactive issue at least once before logging it.
- For authenticated apps, sign in once and save reusable storage state (stored privately under `.hill-climb/`, `chmod 0600`):
  ```bash
  python3 .hill-climb/kits/flow-ux/capture.py auth --url http://localhost:3000/login --out .hill-climb/auth-state.json
  ```
- Promote confirmed core-workflow failures into **`cases.json` (Dev)** and unseen stress/empty-state/narrow-viewport/dark-mode/reload/auth-boundary flows into **`holdout.json` (Blind Holdout)**.

### Phase 1 — Locked `flow-ux` Hill Climb (`climb.py` + `capture.py` + `judge.py`)
1. **Deterministic Hard Guards (`--all-guards`, must exit 0):**
   - `completeness` — every declared user story in `cases.json` ran.
   - `task_completion` — the naive user reached `expected_outcome` (incomplete flows are capped at `<= 2.5 / 10` AND fail the guard).
   - `no_runtime_errors` — `0` console errors, `0` uncaught page errors, `0` unexpected HTTP 4xx/5xx responses.
   - `no_layout_breaks` — `0` horizontal overflow (`overflow_px == 0`) and `0` overlapping interactive controls.
   - `a11y_clean` — `0` critical accessibility violations.
   - `visual_evidence` — every flow attaches captured screenshot frames and stays under `max_settle_ms`.
2. **Playwright Capture Helper (`assets/kits/flow-ux/capture.py`):**
   - Import `FlowSession` + `launch_chromium` to capture ordered PNG frames (`step_01.png .. step_N.png`), normalized click coordinates `(x, y)`, DOM layout/a11y/console/network telemetry, optional **`@1`, `@2` interactive element overlays** (`annotate=True`, emitting `refs` so vision judges name exact controls), reusable **`storage_state`**, and optional **`.webm` repro video** (`record_video=True, video_on_failure=True` — keeps videos only when a flow fails or hits friction so `.hill-climb/` stays compact).
3. **Locked Multi-Frame Vision Judge (`judge.py --mode filmstrip`):**
   - Run `.hill-climb/engine/judge.py --mode filmstrip --rubric .hill-climb/kits/flow-ux/rubric.md --candidate <frames-dir> --trace trace.json --out-json judge.json --rounds 2`.
   - Scores the ordered journey on **5 axes** (`clarity`, `continuity`, `trust`, `craft`, `story_alignment`), prints the bare median score, and emits categorized `(x, y)` `frame_issues` pins (`visual`, `functional`, `ux`, `content`, `performance`, `console`, `accessibility`).
4. **Composite Score (`flow-ux/score.py`):**
   - `40%` deterministic behavioral score (task completion, step efficiency vs. `optimal_steps`, backtracks, dead ends, dead air, layout/runtime penalties) + `60%` vision panel score (`visual_score`).
   - Fast `--probe` mode: omit `visual_score` to run the deterministic behavioral + hard-guard pass in `<15s` before paying for the vision judge!
5. **Blind Holdout Flows (`--holdout holdout.json`):**
   - Run mid-climb checkpoints (`--holdout-every 2` or `3`) and `climb.py audit <name> --strict` to verify gains generalize beyond Dev (`>= 30%` transfer).

### Phase 2 — Post-Climb Blind Exploratory QA Gate (Before Merging)
- After `BAR REACHED` and `climb.py audit --strict` pass, run one fresh-context zero-source-code browser walkthrough using the 8-point checklist in `issue-taxonomy.md` across adjacent pages, reload persistence, and dark/light/narrow viewports to catch any regression outside the scripted flows before merging.

## Visual Progression in Hill Climb `Flows` + Human Pin → Relock Loop

After baseline and kept milestones, publish the captured filmstrip directly into Hill Climb's **Flows** tab:

```json
hillclimb_design({
  "mode": "sync_filmstrip",
  "flowName": "Onboarding First Project",
  "outcomeKey": "UX-ONBOARD",
  "criterionId": "c1",
  "climbName": "onboarding-ux",
  "step": 3,
  "tracePath": ".hill-climb/onboarding-ux/frames/trace.json",
  "judgeJsonPath": ".hill-climb/onboarding-ux/frames/judge.json"
})
```

- Every update appends the previous screenshots into `frame.history` (`v1 → v2 → v3`) so you can inspect **Before / After (`Compare v1 ↔ v2`)** directly in **Flows**.
- Click targets appear as `step` markers (`[click]`), judge findings appear as categorized agent pins (`[judge:HIGH·ux]`), and any failure `.webm` repro video path is attached in the frame telemetry note.
- **Human Calibration:** Drop your own drag-to-draw pin anywhere on a Flow frame (*"these two counters contradict each other"*, *"primary CTA looks disabled"*). Convert human pins into locked rubric bullets or deterministic Playwright checks, run `climb.py relock --why "enforced human pin feedback"`, and keep climbing until resolved.
