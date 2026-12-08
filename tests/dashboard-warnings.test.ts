// computeWarnings: one test per rule of SPEC_admin-dashboard.md §6 (pure function, fixed "now").
import { describe, it, expect } from 'vitest'
import { computeWarnings } from '../src/dashboard/warnings'
import type { DashboardData, FeedRow, ScanData, Snapshot, WebhookRow } from '../src/dashboard/data'

const NOW = new Date('2026-12-08T12:00:00Z')
const iso = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
const CONFIG = { watchApps: ['jejak_masjid'], quietHours: 72 }

const scan = (over: Partial<ScanData> = {}): ScanData => ({
  last_updated_at: iso(30), last_id: 1, last_run_at: iso(20), last_run_scanned: 5, last_run_queued: 0,
  last_error: null, consecutive_failures: 0, skipped_ids: [], ...over,
})
const snapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
  v: 1, computed_at: iso(1), rows_read: 100, groups: [], link_sets: [], events: [], scan_remaining: 0, states: [], countries: [],
  activity: [{ origin_app: 'jejak_masjid', entity: 'masjid', op: 'create', n_24h: 1, n_7d: 1, last_at: iso(60) }], ...over,
})
const hook = (over: Partial<WebhookRow> = {}): WebhookRow => ({
  id: 3, api_key_id: 5, app_id: 'qiyam', host: 'hooks.example', active: true, key_active: true, key_revoked_at: null,
  delivery_status: 'delivered', latest_seq: 1, attempts: 0, next_attempt_at: iso(0), last_error: null, updated_at: iso(0), ...over,
})
const feedRow = (over: Partial<FeedRow> = {}): FeedRow => ({
  seq: 1, entity: 'masjid', entity_id: 1, masjid_id: 1, op: 'create', version: 1, origin_app: 'jejak_masjid',
  changed_fields: '[]', occurred_at: iso(10), masjid_name: 'X', event_title: null, ...over,
})

function data(over: Partial<DashboardData> = {}): DashboardData {
  return {
    feed: { ok: true, value: { latest_seq: 1, rows: [] } },
    scan: { ok: true, value: scan() },
    queue: { ok: true, value: { pending: 0, rows: [] } },
    webhooks: { ok: true, value: [] },
    keys: { ok: true, value: [] },
    snapshot: { ok: true, value: snapshot() },
    snapshotComputed: true, queries: 6, rows_read: 0, ...over,
  }
}
const ids = (d: DashboardData, cfg = CONFIG) => computeWarnings(d, cfg, NOW).map(w => w.id)

