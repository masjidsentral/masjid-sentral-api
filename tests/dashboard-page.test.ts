// The dashboard page (SPEC_admin-dashboard.md §10 tests 17-24). Data is seeded through the API and by SQL.
import { describe, it, expect, beforeAll } from 'vitest'
import { env } from 'cloudflare:test'
import { createDashboardApp } from '../src/dashboard'
import { createAccessVerifier } from '../src/dashboard/access'
import { SQL, type Loaders, type Snapshot, type SnapshotCache } from '../src/dashboard/data'
import { CONFIG, HOST, KID, OWNER_EMAIL, jwksStub, makeKey, signToken, type TestKey } from './dashboard-helpers'
import { KEYS, api, createMasjid, sha256Hex, spot, type MasjidJson } from './helpers'

const URL_ROOT = `https://${HOST}/`
let key: TestKey
let token: string
let clock = { t: Date.now() }

const stub = () => jwksStub([key])
const verifier = () => createAccessVerifier({ fetchJwks: stub().fetch, now: () => new Date(clock.t) })

interface Opts { cache?: SnapshotCache | null; config?: Record<string, string>; loaders?: Partial<Loaders> }

/** Render the page. A fresh app per call keeps tests independent; the DB is shared inside this file. */
async function page(path = '/', opts: Opts = {}): Promise<{ res: Response; html: string }> {
  const dash = createDashboardApp({
    verifier: verifier(),
    snapshotCache: opts.cache === undefined ? null : opts.cache,
    now: () => new Date(clock.t),
    loaders: opts.loaders,
  })
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p) }, passThroughException() {}, props: {} } as unknown as ExecutionContext
  const res = await dash.request(`${URL_ROOT.slice(0, -1)}${path}`, { headers: { 'Cf-Access-Jwt-Assertion': token } }, { ...env, ...CONFIG, ...(opts.config ?? {}) }, ctx)
  await Promise.all(pending)
  return { res, html: await res.text() }
}

