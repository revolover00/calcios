# Calcios defect audit — ongoing

## Counting rule

Target: 50 distinct, reproducible defects in app behavior, numerical results, API/security, or build/deployment. A finding is counted only after a concrete reproduction and a fix or a clearly recorded blocker. Existing historical regression suites (`senior50bugs.test.tsx` and `senior100bugs.test.tsx`) are valuable coverage, but their already-fixed cases are not counted as new findings in this audit.

## Confirmed findings

| # | Area | Reproduction / impact | Fix |
|---:|---|---|---|
| 1 | Local scanner quota | Vite's `/api/scan-math` middleware called the paid vision proxy without the documented local in-memory limiter. | Apply the shared limiter to Vite dev/preview middleware and use the direct socket peer when proxy IP headers are absent. Verified by a 21-request smoke test: first 20 were handled, request 21 returned 429. |
| 2 | Physical keyboard modifiers | Physical Shift, Alpha, and Mode keys did not match the documented calculator workflow; shifted digit events also arrive as symbols (for example, Shift+7 gives `&` on US layouts). | Map `Shift`, `a`, and `m`; use `KeyboardEvent.code` to retain shifted digits, while preserving hex A–F and sine shortcuts. Added unit and browser tests. |
| 3 | Fraction shortcut | README advertised `f` for the 2D fraction template, but the key mapper had no `f` mapping. | Map `f` to the fraction key and cover it in unit/browser tests. |
| 4 | Scanner image formats | Upload controls accepted `image/*`, but the server only accepts PNG, JPEG, WebP, and GIF. BMP/HEIC/SVG and other types reached the API and failed with a generic request error. | Restrict file inputs to supported MIME types and show a clear message before making a request. |
| 5 | Offline update resilience | Service-worker install ignored failed precache fetches, then activated a partial cache; activation could delete the previous complete offline cache. | Make precache atomic: clean up the failed new cache and reject installation so the last working worker/cache remains. |
| 6 | Vision upstream stream errors | `response.text()` could reject after upstream headers arrived; that rejection escaped the proxy retry loop and could become an unhandled 500. | Catch body-stream failures and safely continue to the next key/model. Added a mocked interrupted-stream regression test. |
| 7 | Scanner CSRF guard | Vercel checked `Origin`, but the Vite local/preview middleware did not. A cross-site simple `text/plain` POST could still trigger the server-side paid proxy. | Share a same-origin guard across both routes; validate protocol as well as host. Unit and live HTTP smoke checks verify cross-origin and scheme-mismatched requests return 403. |
| 8 | BASE-N signed minimum | `-(2147483648)` and `Neg((2147483648))` errored in DEC mode even though the resulting signed value is the valid INT32_MIN. | Recognize the exact boundary magnitude through simple grouping under unary negation, while still rejecting positive `2147483648`. Added regression coverage. |

## Verification checkpoint

- The previously committed keyboard/quota batch passed GitHub Actions including Playwright browser tests.
- Current working changes pass TypeScript, production build, the full Vitest suite (262 tests), `npm audit` (0 vulnerabilities), and `git diff --check`.
- E2E now also includes a cross-origin scanner API check; it will be confirmed by CI after the current batch is pushed.
- Progress: **8 / 50 confirmed defects**. Continue auditing; do not inflate the count with speculative findings or duplicate symptoms.
