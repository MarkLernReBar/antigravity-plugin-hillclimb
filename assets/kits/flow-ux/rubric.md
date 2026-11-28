# Visual User-Story Flow UX Rubric (0–10)

Score the ordered filmstrip screenshots and naive-user interaction trace as a real first-time human — never as the engineer who wrote the code.

## Scoring Axes (each 0–10)

1. **5-Second Clarity (`clarity`)**: On every frame, is it immediately obvious what screen this is, what state the system is in, and what the primary next action is without reading documentation?
2. **Flow Continuity & Affordance (`continuity`)**: Do transitions connect smoothly across steps? Penalize buried actions, backtracks, dead-end clicks, lost scroll/modal/refresh state, unresponsive controls (>300ms perceived lag), or unexpected page jumps.
3. **Data & State Trust (`trust`)**: Do counts, badges, KPIs, progress indicators, and sub-views agree with each other? Are loading, empty, error, and save-confirmation states honest and actionable?
4. **Visual Craft & Hierarchy (`craft`)**: Clean spacing, WCAG-readable dark/light contrast, clear typography hierarchy, zero mid-word text clipping, zero overlapping badges/controls, calm responsive alignment.
5. **Story-to-Outcome Alignment (`story_alignment`)**: Does the end state genuinely deliver the promise of the user story's `Then` clause with clear confirmation feedback and persisted state?

## Calibration Anchors
- **9–10**: Feels like a flagship consumer/pro product. Zero hesitation, zero contradictions, zero visual or functional defects.
- **7–8**: Clearly usable and cohesive; only minor visual polish or copy refinements remain.
- **5–6**: Functionally works on paper, but a real human hesitates, squints, sees confusing copy/numbers, or hits awkward transitions.
- **0–4**: Confusing, contradictory, visually broken, or fails to let a naive user finish the story cleanly.

## Defect Pins (`frame_issues`)
For every concrete visual, functional, UX, content, performance, console, or accessibility flaw, emit a `frame_issues` entry with:
- 1-based `frame` index,
- normalized `(x, y)` coordinates (`0.0–1.0`),
- `severity` (`high|medium|low`),
- `category` (`visual|functional|ux|content|performance|console|accessibility`), and
- concise actionable `text` (referencing `@N` overlay control tags if annotated frames were supplied) so it renders as an actionable visual pin in Hill Climb Flows.
