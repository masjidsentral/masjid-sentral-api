// Dashboard data: the live loaders, the totals snapshot and its cache (SPEC_admin-dashboard.md §5).
// Read-only: every statement is a SELECT. Never selected: key hashes and names, webhook secrets, actors, admin notes,
// before/after JSON, resolved_by, contact fields. Webhook URLs leave this module as a host only.

import { isoNow } from '../lib/time'
import { hideUrls, hostOf, trunc } from './format'

// ─── Caps ────────────────────────────────────────────────────────────────────

export const FEED_LIMIT = 25
export const QUEUE_LIMIT = 10
export const WEBHOOK_LIMIT = 20
export const KEY_LIMIT = 20
export const SKIPPED_SHOWN = 20
/** `GET /?fresh=1` is ignored while the cached snapshot is younger than this. */
export const FRESH_MIN_AGE_S = 60

// ─── SQL (exported for the bounded-query test) ───────────────────────────────

export const SQL = {
  feedLatest: `SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM changes`,
  feedList: `SELECT c.seq, c.entity, c.entity_id, c.masjid_id, c.op, c.version, c.origin_app, c.changed_fields, c.occurred_at,
       m.name AS masjid_name, ev.title AS event_title
FROM changes c
LEFT JOIN masjids m ON m.id = c.masjid_id
LEFT JOIN masjid_events ev ON c.entity = 'event' AND ev.id = c.entity_id
ORDER BY c.seq DESC
LIMIT ${FEED_LIMIT}`,
  scan: `SELECT last_updated_at, last_id, last_run_at, last_run_scanned, last_run_queued, last_error, consecutive_failures, skipped_ids
FROM scan_state WHERE id = 1`,
  queueCount: `SELECT COUNT(*) AS pending FROM duplicate_candidates WHERE status = 'pending'`,
  queueList: `SELECT d.id, d.score, d.distance_m, d.created_at,
       d.masjid_a, a.name AS a_name, a.type_id AS a_type, a.status AS a_status,
       (SELECT group_concat(DISTINCT x.app_id) FROM masjid_external_ids x WHERE x.masjid_id = d.masjid_a) AS a_apps,
       d.masjid_b, b.name AS b_name, b.type_id AS b_type, b.status AS b_status,
       (SELECT group_concat(DISTINCT y.app_id) FROM masjid_external_ids y WHERE y.masjid_id = d.masjid_b) AS b_apps
FROM duplicate_candidates d INDEXED BY idx_duplicate_candidates_status
LEFT JOIN masjids a ON a.id = d.masjid_a
LEFT JOIN masjids b ON b.id = d.masjid_b
WHERE d.status = 'pending'
ORDER BY d.id DESC
LIMIT ${QUEUE_LIMIT}`,
  webhooks: `SELECT s.id, s.api_key_id, k.app_id, s.url, s.active, k.is_active AS key_active, k.revoked_at AS key_revoked_at,
       d.status AS delivery_status, d.latest_seq, d.attempts, d.next_attempt_at, d.last_error, d.updated_at
FROM webhook_subscriptions s
JOIN api_keys k ON k.id = s.api_key_id
LEFT JOIN webhook_deliveries d ON d.subscription_id = s.id
ORDER BY s.id
LIMIT ${WEBHOOK_LIMIT}`,
  keys: `SELECT id, app_id, scopes, is_active, revoked_at, created_at FROM api_keys ORDER BY id DESC LIMIT ${KEY_LIMIT}`,
  t1Masjids: `SELECT status, type_id, country_id, state_id, COUNT(*) AS n
FROM masjids
GROUP BY status, type_id, country_id, state_id`,
  t2Links: `SELECT napps, app_min, app_max, COUNT(*) AS n FROM (
  SELECT COUNT(DISTINCT e.app_id) AS napps, MIN(e.app_id) AS app_min, MAX(e.app_id) AS app_max
  FROM masjids m LEFT JOIN masjid_external_ids e ON e.masjid_id = m.id
  WHERE m.status = 'active'
  GROUP BY m.id
) GROUP BY napps, app_min, app_max`,
  t3Events: `SELECT status, COUNT(*) AS n FROM masjid_events GROUP BY status`,
  t4Activity: `SELECT origin_app, entity, op,
       SUM(CASE WHEN occurred_at >= ?1 THEN 1 ELSE 0 END) AS n_24h,
       COUNT(*) AS n_7d,
       MAX(occurred_at) AS last_at
FROM changes
WHERE occurred_at >= ?2
GROUP BY origin_app, entity, op`,
  t5Backlog: `SELECT COUNT(*) AS n
FROM scan_state s, masjids m INDEXED BY idx_masjids_updated_at
WHERE s.id = 1
  AND m.updated_at >= s.last_updated_at
  AND (m.updated_at > s.last_updated_at OR m.id > s.last_id)
  AND m.status = 'active'`,
  t6States: `SELECT id, name, country_id FROM states LIMIT 500`,
  t6Countries: `SELECT id, name FROM countries LIMIT 50`,
} as const

