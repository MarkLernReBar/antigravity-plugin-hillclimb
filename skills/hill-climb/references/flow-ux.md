# Visual User-Story & Flow Hill Climbs (`flow-ux`)

Code tests verify DOM mechanics (`button exists`, `POST returns 200`), not whether a real human understands the screen, notices contradictory metrics, or finishes the user story without dead-ends. The **`flow-ux`** kit turns interactive user stories into a locked, visual, un-cheatable hill climb synced straight to Hill Climb's **Flows** tab.

## Why It Stays Honest (Anti-Curse-of-Knowledge)

1. **Deterministic Hard Guards (`--all-guards`, must exit 0):**
   - `completeness` — every declared user story in `cases.json` ran.
   - `task_completion` — the naive user reached `expected_outcome` (incomplete flows are capped at `<= 2.5 / 10` AND fail the guard).
   - `no_runtime_errors` — `0` console errors, `0` uncaught page errors, `0` unexpected HTTP 4xx/5xx responses.
   - `no_layout_breaks` — `0` horizontal overflow (`overflow_px == 0`) and `0` overlapping interactive controls.
   - `a11y_clean` — `0` critical accessibility violations.
   - `visual_evidence` — every flow attaches captured screenshot frames and stays under `max_settle_ms`.
2. **Blind "Naive User" Walkthrough (Fresh-Context Browser Explorer):**
   - Spawn a read-only `browser` subagent given **ONLY** the user story (`story`, `persona`, `expected_outcome`) and start URL — **zero codebase files, zero DOM selector hints, zero hidden-tab explanations**.
   - Record every step's screenshot (`step_01.png .. step_N.png`), click coordinates `(x, y)` normalized `0..1`, settle latency, backtracks, dead-end clicks, dead-air wait seconds, and think-aloud friction notes into `flow_trace.json`.
3. **Locked Multi-Frame Vision Judge (`judge.py --mode filmstrip`):**
   - Run `.hill-climb/engine/judge.py --mode filmstrip --rubric .hill-climb/kits/flow-ux/rubric.md --candidate <frames-dir> --trace flow_trace.json --out-json judge.json --rounds 2`.
   - Scores the ordered journey on **5 axes** (`clarity`, `continuity`, `trust`, `craft`, `story_alignment`), prints the bare median score, and emits normalized `(x, y)` `frame_issues` pins for every visual or comprehension defect.
4. **Composite Score (`flow-ux/score.py`):**
   - `40%` deterministic behavioral score (task completion, step efficiency vs. `optimal_steps`, backtracks, dead ends, dead air, layout/runtime penalties) + `60%` vision panel score (`visual_score`).
   - Fast `--probe` mode: omit `visual_score` to run the deterministic behavioral + hard-guard pass in `<15s` before paying for the vision judge!
5. **Blind Holdout Flows (`--holdout holdout.json`):**
   - Keep happy-path stories in `cases.json`, and lock unseen personas & stress flows (cold-start empty state, 150+ rows, transient 500 retry, narrow `480px` side-pane/mobile viewport) in `holdout.json` behind `--holdout` so you never overfit the one happy path.

## Visual Progression in Hill Climb `Flows` + Human Pin → Relock Loop

After each kept step (or baseline), publish the captured filmstrip directly into Hill Climb's **Flows** tab:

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

- Every update appends the previous screenshots into `frame.history` (`v1 → v2 → v3`) so you can scrub **Before / After** directly in **Flows**.
- Click targets appear as `step` markers (`[click]`) and judge friction findings appear as agent pins (`[judge:HIGH]`).
- **Human Calibration:** Drop your own drag-to-draw pin anywhere on a Flow frame (*"these two counters contradict each other"*, *"primary CTA looks disabled"*). Convert human pins into locked rubric bullets or deterministic Playwright checks, run `climb.py relock --why "enforced human pin feedback"`, and keep climbing until resolved.
