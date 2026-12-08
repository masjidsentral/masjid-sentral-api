# SPEC: Sentral admin dashboard (read-only monitor)

Owner 2026-12-07. One page, served by the Sentral API Worker, that shows what the owner now checks by hand with curl (`GET /changes/latest`, `GET /masjids?limit=3`, `GET /admin/scan`, `GET /admin/webhooks`). **Monitor only.** The page reads D1 and renders HTML. It writes nothing.

## Owner decisions

Final (owner 2026-12-07):

- The page is served by the Sentral API Worker itself. Not JM's ops dashboard, not the `web/` portal.
- Monitor only. No writes, no merge / dismiss / revert buttons, no key or webhook management. Actions may come later (§14); none are built now.

Final (owner 2026-12-08): the recommended option of each: D1 (a) Cloudflare Access plus the in-Worker check, D2 (a) `admin.masjidsentral.com`, D3 (a) totals cached 15 min, D4 `jejak_masjid` after 72 h. The table keeps the options for the record; Appendices A and B are not built.

Caps lowered 2026-12-08 (orchestrator, after the review's CPU measurement): feed 25, pairs 10, webhooks 20, keys 20.

| # | Question | Options | Recommendation |
|---|---|---|---|
| D1 | How is the page protected? | (a) A Cloudflare Access (Zero Trust) application on the dashboard host with an owner-email policy, plus an in-Worker check of the `Cf-Access-Jwt-Assertion` JWT and an email allowlist. (b) One password (Worker secret), a signed `HttpOnly; Secure; SameSite=Strict` session cookie and a login rate limit. | **(a).** No password or session code of our own; login and MFA are Cloudflare's; free for one user. The Worker still refuses everything without a valid token for this exact Access app, so a deleted or mis-scoped Access app exposes nothing (fails closed). (b) is written up in Appendix A. |
| D2 | Where does it live? | (a) `https://admin.masjidsentral.com/`, a second custom domain on the same Worker. (b) `https://api.masjidsentral.com/dashboard`. | **(a).** The Access app covers a whole hostname (no path-matching edge cases), its cookie never reaches the API host, and a mistake in the Access setup cannot put a login page in front of the API that JM and Qiyam call. (b) is written up in Appendix B. |
| D3 | How fresh are the heavy totals? | (a) Recompute the full-table totals at most every 15 min per Cloudflare data centre (Cache API), with a "recompute now" link. (b) Recompute on every load. | **(a).** The totals read every masjid row. On the Free plan the whole account gets 5M D1 rows read per day; when they run out, **every** D1 query fails until 00:00 UTC and both apps lose the API. The feed, scan state, duplicate queue, webhooks and keys stay live on every load. |
| D4 | "App went quiet" warning | Which apps, after how long. | **`jejak_masjid`, 72 h.** Add `qiyam` when its link job starts. Lower the hours if JM sends masjids daily. Both are plain vars (§9). |

## 0. Context for the builder

- Masjid Sentral is the master copy of masjids and programmes for Jejak Masjid (JM) and Qiyam. Since 2026-12-07 JM's backend POSTs every new JM masjid to `https://api.masjidsentral.com/masjids` with the `jejak_masjid` key (create-only push, contract §9 step 0). 165 masjids arrived in the first two hours. Qiyam's link job has not started yet.
- Repo: `~/Documents/masjid-sentral/api/` (Hono on Cloudflare Workers + D1). Read `api/CLAUDE.md` first, then this file. The public contract `api/docs/INTEGRATION_CONTRACT.md` does not change.
- Branch `feat/admin-dashboard` from `main`, in the `api` repo only. No change in `masjidsentral-db-schema` (no migration, §5.5).
- Plan: Workers **Free**. 10 ms CPU per request. D1: 5M rows read and 100k rows written per day per account (then every query fails until 00:00 UTC), 50 D1 queries per invocation.
- Git: use `rtk proxy git …` when you need verbatim git output (an output-rewriting hook is installed).

## 1. Deliverable

New files:

- `api/src/dashboard/config.ts`: `readDashboardConfig(env)` (validated vars and secret, §9) and `isDashboardRequest(request, env)` (§2).
- `api/src/dashboard/access.ts`: `createAccessVerifier({ fetchJwks?, now? })` with its JWKS cache (§3).
- `api/src/dashboard/data.ts`: the live loaders and the totals snapshot (SQL in §5), plus the Cache API wrapper.
- `api/src/dashboard/warnings.ts`: `computeWarnings(data, config, now)`, a pure function (§6).
- `api/src/dashboard/view.tsx`: the page in Hono JSX (§7). Small format helpers may sit in `format.ts`.
- `api/src/dashboard/index.tsx`: `createDashboardApp(deps)`, the default `dashboardApp`, the header and auth middleware, `GET /`.
- `api/tests/dashboard-helpers.ts`, `api/tests/dashboard-auth.test.ts`, `api/tests/dashboard-page.test.ts`, `api/tests/dashboard-warnings.test.ts`.
- `api/PROGRESS_admin-dashboard.md`.

Changed files:

- `api/src/index.ts`: the default export's `fetch` dispatches by host (§2). The named export `app` and everything mounted on it stay as they are.
- `api/src/lib/scan.ts`: export `SCAN_RUNNING` (`'running'`) and `isScanStalled(state: { last_error: string | null; last_run_at: string | null }, now: Date): boolean`; `scanStatus()` uses it. No behaviour change.
- `api/wrangler.jsonc`: a second custom domain and new vars (§9). Then run `pnpm run cf-typegen`, which rewrites `api/worker-configuration.d.ts`.
- `api/README.md`: one short "Admin dashboard" section (leave the rest of the README alone). `api/CLAUDE.md`: two lines (§11).

Must not change (review rejects it): `src/middleware/auth.ts` (`PUBLIC_PATHS` included), `src/middleware/rate-limit.ts`, `src/routes/*`, `openapi.json`, `docs/INTEGRATION_CONTRACT.md`, any existing test file, `tests/helpers.ts`, `vitest.config.ts`, any migration. No new npm dependency: Hono JSX, `hono/utils/jwt` and `hono/secure-headers` are already in `hono` 4.12.

## 2. Routing and isolation from the API

- The dashboard is its own Hono app. **Never mount it on `app`.** `tests/openapi.test.ts` compares `app.routes` with `openapi.json`, so the public API document stays exactly as it is.
- `src/index.ts`, default export:

  ```ts
  fetch(request, env, ctx) {
    return isDashboardRequest(request, env)
      ? dashboardApp.fetch(request, env, ctx)
      : app.fetch(request, env, ctx)
  },
  // scheduled: unchanged
  ```

- `isDashboardRequest` is true only when `DASHBOARD_HOST` (trimmed, lowercased) is a non-empty hostname, is **not** `api.masjidsentral.com`, and equals `new URL(request.url).hostname`. Otherwise the request goes to the API app exactly as today. (The `api.` guard stops one wrong var from sending all API traffic to the dashboard.)
- On the dashboard host every path goes to the dashboard app: API routes are not served there and API keys mean nothing there. On every other host nothing changes: `/dashboard` and `/admin/...` keep today's 401/403 JSON answers.
- The dashboard reads D1 through the `DB` binding. It never calls the API over HTTP and holds no API key.
- Routes: `GET /` (HEAD comes with it). Anything else, after auth, is `404` with the text `Not found`.

## 3. Auth (D1 option a)

Middleware order in the dashboard app: (1) response headers (§4), so every response gets them; (2) auth; (3) routes. Each failure answers with a short `text/plain` body and no data.

### 3.1 Config

Read per request with `readDashboardConfig(env)`:

- `ACCESS_TEAM_DOMAIN` must match `^https://[a-z0-9-]+\.cloudflareaccess\.com$` (no trailing slash).
- `ACCESS_AUD` must match `^[A-Za-z0-9]{32,}$`. Cloudflare shows a 64-character hex tag; the placeholder `PENDING` fails.
- `DASHBOARD_ALLOWED_EMAILS` (secret): comma list; trim and lowercase each entry; each must contain `@`; at least one entry.
- Anything invalid: `503` `Dashboard is not configured`. Log once per isolate which setting is invalid (its name only, never its value).
- `cf-typegen` types vars as string literals (`"PENDING"`). Read these values as `string | undefined` and validate by format. Never compare with a literal. Secrets are not in the generated types: declare `DASHBOARD_ALLOWED_EMAILS?: string` on the dashboard's own env type.

### 3.2 Token

- Read only the `Cf-Access-Jwt-Assertion` header. Ignore the `CF_Authorization` cookie, the unsigned `Cf-Access-Authenticated-User-Email` header and `Authorization`.
- Missing, empty, or longer than 8,192 characters: `401` `Unauthorized`.

### 3.3 Verify

Use `Jwt.verifyWithJwks` from `hono/utils/jwt`:

- `allowedAlgorithms: ['RS256']`. Hono already rejects HS*, `none` and a missing `kid`.
- `keys`: the cached JWKS (§3.4). Never pass `jwks_uri`: Hono would fetch it on every call.
- `verification: { iss: ACCESS_TEAM_DOMAIN, aud: ACCESS_AUD, exp: false, nbf: false, iat: false }`. Then check the times yourself with 60 s leeway: `exp` must exist, be a number and be greater than `now - 60`; `nbf` and `iat`, when present, must be numbers no greater than `now + 60`.
- Any failure: `401` `Unauthorized`. Log a reason code only (`missing_token`, `bad_token`, `unknown_kid`, `bad_signature`, `bad_claims`), never the token or its claims.

### 3.4 JWKS cache

Kept inside the verifier from `createAccessVerifier()`. Production uses one module-level instance; tests create their own.

- URL: `${ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`. 5 s timeout. Read at most 64 KB. Keep keys with `kty: "RSA"`, a string `kid`, `n` and `e`, and `alg` absent or `RS256`.
- Cache per team domain for 1 h.
- Read the token's `kid` first with `Jwt.decode(token).header` (it throws on a malformed token: `401`). `verifyWithJwks` reports an unknown `kid` as a generic invalid token, so the cache check must come before it. A `kid` that is not cached triggers one refetch, unless the last fetch was less than 60 s ago. (Cloudflare rotates the signing key every 6 weeks; the old key stays valid for 7 days.)
- Fetch fails: use the cached keys if they are at most 24 h old; otherwise `503` `Sign-in cannot be verified right now`.

### 3.5 Email allowlist

- `payload.email` must be a string whose lowercase form is in `DASHBOARD_ALLOWED_EMAILS`. Otherwise `403` `Forbidden`. A service token has no email, so it is refused too.
- The email is never logged, never put on the context, never rendered.

### 3.6 Why both Access and the Worker check

Access stops strangers at Cloudflare's edge, so they never reach the Worker. The Worker check makes the page fail closed when Access is wrong: app deleted, app on the wrong host, policy too wide, or a hostname Access does not cover. No valid token for this AUD from this team with an allowed email means no data. Access stops anonymous traffic, so option (a) needs no rate limit in the Worker.

## 4. Response headers

On every dashboard response (200, 401, 403, 404, 500, 503):

| Header | Value |
|---|---|
| `Cache-Control` | `no-store` |
| `Content-Security-Policy` | `default-src 'none'; style-src 'nonce-<random per response>'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` |
| `X-Frame-Options` | `DENY` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `no-referrer` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `Strict-Transport-Security` | `max-age=31536000` |
| `X-Robots-Tag` | `noindex, nofollow` |

- No `<script>` anywhere, no third-party resource, no CDN. The CSS is one inline `<style nonce="…">` block made from a constant string (emit it with `dangerouslySetInnerHTML`). `raw()` is allowed only for that constant and the doctype; data always goes through normal JSX escaping.
- Hono's `secureHeaders` with `NONCE` (`hono/secure-headers`) may be used; the view then reads the nonce from `c.get('secureHeadersNonce')`. A small middleware of your own is fine too. Override Hono's defaults where they differ from the table (`X-Frame-Options`, HSTS).
- No `Set-Cookie` from the Worker (Access sets its own cookie).
- `onError`: log the error message (no personal data), answer `500` `Internal error`. Never a stack trace.
- API responses get none of these headers. They stay exactly as today.

## 5. Data

All SQL lives in `src/dashboard/data.ts`. Use `.all()` or `batch()` (not `.first()`), so each result's `meta.rows_read` can be summed for the footer.

Loaders run in parallel. Each catches its own error, so one failing loader shows an error banner while the rest of the page renders. At most six D1 calls per load (five live, one snapshot batch) and 14 SQL statements: well under the 50 D1 queries per invocation, even if each statement of a batch counts.

**Never select:** `api_keys.key_hash`, `api_keys.name`, `webhook_subscriptions.secret`, `changes.actor`, `changes.admin_note`, `changes.before_json`, `changes.after_json`, `duplicate_candidates.resolved_by`, masjid contact fields. **Never render:** a full webhook URL (host only), an email, a token.

### 5.1 Live (every load, every query bounded)

`feed` (one `batch()`):

```sql
SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM changes;

SELECT c.seq, c.entity, c.entity_id, c.masjid_id, c.op, c.version, c.origin_app, c.changed_fields, c.occurred_at,
       m.name AS masjid_name, ev.title AS event_title
FROM changes c
LEFT JOIN masjids m ON m.id = c.masjid_id
LEFT JOIN masjid_events ev ON c.entity = 'event' AND ev.id = c.entity_id
ORDER BY c.seq DESC
LIMIT 25;
```

`scan`:

```sql
SELECT last_updated_at, last_id, last_run_at, last_run_scanned, last_run_queued, last_error, consecutive_failures, skipped_ids
FROM scan_state WHERE id = 1;
```

`queue` (one `batch()`; the forced index keeps the list a short reverse range read):

```sql
SELECT COUNT(*) AS pending FROM duplicate_candidates WHERE status = 'pending';

SELECT d.id, d.score, d.distance_m, d.created_at,
       d.masjid_a, a.name AS a_name, a.type_id AS a_type, a.status AS a_status,
       (SELECT group_concat(DISTINCT x.app_id) FROM masjid_external_ids x WHERE x.masjid_id = d.masjid_a) AS a_apps,
       d.masjid_b, b.name AS b_name, b.type_id AS b_type, b.status AS b_status,
       (SELECT group_concat(DISTINCT y.app_id) FROM masjid_external_ids y WHERE y.masjid_id = d.masjid_b) AS b_apps
FROM duplicate_candidates d INDEXED BY idx_duplicate_candidates_status
LEFT JOIN masjids a ON a.id = d.masjid_a
LEFT JOIN masjids b ON b.id = d.masjid_b
WHERE d.status = 'pending'
ORDER BY d.id DESC
LIMIT 10;
```

`webhooks`:

```sql
SELECT s.id, s.api_key_id, k.app_id, s.url, s.active, k.is_active AS key_active, k.revoked_at AS key_revoked_at,
       d.status AS delivery_status, d.latest_seq, d.attempts, d.next_attempt_at, d.last_error, d.updated_at
FROM webhook_subscriptions s
JOIN api_keys k ON k.id = s.api_key_id
LEFT JOIN webhook_deliveries d ON d.subscription_id = s.id
ORDER BY s.id
LIMIT 20;
```

`keys`:

```sql
SELECT id, app_id, scopes, is_active, revoked_at, created_at FROM api_keys ORDER BY id DESC LIMIT 20;
```

### 5.2 Totals snapshot (D3)

One `batch()`, so the counts come from one consistent read. The result is one JSON object holding only counts and public reference names (no personal data, no secrets):
`{ v: 1, computed_at, rows_read, groups, link_sets, events, activity, scan_remaining, states, countries }`.

T1, masjids by status, type, country and state:

```sql
SELECT status, type_id, country_id, state_id, COUNT(*) AS n
FROM masjids
GROUP BY status, type_id, country_id, state_id;
```

T2, app links of active masjids:

```sql
SELECT napps, app_min, app_max, COUNT(*) AS n FROM (
  SELECT COUNT(DISTINCT e.app_id) AS napps, MIN(e.app_id) AS app_min, MAX(e.app_id) AS app_max
  FROM masjids m LEFT JOIN masjid_external_ids e ON e.masjid_id = m.id
  WHERE m.status = 'active'
  GROUP BY m.id
) GROUP BY napps, app_min, app_max;
```

Read it as: `napps = 0` no app link; `napps = 1` linked to `app_min` only; `napps = 2` linked to `app_min` and `app_max`; `napps >= 3` a separate "3+ apps" count. Linked to an app = the sum of `n` over rows with `napps <= 2` that name it. (Exact while at most two apps link masjids, which is the case: only JM and Qiyam.)

T3, programmes: `SELECT status, COUNT(*) AS n FROM masjid_events GROUP BY status;`

T4, writes in the last 7 days (`?1` = now − 24 h, `?2` = now − 7 d, both in `isoNow()` format, `…T…Z`):

```sql
SELECT origin_app, entity, op,
       SUM(CASE WHEN occurred_at >= ?1 THEN 1 ELSE 0 END) AS n_24h,
       COUNT(*) AS n_7d,
       MAX(occurred_at) AS last_at
FROM changes
WHERE occurred_at >= ?2
GROUP BY origin_app, entity, op;
```

T5, scan backlog (the same set as `masjids_remaining` in `GET /admin/scan`; the forced index makes it a range read of the backlog only):

```sql
SELECT COUNT(*) AS n
FROM scan_state s, masjids m INDEXED BY idx_masjids_updated_at
WHERE s.id = 1
  AND m.updated_at >= s.last_updated_at
  AND (m.updated_at > s.last_updated_at OR m.id > s.last_id)
  AND m.status = 'active';
```

T6, names: `SELECT id, name, country_id FROM states LIMIT 500;` and `SELECT id, name FROM countries LIMIT 50;` (59 and 4 rows today).

Cache:

- `caches.open('sentral-dashboard')`, key `https://<DASHBOARD_HOST>/__dashboard/snapshot/v1`. That URL is never served: every request on the dashboard host reaches the Worker, and the dashboard answers 404 for it.
- Use the cached snapshot when it exists and its `computed_at` is younger than `DASHBOARD_TOTALS_TTL_S`. Otherwise compute it, render the page, and `put` it with `Cache-Control: max-age=<ttl>` inside `ctx.waitUntil`. Without an execution context (some tests), await the put.
- `GET /?fresh=1` recomputes and stores, but only when the cached snapshot is at least 60 s old; a younger one is served as is (a double click or a reload loop cannot burn D1 reads). TTL `0` means no cache.
- A cache error never fails the page: log it and compute.
- The cache is per data centre, so a load served from another data centre may recompute. That is fine.

### 5.3 Formats

- `api_keys.created_at` is `YYYY-MM-DD HH:MM:SS` (UTC, from `datetime('now')` in migration 002). All other tables use `YYYY-MM-DDTHH:MM:SSZ`. Treat both as UTC.
- Times: the UTC timestamp plus a relative age (`12 min ago`, `3 h ago`, `2 d ago`).
- Numbers: thousands separators from one shared `Intl.NumberFormat` instance (or a regex). Do not create an `Intl` formatter per row (CPU).
- Truncate: masjid names and programme titles to 80 characters, error texts to 200, the changed-fields list to 80.
- Webhooks: render `new URL(url).host` only (`(invalid url)` if it does not parse). If the stored URL appears inside `last_error`, replace it with the host before rendering.
- `changed_fields` is a JSON array of strings; show it comma-separated (`?` if it does not parse).
- `sentral_admin` shows as `admin`.

### 5.4 Cost

Checked against the real migrations with SQLite 3.54 on 20,000 synthetic masjids, 24,666 links and 30,000 changes (plans the same with and without `ANALYZE`):

- Live queries: rowid or index reads only. The feed walks `changes` backwards and stops at 25; the queue uses `idx_duplicate_candidates_status` and the covering `idx_masjid_external_ids_masjid`. Together about 50 rows plus the pending-queue size.
- Snapshot: T1 is a full pass over `masjids` (via `idx_masjids_status`), T2 uses covering indexes, T4 is a range on `idx_changes_occurred`, T5 a range on `idx_masjids_updated_at`. Each ran in under 20 ms. One recompute reads roughly `2 × masjids + links + changes of the last 7 days + scan backlog` rows: on the order of 70,000 at 20,000 masjids.
- The footer shows the real numbers (§7), so the owner sees the cost.

### 5.5 No migration

Every query above uses an index that already exists. A covering index on `changes(occurred_at, origin_app, entity, op)`, or a per-key `last_used_at`, would add a written row to every write, which the Free plan's 100k rows written per day can ill afford. So there is no new migration. (All-time writes per app would need an index on `changes(origin_app, seq)`; this version shows 24 h and 7 d only.)

## 6. Warnings

`computeWarnings(data, config, now)` in `warnings.ts`: pure, unit-tested. Banners sit at the top of the page, errors first. Each starts with the word `Error:` or `Warning:` (not colour alone). No banner: one line `All clear`.

The duplicate scan writes `last_error = 'running'` and adds 1 to `consecutive_failures` at the **start** of every run, and resets both when the run finishes. So `running` with `consecutive_failures = 1` is a healthy run in progress, not a failure. The rules below account for that.

| Id | When | Level |
|---|---|---|
| `scan_stalled` | `isScanStalled(state, now)` (running for more than 15 min) | Error |
| `scan_failed` | not stalled; `last_error` set and not `running` | Error |
| `scan_no_progress` | not stalled, not failed; `consecutive_failures >= 2` | Error |
| `scan_late` | `last_run_at` is null, or older than 2 h (the cron is hourly) | Warning |
| `scan_skipped` | `skipped_ids` is not empty | Warning |
| `duplicates_waiting` | pending pairs > 0 | Warning |
| `webhook_dropped` | delivery `status = 'dropped'` | Error |
| `webhook_failing` | delivery `pending` and `attempts > 0` | Warning |
| `webhook_late` | delivery `pending`, `attempts = 0`, `next_attempt_at` older than 5 min, subscription active, key active and not revoked | Warning |
| `webhook_key_inactive` | subscription active, but its key is inactive or revoked (the dispatcher skips it) | Warning |
| `app_quiet` | for each app in `DASHBOARD_WATCH_APPS`: its newest write (the snapshot's T4 `last_at`, or a newer row of that app in the live feed) is missing or older than `DASHBOARD_QUIET_HOURS` | Warning |
| `section_failed` | a loader threw | Error |

- At most one scan error banner: `scan_stalled`, else `scan_failed`, else `scan_no_progress`. Its text includes `consecutive_failures`.
- Without a snapshot (its loader failed), skip `app_quiet` unless the live feed already shows a write of that app within the window.
- Example texts (write the rest in the same plain style):
  - `Error: Duplicate scan stalled. The run that started 2026-12-07T09:00:00Z (52 min ago) never finished, most likely the 10 ms CPU limit. Lower SCAN_MAX_MASJIDS in src/lib/scan.ts.`
  - `Error: Webhook #3 (qiyam) dropped after 6 failed attempts. Last error: HTTP 500. It restarts on the next change.`
  - `Warning: 12 duplicate pairs wait for review (GET /admin/duplicates).`
  - `Warning: No writes from jejak_masjid in the last 72 h (last write 4 d ago).`

## 7. Page

Phone first: one column, `<meta name="viewport" content="width=device-width, initial-scale=1">`, tables inside a horizontally scrolling wrapper, `font-variant-numeric: tabular-nums`, no fixed widths, system fonts. Keep the CSS under about 3 KB; a dark scheme via `prefers-color-scheme` is optional. Emit `<!DOCTYPE html>`, `<html lang="en">`, `<meta name="robots" content="noindex, nofollow">`. No auto-refresh: each recompute costs D1 reads.

Sections, in this order:

1. **Header.** `Masjid Sentral admin (read-only)`, the generation time (UTC), and links: Refresh (`/`), Sign out (`/cdn-cgi/access/logout`), and anchors to each section.
2. **Alerts** (§6).
3. **Totals** (snapshot; label it `as of HH:MM UTC`):
   - Masjids by status: active, merged, deleted, total.
   - Active masjids by type.
   - Active masjids by country, each country with its states (only states that have one or more active masjids; names from T6) inside `<details>`.
   - Programmes by status.
   - **Apps** table, one row per app. Rows: the union of apps in T2, `origin_app` values in T4, `app_id` of active keys with the `write` scope, and the watched apps. Columns: active masjids linked (count and % of active), masjids created 24 h / 7 d, masjid updates 24 h / 7 d, masjid deletes and merges 7 d, programme changes 7 d, last write, active keys. Under it: `Linked to 2+ apps: n · No app link: n`, and the line `Only what reached Sentral. Masjids an app never sent (for example JM's failed: unmapped_state) are only in that app's own data.`
4. **Change feed** (live): `latest_seq`, then the last 25 changes: seq, time, app, entity, op, entity id, masjid id with its current name (or the programme title), version, changed fields. No actor.
5. **Duplicate scan** (live): state (`OK`, `Running since …`, `Failed`, `Stalled`, `Never run`), last run (time, scanned, queued), consecutive failures, cursor (`updated_at`, `id`), skipped ids (first 20, then `+n more`), backlog from the snapshot (`n masjids, about ceil(n / SCAN_MAX_MASJIDS) hourly runs`, as of …), and `SCAN_MAX_MASJIDS`. Then the **duplicate queue**: the pending count and the newest 10 pending pairs (pair id, score with 2 decimals, distance in m, created, and for each side: id, name, type, status, linked apps), with the text `Review with GET /admin/duplicates`.
6. **Webhooks** (live): id, app, key id, host, subscription active, key status, delivery status, `latest_seq`, attempts, next attempt, last error, updated. None registered: `No webhooks registered. Apps rely on their scheduled pull of /changes.`
7. **API keys** (live): id, `app_id`, scopes, status (`active`, `inactive`, `revoked <time>`), created. Under it: `Last use is not tracked.`
8. **Footer:** `This load: Q D1 queries, R rows read.` · `Totals as of … (cached up to T s)` with a link `Recompute now (reads about N rows)` (N = the snapshot's `rows_read`) · `Watching: jejak_masjid (quiet after 72 h)`.

Stable hooks for tests: `data-section="…"` on each section and `id`s on the key numbers (`latest-seq`, `n-active`, `n-merged`, `n-deleted`, `n-pending`, `n-no-link`).

## 8. Budgets

- CPU: aim for under 5 ms per load (the limit is 10 ms). Caps (constants in `data.ts`): 25 changes, 10 pairs, 20 webhooks, 20 keys, 20 skipped ids shown; at most 59 state rows. JWT verification is one RSA verify plus a JWK import.
- D1: live sections read hundreds of rows; a snapshot recompute is sized in §5.4. At most 6 D1 calls per load.
- Subrequests: one JWKS fetch per hour per isolate, plus key-rotation refetches.

## 9. Config

`api/wrangler.jsonc`:

```jsonc
"routes": [
  { "pattern": "api.masjidsentral.com", "custom_domain": true },
  // Admin dashboard (SPEC_admin-dashboard.md): behind Cloudflare Access; the Worker also verifies the Access JWT.
  { "pattern": "admin.masjidsentral.com", "custom_domain": true }
],
"vars": {
  "IMAGES_ACCOUNT_ID": "PENDING",
  "IMAGES_DELIVERY_URL": "https://imagedelivery.net/PENDING",
  // Admin dashboard. Empty DASHBOARD_HOST = dashboard off.
  "DASHBOARD_HOST": "admin.masjidsentral.com",
  "ACCESS_TEAM_DOMAIN": "PENDING",   // https://<team>.cloudflareaccess.com (owner fills in)
  "ACCESS_AUD": "PENDING",           // the Access application's AUD tag (owner fills in)
  "DASHBOARD_WATCH_APPS": "jejak_masjid",
  "DASHBOARD_QUIET_HOURS": "72",
  "DASHBOARD_TOTALS_TTL_S": "900"
}
```

- Secret (owner only, never in the repo): `DASHBOARD_ALLOWED_EMAILS`, a comma list of emails.
- `DASHBOARD_WATCH_APPS`: comma list; keep entries matching `^[a-z][a-z0-9_]{1,63}$`, drop the rest.
- `DASHBOARD_QUIET_HOURS`: integer 1–168 (T4 covers 7 days), else 72.
- `DASHBOARD_TOTALS_TTL_S`: integer 0–3600, else 900.
- With the placeholders, a deployed dashboard answers `503` until the owner fills them in (§12). That is intended.

## 10. Tests

Most tests use the factory with injected parts: `createDashboardApp({ verifier, snapshotCache, now, loaders? })` and `createAccessVerifier({ fetchJwks, now })`, called as `testApp.request(url, init, envWithConfig, ctx)` where `envWithConfig` is the test `env` plus the config values. Tests through `SELF.fetch` use the real export with the committed placeholders: use them only for fail-closed and dispatch checks. Data written by earlier tests in a file may still be there, so compute expected numbers with your own SQL or compare before and after.

`tests/dashboard-helpers.ts`: generate an RSA key pair (`crypto.subtle.generateKey`, RSASSA-PKCS1-v1_5, SHA-256, 2048 bits); export the private key as a JWK, add `kid` (WebCrypto already sets `alg: "RS256"`), and sign with `Jwt.sign(payload, privateJwk)` (Hono then puts `alg` and `kid` in the header). The JWKS stub serves the **public** key exported as a JWK with the same `kid` and `alg`. A `token(overrides)` helper whose default payload looks like an Access token: `iss` = the team domain, `aud: [AUD]` (an array, as Access sends it), `email`, `sub`, `iat`, `nbf`, `exp` = now + 1 h. And the config values: `ACCESS_TEAM_DOMAIN: 'https://test.cloudflareaccess.com'`, a 64-character hex AUD, `DASHBOARD_ALLOWED_EMAILS: 'owner@example.com'`.

Auth fails closed (`dashboard-auth.test.ts`):

1. Real export, `GET https://admin.masjidsentral.com/`: `503` (placeholders), no data in the body, the §4 headers present.
2. No token: `401`. Empty token: `401`. A 9,000-character token: `401`.
3. Garbage, two-part and bad-base64 tokens: `401`.
4. A token signed by a key that is not in the JWKS: `401`, and the JWKS was fetched again at most once.
5. Wrong `aud`, wrong `iss`, `exp` 120 s in the past, no `exp`, `nbf` 300 s in the future: each `401`.
6. An `HS256` token, and an `alg: none` token: each `401`.
7. Valid token with an email not on the list: `403`. No email claim: `403`. Allowed email in a different case: `200`.
8. JWKS fetch throws with nothing cached: `503`. Keys cached 2 h ago (inject `now`) and the refetch throws: `200` (stale keys are used up to 24 h). Cached 25 h ago and the refetch throws: `503`.
9. Key rotation: 61 s after the first fetch (inject `now`), a token with a new `kid` causes one refetch, then `200`. Within 60 s of the last fetch, a new `kid` causes no fetch and gives `401`.
10. Config: no allowlist, a bad team domain, `ACCESS_AUD = 'PENDING'`: each `503`.
11. An API key alone (`Authorization: Bearer <admin key>`) on the dashboard host: `401`.
12. Every response in 1–11 carries `Cache-Control: no-store`, the CSP with `frame-ancestors 'none'` and `X-Frame-Options: DENY`. An unknown path with a valid token: `404` with the same headers.

Dispatch, API unchanged (`dashboard-auth.test.ts`):

13. `GET http://example.com/dashboard` and `GET https://api.masjidsentral.com/dashboard`: `401` JSON with `code: unauthorized` (the API app). `GET https://api.masjidsentral.com/states` with a read key: `200` JSON with no `Content-Security-Policy` header.
14. `GET https://admin.masjidsentral.com/states` with a read key: not the API (`503` with the committed vars).
15. `isDashboardRequest`: empty `DASHBOARD_HOST`, `api.masjidsentral.com`, another host: false. Matching host: true.
16. `app.routes` has no dashboard route. The existing `tests/openapi.test.ts` passes untouched.

Page (`dashboard-page.test.ts`), with a valid token and `snapshotCache: null` unless stated:

17. Seed through the API helpers in `tests/helpers.ts` (`writeHeaders()` adds the required `X-Sentral-Actor`): masjids from the JM and Qiyam keys, one linked to both (`PUT /masjids/:id/external-ids/qiyam` with the Qiyam key; an app can only link its own `app_id`), one deleted (`DELETE /masjids/:id`), one merged (`POST /admin/masjids/:id/merge` with `{ into, reason }`), a programme; a webhook subscription (`POST /admin/webhooks` with the id of the `webhook` test key, which has the `webhook` scope) plus delivery rows by SQL; pending duplicate pairs by SQL (`masjid_a < masjid_b`, one row per pair: CHECK and UNIQUE in migration 005); and `scan_state` values by SQL. The page shows the right `latest_seq`, status totals, per-app link counts, pending count, keys (id, app, scopes) and webhook state.
18. Caps: with 60 or more changes the feed has exactly 25 rows. With 25 or more pending pairs the list has 10 rows and the count shows the full number.
19. Nothing secret or personal in the HTML: no `api_keys.key_hash` value, no key `name`, not the webhook secret, not the webhook URL's path or query (register `https://hooks.example/x?token=SECRETX`), not a distinctive `X-Sentral-Actor` used for one seeding write (e.g. `actor-must-not-leak`), not the merge `reason` (e.g. `reason-must-not-leak`, stored in `admin_note`), not the JWT, not the allowed email.
20. Escaping: a masjid named `<script>alert(1)</script>` appears escaped, and the page contains no `<script` at all.
21. One `<style>` element whose nonce equals the nonce in the CSP header; the viewport and robots meta tags are present.
22. Snapshot cache with an in-memory fake and TTL 900: the second load reuses the totals (create a masjid between loads: the feed shows it, the totals do not); `?fresh=1` recomputes when the cached snapshot is older than 60 s and is ignored when it is younger; TTL 0 never caches; a cache that throws still gives a full page.
23. A loader that throws gives a `200` page with an `Error:` banner for that section, and the other sections render.
24. Every SQL constant in `data.ts` either has a `LIMIT`, is an aggregate (`COUNT`, `MAX` or `GROUP BY`), or reads one row by primary key (`scan_state WHERE id = 1`).

Warnings (`dashboard-warnings.test.ts`, pure function, fixed `now`): one test per rule in §6, including: running for 5 min with `consecutive_failures = 1` gives no scan banner; stalled and failed never show together; a watched app that wrote 1 h ago gives no `app_quiet`; an app seen only in the live feed counts as a recent write.

Done means: `npx vitest run` all green with no existing test file changed, `npx tsc --noEmit` clean.

## 11. Workflow and hard rules

- No GSD. Branch `feat/admin-dashboard` from `main` in `api/`. Commit per step:
  - A1: `config.ts`, `access.ts`, dispatch in `src/index.ts`, headers, auth middleware with a placeholder page, `wrangler.jsonc` + `cf-typegen`, and tests 1–16.
  - A2: `data.ts`, `warnings.ts`, `view.tsx`, the `scan.ts` export, and tests 17–24 plus the warnings tests.
  - A3: docs and `PROGRESS_admin-dashboard.md`.
  Messages like `feat(dashboard): …`, `test(dashboard): …`, `docs(dashboard): …`. Do not merge or push. An Opus review follows, the orchestrator merges to `main`, and the owner deploys.
- Never `--remote`, never `wrangler deploy`, never apply a migration. `pnpm run cf-typegen` is local and fine. If its diff of `worker-configuration.d.ts` goes beyond the env interface (a different installed workerd), say so in PROGRESS.
- No personal data in logs or HTML. No secrets, hashes or tokens in HTML.
- Do not touch `../web/`, `../masjid-sentral/`, `../masjidsentral-db-schema/` or any JM repo.
- `api/CLAUDE.md`: under Layout add `src/dashboard/*: the read-only admin dashboard, its own Hono app on DASHBOARD_HOST behind Cloudflare Access (SPEC_admin-dashboard.md)`. Under Hard rules add `The dashboard is never mounted on app and never accepts API keys; PUBLIC_PATHS stays / and /openapi.json.`
- `PROGRESS_admin-dashboard.md`: what was built, commits, interpretations, test count, rows read for one local page load (live and with a recompute), and the owner steps of §12.

## 12. Owner setup after the merge (D1 a, D2 a)

1. **Zero Trust** on the Sentral account `7e72c27f3de3f130ec221a937ac22557` (not JM's). First time: pick a team name (team domain `https://<team>.cloudflareaccess.com`) and the Free plan.
2. **Login method.** The default Cloudflare login (your Cloudflare account and its 2FA), or add One-time PIN: Zero Trust → Integrations → Identity providers → Add new identity provider → One-time PIN.
3. **Access application.** Zero Trust → Access controls → Applications → Create new application → Self-hosted → Add public hostname: subdomain `admin`, domain `masjidsentral.com`, path **empty** (the whole host). Policy `Owner`: action Allow, Include → Emails → your email. Session duration 24 h or shorter. Optional: cookie settings HttpOnly, SameSite Strict, binding cookie. Create, then copy the Application Audience (AUD) tag (Additional settings). Menu labels may differ slightly.
   - **Do not** use the Worker's own "Protect this Worker behind Access" switch. It covers every domain of the Worker, including `api.masjidsentral.com`, and would lock out JM and Qiyam.
   - **Do not** create any Access application on `api.masjidsentral.com`.
4. Put the team domain and the AUD tag into `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `api/wrangler.jsonc` (commit on `main`, or ask the orchestrator). They are not secrets.
5. `npx wrangler secret put DASHBOARD_ALLOWED_EMAILS`: the same email(s) as the policy, comma-separated.
6. DNS: make sure the `masjidsentral.com` zone has no record named `admin`. The deploy creates it for the custom domain.
7. Deploy as usual (Sentral token; `npx wrangler whoami` first; `npx wrangler deploy`).
8. Check:
   - A private browser window → `https://admin.masjidsentral.com/` → the Access login → the dashboard.
   - `curl -sI https://admin.masjidsentral.com/` → a redirect to `<team>.cloudflareaccess.com` (Access answers; the Worker is never reached).
   - `curl -s https://api.masjidsentral.com/changes/latest` → 401 JSON without a key, 200 with the JM key (API unchanged).
   - Workers → `api` → Metrics: CPU time stays well under 10 ms and there are no "Exceeded CPU" (error 1102) failures. If there are, lower the list caps.
9. Turn it off: set `DASHBOARD_HOST` to `""` and redeploy (the API is unaffected), or remove the `admin` custom domain.

## 13. Out of scope

- Any write action (merge, dismiss, revert, key or webhook management). See §14.
- JM-side state: JM's outbox, masjids JM never sent (JM marks masjids outside MY/SG/BN/ID as `failed: unmapped_state` in its own D1, on another Cloudflare account). Sentral cannot see them; that needs JM's own ops view.
- Qiyam's link job itself.
- The `web/` portal and the `masjid-sentral/` Next.js app (never touch them).
- Any change to the public API, `openapi.json` or the contract.
- Per-key "last used": not tracked. It would need a migration (`api_keys.last_used_at`) and a throttled write in `authMiddleware`.
- Account-wide D1 usage (rows read and written today): needs Cloudflare's GraphQL analytics API and an API token in the Worker. Not in this version.
- Notifications (email or push), auto-refresh, charts and history.

## 14. Later: actions (design notes only, build nothing)

- Put action routes (POST only) in their own module on the dashboard app. Each needs: an `Origin` equal to the dashboard origin, a per-form CSRF token, a server-generated `Idempotency-Key`, and an actor of the form `dashboard:<hash of the Access sub>` (never the email).
- Call `src/lib/admin.ts` and the write pipeline directly. No HTTP call to the API, no API key in the Worker.
- Then change the CSP to `form-action 'self'` and set the Access cookie to SameSite Strict.

## Appendix A: D1 option (b), password and session cookie

Build this instead of §3 only if the owner picks (b).

- Secrets: `DASHBOARD_PASSWORD` (at least 32 characters; `openssl rand -base64 33`) and `DASHBOARD_SESSION_KEY` (`openssl rand -base64 32`). Missing or short: `503`.
- Binding in `wrangler.jsonc` `ratelimits`: `{ "name": "DASHBOARD_LOGIN_LIMITER", "namespace_id": "1002", "simple": { "limit": 5, "period": 60 } }`.
- Routes: `GET /login` (a form with one password field), `POST /login`, `POST /logout`, `GET /` (needs a session; otherwise `303` to `/login`).
- POSTs: the `Origin` header must equal `https://<DASHBOARD_HOST>` (else `403`). Rate-limit `POST /login` per client with the key `login:<CF-Connecting-IP>` before checking the password (`429` when over). Never log the IP.
- Password check: `crypto.subtle.timingSafeEqual` on SHA-256 of the input and of the secret. No PBKDF2 or scrypt: a slow hash would break the 10 ms CPU limit, and a random secret of 32+ characters does not need one.
- Session cookie `__Host-sentral_dash` = `v1.<exp unix>.<16 random bytes, base64url>.<HMAC-SHA256(key, "v1.<exp>.<nonce>"), base64url>`, with `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200`. Verify with `crypto.subtle.verify`; reject when expired. No server-side session store. Logout clears the cookie; rotating `DASHBOARD_SESSION_KEY` logs everyone out.
- CSP on the login page: `form-action 'self'`.
- Tests instead of 2–11: no cookie → `303` to `/login`, no data; wrong password → `401` and no cookie; the 6th attempt in a minute → `429` (stub limiter); right password → a cookie with exactly those attributes; tampered or expired cookie → login; POST without or with a foreign `Origin` → `403`; logout clears the cookie.
- Trade-offs against (a): a login page open to the internet, no MFA, our own session code to maintain, and a password to keep safe.

## Appendix B: D2 option (b), `/dashboard` on the API host

Build this instead of the host dispatch only if the owner picks (b).

- Dispatch when `pathname === '/dashboard'` or `pathname.startsWith('/dashboard/')`; mount the dashboard app with `basePath('/dashboard')`. Everything else, including `/dashboardx`, goes to the API app (test it). Replace `DASHBOARD_HOST` with `DASHBOARD_PATH = "/dashboard"` (empty = off); no new custom domain.
- Access application: hostname `api.masjidsentral.com` with path `dashboard`. Check in the Access app that both `/dashboard` and `/dashboard/…` are covered (a trailing `/*` alone does not cover `/dashboard` itself).
- Risk: an Access application on the API hostname with an empty or wrong path puts a login page in front of every API call, and JM and Qiyam break. The in-Worker check cannot prevent that; only careful setup can.
- Snapshot cache key: `https://api.masjidsentral.com/dashboard/__snapshot/v1`. Page links are relative to `/dashboard`. Sign out stays `/cdn-cgi/access/logout`.