// ─── Types ───────────────────────────────────────────────────────────────────

export interface FeedRow {
  seq: number; entity: string; entity_id: number; masjid_id: number | null; op: string; version: number
  origin_app: string; changed_fields: string; occurred_at: string; masjid_name: string | null; event_title: string | null
}
export interface FeedData { latest_seq: number; rows: FeedRow[] }

export interface ScanData {
  last_updated_at: string; last_id: number; last_run_at: string | null; last_run_scanned: number; last_run_queued: number
  last_error: string | null; consecutive_failures: number; skipped_ids: number[]
}

export interface PairRow {
  id: number; score: number; distance_m: number; created_at: string
  masjid_a: number; a_name: string | null; a_type: string | null; a_status: string | null; a_apps: string | null
  masjid_b: number; b_name: string | null; b_type: string | null; b_status: string | null; b_apps: string | null
}
export interface QueueData { pending: number; rows: PairRow[] }

export interface WebhookRow {
  id: number; api_key_id: number; app_id: string | null; host: string; active: boolean; key_active: boolean; key_revoked_at: string | null
  delivery_status: 'pending' | 'delivered' | 'dropped' | null; latest_seq: number | null; attempts: number | null
  next_attempt_at: string | null; last_error: string | null; updated_at: string | null
}

export interface KeyRow { id: number; app_id: string | null; scopes: string; is_active: boolean; revoked_at: string | null; created_at: string }

export interface ActivityRow { origin_app: string; entity: string; op: string; n_24h: number; n_7d: number; last_at: string | null }

export interface Snapshot {
  v: 1
  computed_at: string
  rows_read: number
  groups: Array<{ status: string; type_id: string; country_id: string; state_id: string; n: number }>
  link_sets: Array<{ napps: number; app_min: string | null; app_max: string | null; n: number }>
  events: Array<{ status: string; n: number }>
  activity: ActivityRow[]
  scan_remaining: number
  states: Array<{ id: string; name: string; country_id: string }>
  countries: Array<{ id: string; name: string }>
}

/** One loader's result with its cost, for the footer. */
export interface LoadResult<T> { value: T; queries: number; rows_read: number }

export type Section<T> = { ok: true; value: T } | { ok: false; error: string }

export interface Loaders {
  feed(db: D1Database): Promise<LoadResult<FeedData>>
  scan(db: D1Database): Promise<LoadResult<ScanData | null>>
  queue(db: D1Database): Promise<LoadResult<QueueData>>
  webhooks(db: D1Database): Promise<LoadResult<WebhookRow[]>>
  keys(db: D1Database): Promise<LoadResult<KeyRow[]>>
  snapshot(db: D1Database, now: Date): Promise<LoadResult<Snapshot>>
}

export interface DashboardData {
  feed: Section<FeedData>
  scan: Section<ScanData | null>
  queue: Section<QueueData>
  webhooks: Section<WebhookRow[]>
  keys: Section<KeyRow[]>
  snapshot: Section<Snapshot>
  /** True when the snapshot was computed during this load (its rows count toward this load's cost). */
  snapshotComputed: boolean
  /** D1 calls and rows read by this load. */
  queries: number
  rows_read: number
}

// ─── Loaders ─────────────────────────────────────────────────────────────────

const rows = <T>(r: D1Result): T[] => (r.results ?? []) as T[]
const read = (r: D1Result): number => r.meta?.rows_read ?? 0

