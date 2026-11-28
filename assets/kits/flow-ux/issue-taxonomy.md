# Exploratory UX & Issue Taxonomy (`flow-ux`)

Use this guide at two points around every visual user-story climb:

- **Phase 0 — Blind Exploratory Discovery (before locking `cases.json` / `holdout.json`)**: roam the running app as a first-time human with **zero source-code access** to surface real bugs, dead ends, state contradictions, and edge cases, then promote confirmed issues into locked Dev and Blind Holdout stories.
- **Phase 2 — Post-Climb Blind QA Gate (after `BAR REACHED` and `climb.py audit --strict`)**: run a fresh-context blind pass across adjacent screens and edge states to verify nothing outside the scripted flows broke before merging.

## Ground Rules

1. **Never read the target app's source code during discovery or blind QA.** Observe only what a real user sees in the browser, console, and network panel.
2. **Reproduce before logging.** Confirm any interactive issue reproduces at least once before turning it into a locked story or bug pin.
3. **Match evidence to the defect.** Static visual/copy defects need one screenshot (optionally annotated with `@1`, `@2` control refs via `capture.py`). Interactive timing, flicker, focus-trap, or multi-step behavioral bugs benefit from a paced `.webm` repro video (`record_video=True` / `video_on_failure=True`).
4. **Promote findings into locked splits cleanly.** Put core user-story failures in `cases.json` (Dev) and put unseen stress, empty-state, narrow-viewport, dark-mode, reload, or permission-boundary scenarios in `holdout.json` (Blind Holdout). Never leak holdout details back to the climber.

## Severity Levels

| Severity | Definition |
| --- | --- |
| **critical** | Blocks a core user story, causes data loss/corruption, or crashes the app |
| **high** | Major feature unusable, silent failure, or severe trust contradiction with no obvious workaround |
| **medium** | Story completes, but with noticeable confusion, layout friction, or extra detours |
| **low** | Minor visual polish, spacing, or copy refinement |

## 7 Defect Categories

### 1. Visual / UI (`visual`)
- Misaligned, clipped, or overlapping elements (`overlap_count > 0`, `overflow_px > 0`)
- Broken icons, missing images, or unreadable dark/light mode contrast
- Z-index stacking glitches (menus, drawers, or modals hidden behind other chrome)
- Responsive breakage at narrow desktop / side-pane (`480px`) or mobile (`390px`) widths
- Janky transitions or visual flicker during state changes

### 2. Functional (`functional`)
- Dead clicks (buttons/links that do nothing or trigger 404/wrong destination)
- Silent failures or error states that swallow server failures
- **State lost on refresh** or navigation when persistence is expected
- **Double-submit / race conditions** (duplicate rows, stale overwrites)
- Broken search, filtering, sorting, pagination, or form validation rejecting valid input

### 3. UX (`ux`)
- Unclear hierarchy: hard to tell where you are or what the primary next action is within 5 seconds
- Dead ends (no back/cancel/recovery path) or buried primary actions
- Missing loading, saving, or completion feedback (>300ms perceived lag with no indicator)
- Contradictory status badges, counts, or metrics across tabs/drawers
- Destructive actions without confirmation, or non-destructive actions disguised as destructive ones
- Unhelpful empty states or unintuitive defaults that force users to guess internal syntax

### 4. Content (`content`)
- Typos, placeholder copy, raw internal jargon/IDs exposed to end users
- Mid-word text truncation without ellipsis, tooltip, or expansion
- Missing, ambiguous, or inconsistent labels across views

### 5. Performance (`performance`)
- Slow initial load (>3s) or slow step settle (>1500ms dead air)
- Large layout shifts (content jumping after banners or async data load)
- Excessive redundant network polling or janky scrolling

### 6. Console / Errors (`console`)
- Uncaught JavaScript exceptions or unhandled promise rejections
- Unexpected HTTP `4xx`/`5xx` API failures or CORS/CSP blocks
- React hydration/key warnings or broken asset fetches

### 7. Accessibility (`accessibility`)
- Unlabeled icon buttons or form inputs (`a11y_critical`)
- Broken keyboard navigation (cannot `Tab` to controls, missing `Escape` on modals, focus traps)
- Insufficient foreground/background contrast (below WCAG AA 4.5:1 for normal text)
- Missing `alt` text on meaningful images or broken ARIA roles/references

## 8-Point Exploration Checklist

Walk each core section of the app in order during Phase 0 discovery and Phase 2 blind QA:

1. **5-second visual scan**: capture an initial screenshot (with `@N` interactive badges if helpful); check hierarchy, alignment, contrast, and whether counts/badges agree.
2. **Interactive controls**: exercise primary and secondary buttons, tabs, menus, modals, and drawers; verify clear immediate feedback.
3. **Forms & validation**: submit empty, invalid, boundary, and valid inputs; test rapid double-click submit behavior.
4. **Navigation & reload persistence**: navigate deep, use back/tab switching, and **reload the page** to verify expected state persists cleanly.
5. **Non-happy states**: inspect cold-start empty state, loading/pending state, error/offline state, and dense/long-label overflow state.
6. **Console & network**: inspect browser console errors and failed requests after every major action.
7. **Viewport & theme**: test dark/light themes and narrow (`480px` side-pane or `390px` mobile) viewports for horizontal overflow or clipped footers.
8. **Auth & permission boundaries**: when applicable, test signed-out redirects and restricted-role views (use `capture.py auth` to save reusable authenticated storage state cleanly without committing credentials).
