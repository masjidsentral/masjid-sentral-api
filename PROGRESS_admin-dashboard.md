# PROGRESS: admin dashboard (SPEC_admin-dashboard.md)

Built 2026-12-08 on `feat/admin-dashboard`. Owner decisions D1 to D4 all on the recommended option (Access plus in-Worker JWT check, host `admin.masjidsentral.com`, totals cached 15 min, `jejak_masjid` watched with a 72 h quiet limit). Appendices A and B are not built.

## What was built

- `src/dashboard/config.ts`: `readDashboardConfig`, `isDashboardRequest`.
- `src/dashboard/access.ts`: `createAccessVerifier` (JWKS cache, `Jwt.verifyWithJwks`, own time checks), the production `accessVerifier`.
- `src/dashboard/data.ts`: the SQL constants (`SQL`), the live loaders, the totals snapshot, the Cache API wrapper.
- `src/dashboard/warnings.ts`: `computeWarnings` (pure).
- `src/dashboard/view.tsx`, `format.ts`: the page and its helpers.
- `src/dashboard/index.tsx`: `createDashboardApp(deps)` and `dashboardApp`: headers, auth, `GET /`.
- `src/index.ts`: the default export's `fetch` dispatches by host. `app` and everything on it are unchanged.
- `src/lib/scan.ts`: exports `SCAN_RUNNING` and `isScanStalled`; `scanStatus()` uses it (no behaviour change).
- `wrangler.jsonc`: second custom domain `admin.masjidsentral.com` and the dashboard vars; `worker-configuration.d.ts` regenerated.
- No new dependency, no migration. Unchanged on purpose: `src/middleware/*`, `src/routes/*`, `openapi.json`, the contract, `tests/helpers.ts`, `vitest.config.ts`, every existing test file.

## Commits

See `git log main..feat/admin-dashboard`:

- A1 `feat(dashboard): host dispatch, Access JWT auth and security headers`
- A2 `feat(dashboard): data loaders, warnings and the read-only page`
- A3 `docs(dashboard): README section, CLAUDE.md lines and PROGRESS`

## Tests

Baseline before the work: 387 tests in 21 files, all green, `npx tsc --noEmit` clean. After: 430 tests in 24 files (18 in `dashboard-auth`, 8 in `dashboard-page`, 17 in `dashboard-warnings`), all green, tsc clean. `tsconfig.json` includes only `src/**`, so test files are not type-checked (as before).

## cf-typegen

`pnpm run cf-typegen` changed `worker-configuration.d.ts` only by the six new `DASHBOARD_*` / `ACCESS_*` literal vars in the env interface and the file hash. The generated runtime-types header and everything else are unchanged (same workerd).

## Rows read for one local page load

Local miniflare D1, with the seed of `tests/dashboard-page.test.ts` (11 masjids, about 100 changes, 28 pending pairs, 1 webhook, 5 keys), as the page footer reports it:

- Live only (totals from the cache): 5 D1 calls, 293 rows read.
- With a recompute of the totals: 6 D1 calls, 553 rows read (the recompute itself: 260 rows).

At most 6 D1 calls and 14 SQL statements per load, as the spec requires.

## Interpretations

- Footer "Q D1 queries" counts D1 calls (a `batch()` is one). A load that reuses the cached totals shows 5, a recompute 6.
- `fetchJwks` (injectable) returns the parsed JWKS document; the verifier keeps RSA keys with `kid`, `n`, `e` and `alg` absent or `RS256`, and sets `alg: RS256` on them. A response with no usable key counts as a failed fetch.
- Hono's JWT error classes are importable from `hono/utils/jwt/types`, but failure reasons are mapped from `error.name` (Hono sets those names as string literals, so the mapping survives `--minify`; every branch returns 401, so it only affects the log code). Signature mismatch is `bad_signature`; issuer, audience and missing `aud` are `bad_claims`; everything else is `bad_token`).
- JWKS refetch throttle: with keys cached, any refetch (expiry or unknown `kid`) waits at least 60 s after the last attempt, failed attempts included. With nothing cached, a failed fetch is also retried at most once per 60 s (requests in between get 503 without a fetch). Concurrent fetches for one team domain share one request.
- One extra reason code is logged, `email_not_allowed` (never the email). The verifier returns the email only to the middleware, which compares it with the allowlist and drops it.
- `HEAD /` is served by Hono's built-in GET fallback. Any other method or path, after auth, is 404 `Not found`.
- Webhook `last_error` text: the stored URL is replaced by its host, and any other `http(s)://...` in the text is replaced by its host too. The URL path and query never leave `data.ts`.
- `app_quiet` is skipped when the totals failed to load (the live feed alone cannot show that an app was silent). With the totals, the newest write is the later of T4's `last_at` and the live feed. An app with no write in the last 7 days reads "no write in the last 7 days".
- `webhook_late` is not raised for a subscription whose key is unusable (that is `webhook_key_inactive`). A `dropped` or failing delivery gets no second banner for the same subscription except `webhook_key_inactive`.
- `scan_late` also fires when the scan has never run, with its own text. `scan_skipped` shows the count of skipped masjids.
- `GET /?fresh=1` with a TTL below 60 s: a cached snapshot older than the TTL is recomputed anyway (it is expired).
- The apps table counts "active keys" from the 20 newest keys shown in the keys section. Any app with an active write key, any link, any change in the last 7 days, or a watched app has a row.
- Extra test hooks beyond the spec: `n-total`, `n-multi`, `scan-state`, `load-queries`, `load-rows`, `data-warning` on each banner.
- Extra tests beyond the spec list: a wrong signature with the right `kid` (4b), the 500 path (12b), and a check that every SQL constant is read-only and names no secret column (inside 24).
- A1 does not contain the `scan.ts` export (the spec assigns it to A2).
- In `dashboard-page.test.ts` the webhook is registered last and switched off (`active = 0`) before the tests that write through the API, so the dispatcher does not try to reach `hooks.example`. The dropped-delivery row is (re)written by SQL just before the tests that read it.