function parseIds(json: string | null): number[] {
  try {
    const v = JSON.parse(json ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)) : []
  } catch {
    return []
  }
}

type RawWebhook = {
  id: number; api_key_id: number; app_id: string | null; url: string; active: number; key_active: number
  key_revoked_at: string | null; delivery_status: WebhookRow['delivery_status']; latest_seq: number | null
  attempts: number | null; next_attempt_at: string | null; last_error: string | null; updated_at: string | null
}

export const defaultLoaders: Loaders = {
  async feed(db) {
    const [latest, list] = await db.batch([db.prepare(SQL.feedLatest), db.prepare(SQL.feedList)])
    return {
      value: { latest_seq: rows<{ latest_seq: number }>(latest)[0]?.latest_seq ?? 0, rows: rows<FeedRow>(list) },
      queries: 1,
      rows_read: read(latest) + read(list),
    }
  },

  async scan(db) {
    const r = await db.prepare(SQL.scan).all<Omit<ScanData, 'skipped_ids'> & { skipped_ids: string }>()
    const row = rows<Omit<ScanData, 'skipped_ids'> & { skipped_ids: string }>(r)[0]
    return { value: row ? { ...row, skipped_ids: parseIds(row.skipped_ids) } : null, queries: 1, rows_read: read(r) }
  },

  async queue(db) {
    const [count, list] = await db.batch([db.prepare(SQL.queueCount), db.prepare(SQL.queueList)])
    return {
      value: {
        pending: rows<{ pending: number }>(count)[0]?.pending ?? 0,
        rows: rows<PairRow>(list).map(p => ({
          ...p,
          a_name: p.a_name === null ? null : trunc(p.a_name, 80),
          b_name: p.b_name === null ? null : trunc(p.b_name, 80),
        })),
      },
      queries: 1,
      rows_read: read(count) + read(list),
    }
  },

  async webhooks(db) {
    const r = await db.prepare(SQL.webhooks).all<RawWebhook>()
    return {
      value: rows<RawWebhook>(r).map(({ url, active, key_active, last_error, ...rest }): WebhookRow => ({
        ...rest,
        host: hostOf(url),
        active: active === 1,
        key_active: key_active === 1,
        last_error: last_error === null ? null : trunc(hideUrls(last_error, url), 200),
      })),
      queries: 1,
      rows_read: read(r),
    }
  },

  async keys(db) {
    const r = await db.prepare(SQL.keys).all<Omit<KeyRow, 'is_active'> & { is_active: number }>()
    return {
      value: rows<Omit<KeyRow, 'is_active'> & { is_active: number }>(r).map(k => ({ ...k, is_active: k.is_active === 1 })),
      queries: 1,
      rows_read: read(r),
    }
  },

  async snapshot(db, now) {
    const since24h = isoNow(new Date(now.getTime() - 24 * 3600_000))
    const since7d = isoNow(new Date(now.getTime() - 7 * 24 * 3600_000))
    const res = await db.batch([
      db.prepare(SQL.t1Masjids),
      db.prepare(SQL.t2Links),
      db.prepare(SQL.t3Events),
      db.prepare(SQL.t4Activity).bind(since24h, since7d),
      db.prepare(SQL.t5Backlog),
      db.prepare(SQL.t6States),
      db.prepare(SQL.t6Countries),
    ])
    const rowsRead = res.reduce((sum, r) => sum + read(r), 0)
    const snapshot: Snapshot = {
      v: 1,
      computed_at: isoNow(now),
      rows_read: rowsRead,
      groups: rows(res[0]),
      link_sets: rows(res[1]),
      events: rows(res[2]),
      activity: rows(res[3]),
      scan_remaining: rows<{ n: number }>(res[4])[0]?.n ?? 0,
      states: rows(res[5]),
      countries: rows(res[6]),
    }
    return { value: snapshot, queries: 1, rows_read: rowsRead }
  },
}

// ─── Snapshot cache (Cache API) ──────────────────────────────────────────────

export interface SnapshotCache {
  get(): Promise<unknown | null>
  put(snapshot: Snapshot, ttlSeconds: number): Promise<void>
}

