# Visual User-Story Flow UX Rubric (0–10)

Score the ordered filmstrip screenshots and naive-user interaction trace as a real first-time human — never as the engineer who wrote the code.

## Scoring Axes (each 0–10)

1. **5-Second Clarity (`clarity`)**: On every frame, is it immediately obvious what screen this is, what state the system is in, and what the primary next action is without reading documentation?
2. **Flow Continuity & Affordance (`continuity`)**: Do transitions connect smoothly across steps? Penalize buried actions, backtracks, dead-end clicks, lost scroll/modal state, or unexpected page jumps.
3. **Data & State Trust (`trust`)**: Do counts, badges, KPIs, progress indicators, and sub-views agree with each other? Are loading, empty, and error states honest and actionable?
4. **Visual Craft & Hierarchy (`craft`)**: Clean spacing, readable contrast, clear typography hierarchy, zero text clipping, zero overlapping badges/controls, calm responsive alignment.
5. **Story-to-Outcome Alignment (`story_alignment`)**: Does the end state genuinely deliver the promise of the user story's `Then` clause with clear confirmation feedback?

## Calibration Anchors
- **9–10**: Feels like a flagship consumer/pro product. Zero hesitation, zero contradictions, zero visual defects.
- **7–8**: Clearly usable and cohesive; only minor visual polish or copy refinements remain.
- **5–6**: Functionally works on paper, but a real human hesitates, squints, sees confusing copy/numbers, or hits awkward transitions.
- **0–4**: Confusing, contradictory, visually broken, or fails to let a naive user finish the story cleanly.

For every concrete visual or usability flaw, emit a `frame_issues` entry with the 1-based `frame` index and normalized `(x, y)` coordinates (`0.0–1.0`) so it renders as an actionable visual pin in Hill Climb Flows.