const section = (html: string, name: string) => {
  const start = html.indexOf(`data-section="${name}"`)
  expect(start).toBeGreaterThan(-1)
  const end = html.indexOf('</section>', start)
  return html.slice(start, end)
}
const idText = (html: string, id: string) => new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(html)?.[1]
const num = (html: string, id: string) => Number((idText(html, id) ?? 'NaN').replace(/,/g, ''))
/** The cell texts of every body row of the first table in an HTML slice. */
const tableCells = (html: string): string[][] =>
  html.split('<tr>').slice(2).map(r => [...r.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map(m => m[1]))
const rowsIn = (html: string, name: string) => (section(html, name).match(/<tr>/g) ?? []).length - 1 // minus the header row

async function one<T>(sql: string, ...binds: unknown[]): Promise<T> {
  return (await env.DB.prepare(sql).bind(...binds).first<T>())!
}

const SECRET_URL = 'https://hooks.example/x?token=SECRETX'
const names = { jm: 'Masjid Dash JM', qiyam: 'Masjid Dash Qiyam', both: 'Masjid Dash Both', gone: 'Masjid Dash Gone', loser: 'Masjid Dash Loser', winner: 'Masjid Dash Winner' }
let ids: Record<keyof typeof names, MasjidJson>
let webhookSecret = ''
let webhookKeyId = 0
let webhookId = 0

/** Later API writes would make the dispatcher try to reach hooks.example; switch the subscription off first. */
async function quietWebhook() {
  await env.DB.prepare('UPDATE webhook_subscriptions SET active = 0').run()
}

/** Any later write makes the dispatcher touch the delivery row, so tests that need this state set it just before rendering. */
async function setDelivery() {
  await env.DB
    .prepare("INSERT OR REPLACE INTO webhook_deliveries (subscription_id, latest_seq, attempts, next_attempt_at, status, last_error, updated_at) VALUES (?, 5, 6, '2026-01-01T00:00:00Z', 'dropped', ?, '2026-01-01T00:00:00Z')")
    .bind(webhookId, `HTTP 500 from ${SECRET_URL}`)
    .run()
}

beforeAll(async () => {
  key = await makeKey(KID)
  token = await signToken(key, {}, clock.t)

  const mk = async (n: number, name: string, app: 'jm' | 'qiyam', extra: Record<string, unknown> = {}) =>
    createMasjid({ ...spot(40 + n), name, ...extra }, app === 'jm' ? KEYS.jm.token : KEYS.qiyam.token)
  ids = {
    jm: await mk(1, names.jm, 'jm'),
    qiyam: await mk(2, names.qiyam, 'qiyam'),
    both: await mk(3, names.both, 'jm'),
    gone: await mk(4, names.gone, 'jm'),
    loser: await mk(5, names.loser, 'jm'),
    winner: await mk(6, names.winner, 'jm'),
  }
  // one masjid linked to both apps (an app links only its own app_id)
  expect((await api('PUT', `/masjids/${ids.both.id}/external-ids/jejak_masjid`, { body: { external_id: 'jm_dash_both' } })).status).toBeLessThan(300)
  expect((await api('PUT', `/masjids/${ids.both.id}/external-ids/qiyam`, { token: KEYS.qiyam.token, body: { external_id: 'q_dash_both' } })).status).toBeLessThan(300)
  // deleted (with a distinctive actor), merged (with a distinctive reason)
  expect((await api('DELETE', `/masjids/${ids.gone.id}`, { ifMatch: ids.gone.version, actor: 'actor-must-not-leak' })).status).toBeLessThan(300)
  const merge = await api('POST', `/admin/masjids/${ids.loser.id}/merge`, { token: KEYS.admin.token, body: { into: ids.winner.id, reason: 'reason-must-not-leak' } })
  expect(merge.status).toBeLessThan(300)
  // a programme
  const start = new Date(Date.now() + 3 * 86400_000)
  start.setUTCHours(12, 0, 0, 0)
  expect((await api('POST', `/masjids/${ids.jm.id}/events`, { body: { title: 'Kuliah Dashboard', start_at: start.toISOString().replace('.000Z', 'Z') } })).status).toBe(201)

  // pending duplicate pairs by SQL: 28 pairs from 8 masjids (masjid_a < masjid_b)
  const extra: MasjidJson[] = [await mk(7, 'Masjid Dash Seven', 'jm'), await mk(8, 'Masjid Dash Eight', 'jm')]
  const all = [...Object.values(ids), ...extra].map(m => m.id).sort((a, b) => a - b)
  const stmts = []
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    stmts.push(env.DB.prepare('INSERT INTO duplicate_candidates (masjid_a, masjid_b, score, distance_m) VALUES (?, ?, 0.91, 40)').bind(all[i], all[j]))
  }
  await env.DB.batch(stmts)

  // scan state: a healthy finished run
  await env.DB
    .prepare("UPDATE scan_state SET last_run_at = ?, last_run_scanned = 7, last_run_queued = 2, last_error = NULL, consecutive_failures = 0 WHERE id = 1")
    .bind(new Date(clock.t - 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z'))
    .run()

  // a webhook (registered through the API) and its delivery row (by SQL)
  webhookKeyId = (await one<{ id: number }>("SELECT id FROM api_keys WHERE name = 'test-webhook'")).id
  const reg = await api('POST', '/admin/webhooks', { token: KEYS.admin.token, body: { api_key_id: webhookKeyId, url: SECRET_URL } })
  expect(reg.status).toBe(201)
  const regBody = (await reg.json()) as { id: number; secret: string }
  webhookSecret = regBody.secret
  webhookId = regBody.id
  await setDelivery()
})

describe('dashboard page', () => {
  it('17. shows the seeded state: latest_seq, status totals, link counts, pending, keys, webhook', async () => {
    await setDelivery()
    const { res, html } = await page()
    expect(res.status).toBe(200)

    const latest = (await one<{ s: number }>('SELECT MAX(seq) AS s FROM changes')).s
    expect(num(html, 'latest-seq')).toBe(latest)

    const count = async (status: string) => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM masjids WHERE status = ?', status)).n
    expect(num(html, 'n-active')).toBe(await count('active'))
    expect(num(html, 'n-merged')).toBe(await count('merged'))
    expect(num(html, 'n-deleted')).toBe(await count('deleted'))
    expect(num(html, 'n-merged')).toBeGreaterThanOrEqual(1)
    expect(num(html, 'n-deleted')).toBeGreaterThanOrEqual(1)

    const noLink = (await one<{ n: number }>("SELECT COUNT(*) AS n FROM masjids m WHERE m.status = 'active' AND NOT EXISTS (SELECT 1 FROM masjid_external_ids e WHERE e.masjid_id = m.id)")).n
    expect(num(html, 'n-no-link')).toBe(noLink)
    const multi = (await one<{ n: number }>("SELECT COUNT(*) AS n FROM masjids m WHERE m.status = 'active' AND (SELECT COUNT(DISTINCT app_id) FROM masjid_external_ids e WHERE e.masjid_id = m.id) >= 2")).n
    expect(num(html, 'n-multi')).toBe(multi)
    expect(multi).toBeGreaterThanOrEqual(1)

    const pending = (await one<{ n: number }>("SELECT COUNT(*) AS n FROM duplicate_candidates WHERE status = 'pending'")).n
    expect(num(html, 'n-pending')).toBe(pending)
    expect(pending).toBe(28)

    // keys: id, app and scopes; webhook: host, app, delivery state
    const keys = section(html, 'keys')
    for (const k of Object.values(KEYS)) expect(keys).toContain(k.scopes)
    expect(keys).toContain('sentral_admin')
    expect(keys).toContain('Last use is not tracked.')
    const hooks = section(html, 'webhooks')
    expect(hooks).toContain('hooks.example')
    expect(hooks).toContain('dropped')
    expect(section(html, 'alerts')).toContain('Error: Webhook #')
    expect(section(html, 'alerts')).toContain('duplicate pairs wait for review')

    // keys: every key's id, app_id and scopes match the table
    const dbKeys = (await env.DB.prepare('SELECT id, app_id, scopes FROM api_keys ORDER BY id DESC').all<{ id: number; app_id: string | null; scopes: string }>()).results
    expect(dbKeys.length).toBeGreaterThanOrEqual(5)
    expect(dbKeys.length).toBeLessThanOrEqual(20)
    const keyCells = tableCells(keys)
    expect(keyCells.map(c => [Number(c[0]), c[1], c[2]])).toEqual(dbKeys.map(k => [k.id, k.app_id ?? '-', k.scopes]))

    // the apps table: per-app link counts and creates in 24 h / 7 d match SQL
    const totals = section(html, 'totals')
    expect(totals).toContain('Linked to 2+ apps')
    const appsTable = totals.slice(totals.indexOf('<table id="apps"'))
    const rowsByApp = new Map(tableCells(appsTable).map(c => [c[0], c]))
    const since24h = new Date(clock.t - 24 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const since7d = new Date(clock.t - 7 * 24 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    for (const app of ['jejak_masjid', 'qiyam']) {
      const cells = rowsByApp.get(app)
      expect(cells, app).toBeDefined()
      const linked = (await one<{ n: number }>("SELECT COUNT(DISTINCT m.id) AS n FROM masjids m JOIN masjid_external_ids e ON e.masjid_id = m.id WHERE m.status = 'active' AND e.app_id = ?", app)).n
      const created = async (since: string) => (await one<{ n: number }>("SELECT COUNT(*) AS n FROM changes WHERE origin_app = ? AND entity = 'masjid' AND op = 'create' AND occurred_at >= ?", app, since)).n
      expect(linked, app).toBeGreaterThanOrEqual(1)
      expect(Number(cells![1].replace(/,/g, '')), `${app} linked`).toBe(linked)
      expect(Number(cells![3].replace(/,/g, '')), `${app} created 24h`).toBe(await created(since24h))
      expect(Number(cells![4].replace(/,/g, '')), `${app} created 7d`).toBe(await created(since7d))
      expect(await created(since7d), app).toBeGreaterThanOrEqual(1)
    }

    // the footer shows the cost
    expect(num(html, 'load-queries')).toBe(6)
    expect(num(html, 'load-rows')).toBeGreaterThan(0)
    expect(html).toContain('Watching: jejak_masjid (quiet after 72 h)')
  })

  it('18. caps: 25 feed rows and 10 pairs, with the full pending count', async () => {
    const stmts = []
    for (let i = 0; i < 60; i++) {
      stmts.push(env.DB.prepare("INSERT INTO changes (entity, entity_id, masjid_id, op, version, origin_app, actor, changed_fields, after_json, occurred_at) VALUES ('masjid', ?, ?, 'update', 2, 'jejak_masjid', 'a', '[\"name\"]', '{}', ?)").bind(ids.jm.id, ids.jm.id, new Date(clock.t - i * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')))
    }
    await env.DB.batch(stmts)
    const { html } = await page()
    const changes = (await one<{ n: number }>('SELECT COUNT(*) AS n FROM changes')).n
    expect(changes).toBeGreaterThanOrEqual(60)
    expect(rowsIn(html, 'feed')).toBe(25)
    expect(rowsIn(html, 'scan')).toBe(10)
    expect(num(html, 'n-pending')).toBe(28)
  })

  it('19. no secret or personal data in the HTML', async () => {
    // Test 18 pushed the early delete and merge out of the 25-row feed, so tag fresh ones right before rendering.
    await quietWebhook()
    const gone = await createMasjid({ ...spot(62), name: 'Masjid Dash Gone Two' })
    const loser = await createMasjid({ ...spot(63), name: 'Masjid Dash Loser Two' })
    const winner = await createMasjid({ ...spot(64), name: 'Masjid Dash Winner Two' })
    const del = await api('DELETE', `/masjids/${gone.id}`, { ifMatch: gone.version, actor: 'actor-must-not-leak' })
    expect(del.status).toBeLessThan(300)
    const mrg = await api('POST', `/admin/masjids/${loser.id}/merge`, { token: KEYS.admin.token, body: { into: winner.id, reason: 'reason-must-not-leak' } })
    expect(mrg.status).toBeLessThan(300)
    await setDelivery()
    const { html } = await page()
    // both tagged changes are on the page, so the absence checks below can fail
    const feed = section(html, 'feed')
    const feedRow = (entityId: number, op: string) =>
      tableCells(feed).some(c => c[3] === 'masjid' && c[4] === op && Number(c[5]) === entityId)
    expect(feedRow(gone.id, 'delete')).toBe(true)
    expect(feedRow(loser.id, 'merge')).toBe(true)
    expect(section(html, 'webhooks')).toContain('HTTP 500 from hooks.example')
    for (const bad of [
      'SECRETX', '/x?token', webhookSecret, 'actor-must-not-leak', 'reason-must-not-leak', token, OWNER_EMAIL,
      ...(await Promise.all(Object.values(KEYS).map(k => sha256Hex(k.token)))),
      ...Object.values(KEYS).map(k => k.token),
      'test-read', 'test-jm', 'test-webhook', 'test-admin',
    ]) {
      expect(html, `leaked: ${bad.slice(0, 12)}`).not.toContain(bad)
    }
    expect(webhookSecret.length).toBeGreaterThan(10)
  })

  it('20. escapes data: no <script at all', async () => {
    await quietWebhook()
    await createMasjid({ ...spot(60), name: '<script>alert(1)</script>' })
    const { html } = await page()
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<script')
  })

  it('21. one style element whose nonce is the CSP nonce; viewport and robots meta', async () => {
    const { res, html } = await page()
    const styles = html.match(/<style[^>]*>/g) ?? []
    expect(styles).toHaveLength(1)
    const nonce = /nonce="([^"]+)"/.exec(styles[0])![1]
    expect(res.headers.get('Content-Security-Policy')).toContain(`style-src 'nonce-${nonce}'`)
    expect(html).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1"\s*\/?>/)
    expect(html).toMatch(/<meta name="robots" content="noindex, nofollow"\s*\/?>/)
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).not.toMatch(/\son[a-z]+=/)
    expect(html).not.toMatch(/(src|href)="https?:/)
  })

  it('22. snapshot cache: reuse, ?fresh=1 rule, TTL 0, a throwing cache', async () => {
    await quietWebhook()
    const store = { snap: null as unknown, gets: 0, puts: 0 }
    const cache: SnapshotCache = {
      get: async () => { store.gets++; return store.snap },
      put: async (s: Snapshot) => { store.puts++; store.snap = JSON.parse(JSON.stringify(s)) },
    }
    const base = clock.t
    const first = await page('/', { cache })
    expect(store.puts).toBe(1)
    const active1 = num(first.html, 'n-active')
    const seq1 = num(first.html, 'latest-seq')

    await createMasjid({ ...spot(61), name: 'Masjid Dash Late' })
    clock.t = base + 10_000
    const second = await page('/', { cache })
    expect(store.puts).toBe(1) // reused
    expect(num(second.html, 'n-active')).toBe(active1) // totals from the cache
    expect(num(second.html, 'latest-seq')).toBeGreaterThan(seq1) // the feed is live
    expect(num(second.html, 'load-queries')).toBe(5)

    const tooSoon = await page('/?fresh=1', { cache })
    expect(store.puts).toBe(1) // ignored: the snapshot is 10 s old
    expect(num(tooSoon.html, 'n-active')).toBe(active1)

    clock.t = base + 120_000
    const fresh = await page('/?fresh=1', { cache })
    expect(store.puts).toBe(2)
    expect(num(fresh.html, 'n-active')).toBe(active1 + 1)
    expect(num(fresh.html, 'load-queries')).toBe(6)

    // the same age without ?fresh=1 is still served from the cache
    const getsBefore = store.gets
    await page('/', { cache })
    expect(store.gets).toBe(getsBefore + 1)
    expect(store.puts).toBe(2)

    // TTL 0: the cache is neither read nor written
    const putsBefore = store.puts
    const none = await page('/', { cache, config: { DASHBOARD_TOTALS_TTL_S: '0' } })
    expect(none.res.status).toBe(200)
    expect(store.gets).toBe(getsBefore + 1)
    expect(store.puts).toBe(putsBefore)

    // a cache that throws still gives a full page
    const broken: SnapshotCache = { get: async () => { throw new Error('cache down') }, put: async () => { throw new Error('cache down') } }
    const { res, html } = await page('/', { cache: broken })
    expect(res.status).toBe(200)
    expect(num(html, 'n-active')).toBe(active1 + 1)
    expect(html).toContain('data-section="keys"')
  })

  it('23. a loader that throws gives a 200 page with an Error banner and the other sections', async () => {
    const { res, html } = await page('/', {
      loaders: { feed: async () => { throw new Error('feed boom') } },
    })
    expect(res.status).toBe(200)
    expect(section(html, 'alerts')).toContain('Error: Change feed could not be loaded')
    expect(section(html, 'feed')).toContain('Error: this section could not be loaded')
    expect(section(html, 'keys')).toContain('<table')
    expect(section(html, 'webhooks')).toContain('hooks.example')
    expect(num(html, 'n-active')).toBeGreaterThan(0)

    // a loader that throws synchronously (not a rejected promise) is caught the same way
    const sync = await page('/', { loaders: { keys: (() => { throw new Error('keys sync boom') }) as unknown as Loaders['keys'] } })
    expect(sync.res.status).toBe(200)
    expect(section(sync.html, 'keys')).toContain('Error: this section could not be loaded')
    expect(section(sync.html, 'alerts')).toContain('API keys could not be loaded')
    expect(section(sync.html, 'feed')).toContain('<table')
  })

  it('24. every SQL constant is bounded: LIMIT, an aggregate, or one row by primary key', () => {
    const entries = Object.entries(SQL)
    expect(entries.length).toBeGreaterThanOrEqual(14)
    for (const [name, sql] of entries) {
      expect(sql, name).toMatch(/\bLIMIT \d+|\bCOUNT\(|\bMAX\(|\bGROUP BY\b|\bWHERE id = 1\b/)
      expect(sql, name).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i)
      expect(sql, name).not.toMatch(/key_hash|secret|before_json|after_json|resolved_by|admin_note|\bactor\b|telephone|email/)
    }
  })
})