/** The production cache: the Cache API of the data centre, under a URL that the dashboard never serves. */
export function createCacheApiSnapshotCache(host: string): SnapshotCache {
  const key = () => new Request(`https://${host}/__dashboard/snapshot/v1`)
  return {
    async get() {
      const cache = await caches.open('sentral-dashboard')
      const hit = await cache.match(key())
      return hit ? await hit.json() : null
    },
    async put(snapshot, ttlSeconds) {
      const cache = await caches.open('sentral-dashboard')
      await cache.put(
        key(),
        new Response(JSON.stringify(snapshot), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${ttlSeconds}` } }),
      )
    },
  }
}

function isSnapshot(x: unknown): x is Snapshot {
  const s = x as Partial<Snapshot> | null
  return !!s && s.v === 1 && typeof s.computed_at === 'string' && Array.isArray(s.groups) && Array.isArray(s.link_sets)
    && Array.isArray(s.events) && Array.isArray(s.activity) && Array.isArray(s.states) && Array.isArray(s.countries)
    && typeof s.scan_remaining === 'number' && typeof s.rows_read === 'number'
}

export interface SnapshotOptions {
  cache: SnapshotCache | null
  ttlSeconds: number
  fresh: boolean
  now: Date
  /** Run the cache write after the response (ctx.waitUntil). Without it, the write is awaited. */
  defer?: (p: Promise<unknown>) => void
}

/** The totals: from the cache when young enough, else computed and stored. A cache error never fails the page. */
export async function getSnapshot(
  db: D1Database,
  loaders: Loaders,
  opts: SnapshotOptions,
): Promise<{ result: LoadResult<Snapshot>; computed: boolean }> {
  const { cache, ttlSeconds, fresh, now } = opts
  const useCache = cache !== null && ttlSeconds > 0

  if (useCache) {
    try {
      const hit = await cache.get()
      if (isSnapshot(hit)) {
        const ageS = (now.getTime() - Date.parse(hit.computed_at)) / 1000
        // `?fresh=1` only recomputes a snapshot that is at least 60 s old; a younger one is served as is.
        if (ageS < ttlSeconds && !(fresh && ageS >= FRESH_MIN_AGE_S)) {
          return { result: { value: hit, queries: 0, rows_read: 0 }, computed: false }
        }
      }
    } catch {
      console.error('dashboard: snapshot cache read failed')
    }
  }

  const result = await loaders.snapshot(db, now)
  if (useCache) {
    const write = cache.put(result.value, ttlSeconds).catch(() => console.error('dashboard: snapshot cache write failed'))
    if (opts.defer) opts.defer(write)
    else await write
  }
  return { result, computed: true }
}

// ─── The whole page's data ───────────────────────────────────────────────────

async function guard<T>(run: () => Promise<LoadResult<T>>): Promise<{ section: Section<T>; queries: number; rows_read: number }> {
  try {
    const r = await run()
    return { section: { ok: true, value: r.value }, queries: r.queries, rows_read: r.rows_read }
  } catch (err) {
    console.error('dashboard loader failed:', err instanceof Error ? err.message : 'unknown')
    const message = err instanceof Error ? err.message : 'unknown error'
    return { section: { ok: false, error: trunc(message, 200) }, queries: 0, rows_read: 0 }
  }
}

/** All sections in parallel. Each loader catches its own error, so one failure does not take the page down. */
export async function loadDashboard(
  db: D1Database,
  loaders: Loaders,
  snapshotOpts: SnapshotOptions,
): Promise<DashboardData> {
  let computed = false
  const [feed, scan, queue, webhooks, keys, snap] = await Promise.all([
    guard(() => loaders.feed(db)),
    guard(() => loaders.scan(db)),
    guard(() => loaders.queue(db)),
    guard(() => loaders.webhooks(db)),
    guard(() => loaders.keys(db)),
    guard(() =>
      getSnapshot(db, loaders, snapshotOpts).then(({ result, computed: c }) => {
        computed = c
        return result
      }),
    ),
  ])
  const parts = [feed, scan, queue, webhooks, keys, snap]
  return {
    feed: feed.section,
    scan: scan.section,
    queue: queue.section,
    webhooks: webhooks.section,
    keys: keys.section,
    snapshot: snap.section,
    snapshotComputed: computed,
    queries: parts.reduce((s, p) => s + p.queries, 0),
    rows_read: parts.reduce((s, p) => s + p.rows_read, 0),
  }
}
