# Architecture

The grader is a browser-only tool inside ClassTools (a static GitHub Pages site). There is no server,
database or build step. The original plan's server design (Node + Python vision service + Postgres on
Railway) was set aside; this page records what replaced each part and what that costs.

| Concern | Browser build |
|---|---|
| Pages | Plain ES modules in `engine/` and one folder per page (e.g. `spike/`). No bundler. |
| PDF → page images | PDF.js 4.10.38 from cdnjs |
| Alignment | Phase 0: translation from ink profiles (copier scans). Phase 3: ArUco corner markers via opencv.js or js-aruco2 |
| QR version code | jsQR (Phase 2-3) |
| Stamping markers + QR on blank PDFs | pdf-lib (Phase 2) |
| Model | Claude API called from the browser with the instructor's own key (`@anthropic-ai/sdk` 1.3.0 from jsDelivr, `dangerouslyAllowBrowser`). Structured output via `output_config.format` JSON schema |
| Storage | IndexedDB: cached model responses now; batches, results and overrides later |
| Keys, rosters, scans | Loaded from the instructor's computer each session. Never committed (public repo) |
| Tests | `node --test` on `engine/` (pure functions). Browser flow checked with Playwright against a mocked API |

## Model calls
- One request per page for text, cofactor and identity slots (default `claude-haiku-5-5`, effort `low`).
- One request per page for structure slots (default `claude-sonnet-5-5`, effort `medium`), with
  server-side fallback on refusals (`server-side-fallback-2026-07-01`, `fallbacks: "default"`).
- Each image is preceded by its slot's instruction; the response has one entry per slot_id.
- Responses are cached in IndexedDB by a hash of the full request, so re-runs don't bill.
- Blank boxes are detected locally (ink not near anything printed on the blank quiz) and skip the model.

## Pipeline (Phase 0)
```
blank quiz PDF + scans → PDF.js → align each scan to the blank → crop every graded slot
  → blank? score 0 : batch into the two requests → parse → deterministic scoring
  → compare with hand-grade CSV → report
```

## What the browser build gives up
- One instructor, one browser. Moving between computers means exporting and importing a file.
- Clearing site data deletes unsaved work; the tool needs an obvious backup/export.
- The tab must stay open while a batch is read.
- The API key lives in the instructor's browser (optionally remembered in localStorage).
- No TA accounts, no phone-capture app in v1.
