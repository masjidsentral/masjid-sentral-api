// Warnings (SPEC_admin-dashboard.md §6): a pure function of the loaded data, the config and "now".

import { isScanStalled, SCAN_MAX_MASJIDS, SCAN_RUNNING } from '../lib/scan'
import { ago, appLabel, parseUtc, trunc } from './format'
import type { DashboardData } from './data'

export interface Warning {
  id: string
  level: 'Error' | 'Warning'
  text: string
}

export interface WarningConfig {
  watchApps: string[]
  quietHours: number
}

const SCAN_LATE_MS = 2 * 3600_000
const WEBHOOK_LATE_MS = 5 * 60_000
const SECTION_NAMES = { feed: 'Change feed', scan: 'Duplicate scan', queue: 'Duplicate queue', webhooks: 'Webhooks', keys: 'API keys', snapshot: 'Totals' } as const

export function computeWarnings(data: DashboardData, config: WarningConfig, now: Date): Warning[] {
  const errors: Warning[] = []
  const warnings: Warning[] = []
  const err = (id: string, text: string) => errors.push({ id, level: 'Error', text: `Error: ${text}` })
  const warn = (id: string, text: string) => warnings.push({ id, level: 'Warning', text: `Warning: ${text}` })

  // A section whose loader threw.
  for (const k of Object.keys(SECTION_NAMES) as Array<keyof typeof SECTION_NAMES>) {
    const s = data[k]
    if (!s.ok) err('section_failed', `${SECTION_NAMES[k]} could not be loaded: ${trunc(s.error, 200)}`)
  }

  // Duplicate scan: at most one error banner. `running` with consecutive_failures = 1 is a healthy run in progress.
  if (data.scan.ok && data.scan.value) {
    const st = data.scan.value
    const stalled = isScanStalled(st, now)
    const failed = !stalled && st.last_error !== null && st.last_error !== SCAN_RUNNING
    if (stalled) {
      err(
        'scan_stalled',
        `Duplicate scan stalled. The run that started ${st.last_run_at} (${ago(st.last_run_at, now)}) never finished, most likely the 10 ms CPU limit. Lower SCAN_MAX_MASJIDS in src/lib/scan.ts (now ${SCAN_MAX_MASJIDS}). Consecutive failures: ${st.consecutive_failures}.`,
      )
    } else if (failed) {
      err('scan_failed', `Duplicate scan failed: ${trunc(st.last_error, 200)}. Consecutive failures: ${st.consecutive_failures}.`)
    } else if (st.consecutive_failures >= 2) {
      err('scan_no_progress', `Duplicate scan is not making progress: ${st.consecutive_failures} runs started on the same cursor without finishing.`)
    }

    const lastRun = parseUtc(st.last_run_at)
    if (st.last_run_at === null) warn('scan_late', 'Duplicate scan has never run (the cron is hourly).')
    else if (Number.isNaN(lastRun) || now.getTime() - lastRun > SCAN_LATE_MS) {
      warn('scan_late', `Duplicate scan last started ${st.last_run_at} (${ago(st.last_run_at, now)}). The cron is hourly.`)
    }
    if (st.skipped_ids.length > 0) {
      warn('scan_skipped', `Duplicate scan skipped ${st.skipped_ids.length} masjid${st.skipped_ids.length === 1 ? '' : 's'} it could not process.`)
    }
  }

  if (data.queue.ok && data.queue.value.pending > 0) {
    const n = data.queue.value.pending
    warn('duplicates_waiting', `${n} duplicate pair${n === 1 ? ' waits' : 's wait'} for review (GET /admin/duplicates).`)
  }

  if (data.webhooks.ok) {
    for (const w of data.webhooks.value) {
      const who = `Webhook #${w.id} (${appLabel(w.app_id)})`
      if (w.delivery_status === 'dropped') {
        err('webhook_dropped', `${who} dropped after ${w.attempts ?? '?'} failed attempts. Last error: ${w.last_error ?? 'none'}. It restarts on the next change.`)
      } else if (w.delivery_status === 'pending' && (w.attempts ?? 0) > 0) {
        warn('webhook_failing', `${who} is failing: ${w.attempts} failed attempts so far. Last error: ${w.last_error ?? 'none'}.`)
      } else if (
        w.delivery_status === 'pending' && (w.attempts ?? 0) === 0 && w.active && w.key_active && w.key_revoked_at === null
        && w.next_attempt_at !== null && now.getTime() - parseUtc(w.next_attempt_at) > WEBHOOK_LATE_MS
      ) {
        warn('webhook_late', `${who} is late: a delivery was due ${w.next_attempt_at} (${ago(w.next_attempt_at, now)}) and has not been tried.`)
      }
      if (w.active && (!w.key_active || w.key_revoked_at !== null)) {
        warn('webhook_key_inactive', `${who} is active but its key is ${w.key_revoked_at !== null ? 'revoked' : 'inactive'}, so deliveries are skipped.`)
      }
    }
  }

  // Quiet apps need the totals (T4 covers 7 days). Without them, skip: the live feed alone cannot show an absence.
  if (data.snapshot.ok) {
    const cutoff = now.getTime() - config.quietHours * 3600_000
    for (const app of config.watchApps) {
      let newest = Number.NaN
      const consider = (iso: string | null | undefined) => {
        const t = parseUtc(iso)
        if (!Number.isNaN(t) && (Number.isNaN(newest) || t > newest)) newest = t
      }
      for (const a of data.snapshot.value.activity) if (a.origin_app === app) consider(a.last_at)
      if (data.feed.ok) for (const r of data.feed.value.rows) if (r.origin_app === app) consider(r.occurred_at)
      if (Number.isNaN(newest) || newest < cutoff) {
        const last = Number.isNaN(newest) ? 'no write in the last 7 days' : `last write ${ago(new Date(newest).toISOString(), now)}`
        warn('app_quiet', `No writes from ${app} in the last ${config.quietHours} h (${last}).`)
      }
    }
  }

  return [...errors, ...warnings]
}
