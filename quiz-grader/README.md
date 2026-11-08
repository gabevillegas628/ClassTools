# Quiz Grader

Reads scanned handwritten pathway quizzes with Claude and scores them against an answer key. It runs
entirely in the browser. Status: **Phase 0** (a test to see whether automatic reading is accurate enough).

## Running the Phase 0 test

Open `/quiz-grader/spike/` on the site (or serve the repo locally, e.g. `python3 -m http.server`, and open
`http://localhost:8000/quiz-grader/spike/`). It isn't linked from the home page yet.

1. **Make about 20 filled-in glycolysis quizzes.** Fill them in by hand (yourself, TAs, or volunteers),
   with a realistic mix of right answers, misspellings, wrong enzymes, swapped cofactors, blanks and messy
   writing. Use mock quizzes until sending student work to the API is approved (`docs/OPEN_QUESTIONS.md` #2).
2. **Scan them** on the department copier into one PDF, one quiz page per PDF page, in a known order.
3. **Open the test page** and enter your Anthropic API key. Load the blank quiz PDF, the answer key
   (`glycolysis.yaml` from the handoff, kept on your computer) and the scan PDF.
4. **Check the boxes** in step 3 of the page. Click through every scan and confirm each box covers its blank.
   If boxes miss, adjust `layouts/glycolysis-template-v1.yaml` and load the edited copy.
5. **Download the hand-grade template** (step 2), fill in your own points for each slot, and load it.
   Points: enzyme 1, cofactors 1 (split across required items, e.g. 0.5 for ATP in and 0.5 for ADP out),
   structures 2 (only the starred ones for that page's version). Put each page's version (A/B/C) in the
   `version` column.
6. **Run 1-2 pages first** to check cost and readings, then run all.
7. **Download the report.** It gives agreement per slot type, every disagreement with its crop,
   cost per page, an estimate for 250 papers, and time per page.

Things worth comparing while you're there, since responses are cached and only changed settings re-bill:
- Expected-answer hints on vs. off.
- Haiku vs. Sonnet for text and cofactors.
- Structures on Sonnet vs. Opus.

## Layout

| Path | What |
|---|---|
| `spike/` | Phase 0 test page |
| `engine/` | Scoring, prompts, report, image handling, API client |
| `layouts/`, `assessments/` | Quiz geometry and grading setup (no answers) |
| `tests/` | `npm test` |
| `docs/` | Spec, schema, plan, open questions, architecture |
