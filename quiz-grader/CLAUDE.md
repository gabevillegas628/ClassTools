# Quiz Grader

Grades scanned handwritten pathway quizzes (glycolysis, TCA, future ones) for a ~250-student biochemistry
course. Browser-only, inside the ClassTools static site. Read `docs/ARCHITECTURE.md` first, then
`docs/SPEC.md`, `docs/SCHEMA.md`, `docs/PLAN.md` (work phase by phase) and `docs/OPEN_QUESTIONS.md`.

## Design principles
- **The model reads; code grades.** The model only transcribes text and answers yes/no feature questions.
  All scoring is deterministic code in `engine/score.js`, driven by the key. Never ask the model whether
  an answer is correct.
- **Quiz-agnostic.** A new quiz is new data (key + layout + assessment), never new code. No glycolysis- or
  TCA-specific logic in the engine.
- **Keys stay editable** and round-trip to YAML losslessly.
- **Human in the loop.** Structures default to review. Every automated verdict is overridable, and overrides
  are logged. When unsure (near-blank box, near fuzzy threshold, answer closer to another step's enzyme),
  flag for review rather than score silently.
- **Review by item, not by student.** Group identical normalized answers so one decision applies to many papers.

## Repo rules
- This repo and site are public. Never commit answer keys, filled-in quizzes, rosters or grades.
  `.gitignore` covers `private/`, PDFs and exported results.
- No build step. `engine/` is plain ES modules shared by the pages and the tests; keep it free of
  browser APIs except `image.js` and `api.js`.
- CDN scripts are pinned to exact versions (cdnjs or jsDelivr).
- Run tests with `npm test` in this folder (`node --test`, no dependencies).