## Owner steps after the merge (spec section 12)

1. Zero Trust on the Sentral account `7e72c27f3de3f130ec221a937ac22557` (not JM's): pick the team name and the Free plan.
2. Login method: the default Cloudflare login, or add One-time PIN.
3. Access application: Self-hosted, hostname `admin.masjidsentral.com`, path empty, policy `Owner` (Allow, Emails: your email), session 24 h or shorter. Copy the AUD tag. Do not use the Worker's own "Protect this Worker behind Access" switch and do not put any Access app on `api.masjidsentral.com`.
4. Put the team domain and the AUD tag into `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc` (not secrets).
5. `npx wrangler secret put DASHBOARD_ALLOWED_EMAILS` with the same email(s).
6. DNS: no record named `admin` in the zone (the deploy creates it).
7. Deploy (`npx wrangler whoami` first, then `npx wrangler deploy`).
8. Check: private window to `https://admin.masjidsentral.com/` shows the Access login then the page; `curl -sI` redirects to the Access team domain; the API still answers 401 without a key and 200 with the JM key; Workers metrics show CPU well under 10 ms.
9. Turn off: set `DASHBOARD_HOST` to `""` and redeploy, or remove the `admin` custom domain.

## Review fixes (2026-12-08)

- S1: caps lowered to feed 25, pairs 10, webhooks 20, keys 20 (skipped ids shown stay 20); `data.ts`, spec and test 18 updated. Per-row components in `view.tsx` (feed, pair, pair side, webhook) are plain functions now, to cut JSX nesting.
- S2: test 19 does its own tagged delete and merge, asserts both rows are in the feed, then checks for leaks.
- S3: test 17 compares the Apps table (linked, created 24 h and 7 d for jejak_masjid and qiyam) and the keys table (id, app_id, scopes) with SQL.
- N1: test 2 uses a validly signed token padded past 8,192 characters; 401 with no JWKS fetch.
- N2: test 4 warms the cache, advances 61 s, sends the unknown-kid token twice: exactly one more fetch, 401 twice.
- N3: test 12b no longer asserts on the unwired stub.
- N4: test 12 also checks the headers of the JWKS-down 503.
- N5: `guard()` takes a thunk, so a synchronous loader throw gives a section banner; test 23 covers it.
- N6: `ago()` prints `in 10 min` for future times; pair "created" and webhook "updated" show the UTC time plus age; unit tests in `tests/dashboard-format.test.ts`.
- N7: `hideUrls` stops only at whitespace, quotes, `<` and `>`; test with `)` in a query.
- N8: a cold JWKS failure is retried at most once per 60 s (test 8b).
- N9: the Hono JWT error class sentence above is corrected.
- CPU (Node 24, minified bundle, fresh V8 contexts, first/second render in ms, 5 runs): realistic page before 8.0-10.9 / 5.5-8.8, after 6.3-8.4 / 3.8-6.2 (typically 6.5 / 4); full caps before 13.8-28.2 / 9.3-15.3, after 7.6-24.5 / 5.6-9.8 (typically 8-12 / 6-9). The first render still includes the cold JIT cost of the process; the realistic first render is near the 6 ms mark, so the per-row components were inlined as well.
- Tests: 437 (was 430): +test 8b, +6 in `dashboard-format.test.ts`.

## Deploy note

Once this is merged, any deploy from `main` creates the `admin.masjidsentral.com` custom domain, which answers 503 until §12 is done. An existing `admin` DNS record would make that deploy fail.

## Deployed (2026-12-08)

- Owner steps 1-6 done by the owner: Access team `https://masjidsentral.cloudflareaccess.com`, an Access app on `admin.masjidsentral.com` (AUD `c03cc71b…` in `ACCESS_AUD`), the `DASHBOARD_ALLOWED_EMAILS` secret (version 99137b68, "Secret Change", 03:39Z).
- Deployed by the agent at the owner's request, 03:42Z, from `main` 2d4fbc3 with the Sentral token (wrangler 4.95.0, `deploy --minify`): version **fd94edec-7a74-4c14-807b-614c01d29099**, tag `dashboard-2d4fbc3`. 59.5 KiB gzip, startup 1 ms. Custom domains `api.` and `admin.`, crons unchanged.
- Rollback: `wrangler rollback 99137b68-33d0-48ef-8f08-9c7c4ead187b` (the code before the dashboard, with the secret). Or turn the dashboard off: `DASHBOARD_HOST` `""` and redeploy.
- Checks after the deploy: the API answers 401 without a key and 200 with the JM key (`latest_seq` 166), `/admin/scan` OK, 0 webhooks, no dashboard headers on API responses; the minute cron ran ok on the new version. `admin.masjidsentral.com` (A/AAAA at the authoritative NS) answers 302 to the Access login, whose `kid` is the AUD.
- Still open: the owner's first sign-in in a browser, and the CPU check in Workers Metrics (no error 1102).