describe('computeWarnings', () => {
  it('says nothing when all is well', () => {
    expect(computeWarnings(data(), CONFIG, NOW)).toEqual([])
  })

  it('scan_stalled: running for more than 15 min is an error with the cursor failures', () => {
    const w = computeWarnings(data({ scan: { ok: true, value: scan({ last_error: 'running', last_run_at: iso(52), consecutive_failures: 2 }) } }), CONFIG, NOW)
    const stalled = w.find(x => x.id === 'scan_stalled')!
    expect(stalled.level).toBe('Error')
    expect(stalled.text).toMatch(/^Error: Duplicate scan stalled\. The run that started 2026-12-08T11:08:00Z \(52 min ago\)/)
    expect(stalled.text).toContain('SCAN_MAX_MASJIDS')
    expect(stalled.text).toContain('Consecutive failures: 2')
  })

  it('a run of 5 min with consecutive_failures = 1 is healthy: no scan banner', () => {
    const w = ids(data({ scan: { ok: true, value: scan({ last_error: 'running', last_run_at: iso(5), consecutive_failures: 1 }) } }))
    expect(w.filter(i => i.startsWith('scan_') && i !== 'scan_late' && i !== 'scan_skipped')).toEqual([])
  })

  it('scan_failed: last_error set and not running', () => {
    const w = computeWarnings(data({ scan: { ok: true, value: scan({ last_error: 'D1 down', consecutive_failures: 1 }) } }), CONFIG, NOW)
    expect(w.map(x => x.id)).toEqual(['scan_failed'])
    expect(w[0].text).toContain('D1 down')
    expect(w[0].text).toContain('Consecutive failures: 1')
  })

  it('scan_no_progress: not stalled, not failed, consecutive_failures >= 2', () => {
    const w = computeWarnings(data({ scan: { ok: true, value: scan({ last_error: 'running', last_run_at: iso(3), consecutive_failures: 2 }) } }), CONFIG, NOW)
    expect(w.map(x => x.id)).toEqual(['scan_no_progress'])
    expect(w[0].level).toBe('Error')
    const w2 = ids(data({ scan: { ok: true, value: scan({ consecutive_failures: 2 }) } }))
    expect(w2).toEqual(['scan_no_progress'])
  })

  it('stalled and failed never show together (at most one scan error)', () => {
    for (const st of [
      scan({ last_error: 'running', last_run_at: iso(60), consecutive_failures: 3 }),
      scan({ last_error: 'boom', last_run_at: iso(60), consecutive_failures: 3 }),
      scan({ last_error: null, consecutive_failures: 5 }),
    ]) {
      const errs = computeWarnings(data({ scan: { ok: true, value: st } }), CONFIG, NOW).filter(w => w.id.startsWith('scan_') && w.level === 'Error')
      expect(errs).toHaveLength(1)
    }
  })

  it('scan_late: never run, or older than 2 h', () => {
    expect(ids(data({ scan: { ok: true, value: scan({ last_run_at: null }) } }))).toContain('scan_late')
    expect(ids(data({ scan: { ok: true, value: scan({ last_run_at: iso(121) }) } }))).toContain('scan_late')
    expect(ids(data({ scan: { ok: true, value: scan({ last_run_at: iso(119) }) } }))).not.toContain('scan_late')
  })

  it('scan_skipped', () => {
    const w = computeWarnings(data({ scan: { ok: true, value: scan({ skipped_ids: [4, 9] }) } }), CONFIG, NOW)
    expect(w.map(x => x.id)).toEqual(['scan_skipped'])
    expect(w[0].level).toBe('Warning')
  })

  it('duplicates_waiting', () => {
    const w = computeWarnings(data({ queue: { ok: true, value: { pending: 12, rows: [] } } }), CONFIG, NOW)
    expect(w).toEqual([{ id: 'duplicates_waiting', level: 'Warning', text: 'Warning: 12 duplicate pairs wait for review (GET /admin/duplicates).' }])
  })

  it('webhook_dropped is an error with the app and the last error', () => {
    const w = computeWarnings(data({ webhooks: { ok: true, value: [hook({ delivery_status: 'dropped', attempts: 6, last_error: 'HTTP 500' })] } }), CONFIG, NOW)
    expect(w).toEqual([{ id: 'webhook_dropped', level: 'Error', text: 'Error: Webhook #3 (qiyam) dropped after 6 failed attempts. Last error: HTTP 500. It restarts on the next change.' }])
  })

  it('webhook_failing: pending with attempts', () => {
    expect(ids(data({ webhooks: { ok: true, value: [hook({ delivery_status: 'pending', attempts: 2, last_error: 'HTTP 502' })] } }))).toEqual(['webhook_failing'])
  })

  it('webhook_late: pending, no attempts, due more than 5 min ago, subscription and key usable', () => {
    const late = hook({ delivery_status: 'pending', attempts: 0, next_attempt_at: iso(6) })
    expect(ids(data({ webhooks: { ok: true, value: [late] } }))).toEqual(['webhook_late'])
    expect(ids(data({ webhooks: { ok: true, value: [{ ...late, next_attempt_at: iso(4) }] } }))).toEqual([])
    expect(ids(data({ webhooks: { ok: true, value: [{ ...late, active: false }] } }))).toEqual([])
    // an unusable key is its own warning, not "late"
    expect(ids(data({ webhooks: { ok: true, value: [{ ...late, key_active: false }] } }))).toEqual(['webhook_key_inactive'])
  })

  it('webhook_key_inactive: active subscription with an inactive or revoked key', () => {
    expect(ids(data({ webhooks: { ok: true, value: [hook({ key_active: false })] } }))).toEqual(['webhook_key_inactive'])
    expect(ids(data({ webhooks: { ok: true, value: [hook({ key_revoked_at: iso(10) })] } }))).toEqual(['webhook_key_inactive'])
    expect(ids(data({ webhooks: { ok: true, value: [hook({ key_active: false, active: false })] } }))).toEqual([])
  })

  it('app_quiet: older than the limit, or no write at all, warns; a write 1 h ago does not', () => {
    const old = snapshot({ activity: [{ origin_app: 'jejak_masjid', entity: 'masjid', op: 'create', n_24h: 0, n_7d: 1, last_at: iso(4 * 24 * 60) }] })
    const w = computeWarnings(data({ snapshot: { ok: true, value: old } }), CONFIG, NOW)
    expect(w).toEqual([{ id: 'app_quiet', level: 'Warning', text: 'Warning: No writes from jejak_masjid in the last 72 h (last write 4 d ago).' }])
    expect(ids(data({ snapshot: { ok: true, value: snapshot({ activity: [] }) } }))).toEqual(['app_quiet'])
    expect(ids(data())).toEqual([]) // wrote 60 min ago
    expect(ids(data({ snapshot: { ok: true, value: snapshot({ activity: [] }) } }), { watchApps: [], quietHours: 72 })).toEqual([])
  })

  it('app_quiet: an app seen only in the live feed counts as a recent write', () => {
    const empty = snapshot({ activity: [] })
    const d = data({ snapshot: { ok: true, value: empty }, feed: { ok: true, value: { latest_seq: 2, rows: [feedRow({ occurred_at: iso(5) })] } } })
    expect(ids(d)).toEqual([])
  })

  it('app_quiet is skipped when the snapshot failed', () => {
    const w = ids(data({ snapshot: { ok: false, error: 'boom' } }))
    expect(w).toEqual(['section_failed'])
  })

  it('section_failed: one error per failed loader, errors before warnings', () => {
    const d = data({
      feed: { ok: false, error: 'feed boom' },
      queue: { ok: true, value: { pending: 3, rows: [] } },
      keys: { ok: false, error: 'keys boom' },
    })
    const w = computeWarnings(d, CONFIG, NOW)
    expect(w.map(x => x.id)).toEqual(['section_failed', 'section_failed', 'duplicates_waiting'])
    expect(w[0].text).toBe('Error: Change feed could not be loaded: feed boom')
    expect(w.every(x => x.text.startsWith(x.level + ': '))).toBe(true)
  })
})
