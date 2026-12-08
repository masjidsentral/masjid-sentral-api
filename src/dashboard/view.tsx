// The page (SPEC_admin-dashboard.md §7). Server-rendered Hono JSX. No script, no third-party resource.
// Data always goes through JSX escaping; raw() is used only for the doctype and the constant stylesheet.

import { raw } from 'hono/html'
import { SCAN_MAX_MASJIDS, isScanStalled, SCAN_RUNNING } from '../lib/scan'
import type { DashboardData, FeedRow, KeyRow, PairRow, ScanData, Snapshot, WebhookRow } from './data'
import { SKIPPED_SHOWN } from './data'
import { ago, appLabel, fieldsText, fmtNum, hhmm, trunc, when } from './format'
import type { Warning } from './warnings'

export const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--mute:#666;--line:#ddd;--err:#b00020;--warn:#8a5a00;--card:#f6f6f6}
@media(prefers-color-scheme:dark){:root{--bg:#161616;--fg:#e8e8e8;--mute:#9a9a9a;--line:#333;--err:#ff6b81;--warn:#e0a84a;--card:#1f1f1f}}
*{box-sizing:border-box}
body{margin:0 auto;max-width:72rem;padding:.75rem;font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg);font-variant-numeric:tabular-nums}
h1{font-size:1.25rem;margin:.2rem 0}
h2{font-size:1.05rem;margin:1.6rem 0 .4rem;border-bottom:1px solid var(--line);padding-bottom:.2rem}
h3{font-size:.95rem;margin:.9rem 0 .3rem}
a{color:inherit}
nav a{margin-right:.8rem}
.mute{color:var(--mute)}
.wrap{overflow-x:auto;margin:.3rem 0}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:.25rem .5rem;border-bottom:1px solid var(--line);vertical-align:top;white-space:nowrap}
th{font-weight:600;color:var(--mute)}
td.n,th.n{text-align:right}
td.w{white-space:normal;min-width:12rem}
.alert{margin:.3rem 0;padding:.45rem .6rem;border-left:4px solid;background:var(--card)}
.alert.Error{border-color:var(--err);color:var(--err)}
.alert.Warning{border-color:var(--warn);color:var(--warn)}
.ok{margin:.3rem 0}
.big{font-size:1.4rem;font-weight:600}
.kv span{display:inline-block;margin:0 1rem .2rem 0}
details{margin:.2rem 0}
summary{cursor:pointer}
footer{margin-top:2rem;padding-top:.6rem;border-top:1px solid var(--line);color:var(--mute)}
`

const dash = '-'

function Failed({ error }: { error: string }) {
  return <p class="alert Error">Error: this section could not be loaded ({trunc(error, 200)}).</p>
}

function Empty({ children }: { children: unknown }) {
  return <p class="mute">{children as string}</p>
}

// ─── Alerts ──────────────────────────────────────────────────────────────────

function Alerts({ warnings }: { warnings: Warning[] }) {
  return (
    <section data-section="alerts" id="alerts">
      <h2>Alerts</h2>
      {warnings.length === 0 ? <p class="ok">All clear</p> : warnings.map(w => <p class={`alert ${w.level}`} data-warning={w.id}>{w.text}</p>)}
    </section>
  )
}

// ─── Totals ──────────────────────────────────────────────────────────────────

function sumBy<T>(items: T[], pick: (t: T) => number, where: (t: T) => boolean): number {
  let total = 0
  for (const i of items) if (where(i)) total += pick(i)
  return total
}

function Totals({ snap, data, now, watch }: { snap: Snapshot; data: DashboardData; now: Date; watch: string[] }) {
  const g = snap.groups
  const count = (status: string) => sumBy(g, r => r.n, r => r.status === status)
  const active = count('active')
  const merged = count('merged')
  const deleted = count('deleted')

  const byType = new Map<string, number>()
  const byCountry = new Map<string, Map<string, number>>()
  for (const r of g) {
    if (r.status !== 'active') continue
    byType.set(r.type_id, (byType.get(r.type_id) ?? 0) + r.n)
    const states = byCountry.get(r.country_id) ?? new Map<string, number>()
    states.set(r.state_id, (states.get(r.state_id) ?? 0) + r.n)
    byCountry.set(r.country_id, states)
  }
  const countryName = (id: string) => snap.countries.find(c => c.id === id)?.name ?? id
  const stateName = (id: string) => snap.states.find(s => s.id === id)?.name ?? id

  const noLink = sumBy(snap.link_sets, r => r.n, r => r.napps === 0)
  const twoPlus = sumBy(snap.link_sets, r => r.n, r => r.napps >= 2)
  const threePlus = sumBy(snap.link_sets, r => r.n, r => r.napps >= 3)

  return (
    <section data-section="totals" id="totals">
      <h2>Totals <span class="mute">as of {hhmm(snap.computed_at)} UTC</span></h2>
      <h3>Masjids by status</h3>
      <p class="kv">
        <span>active <b id="n-active">{fmtNum(active)}</b></span>
        <span>merged <b id="n-merged">{fmtNum(merged)}</b></span>
        <span>deleted <b id="n-deleted">{fmtNum(deleted)}</b></span>
        <span>total <b id="n-total">{fmtNum(active + merged + deleted)}</b></span>
      </p>
      <h3>Active masjids by type</h3>
      <p class="kv">{[...byType].sort().map(([t, n]) => <span>{t} <b>{fmtNum(n)}</b></span>)}</p>
      <h3>Active masjids by country</h3>
      {[...byCountry].sort().map(([cid, states]) => (
        <details>
          <summary>{countryName(cid)}: <b>{fmtNum(sumBy([...states.values()], n => n, () => true))}</b></summary>
          <div class="wrap">
            <table>
              <tbody>
                {[...states].sort().map(([sid, n]) => <tr><td>{stateName(sid)}</td><td class="n">{fmtNum(n)}</td></tr>)}
              </tbody>
            </table>
          </div>
        </details>
      ))}
      <h3>Programmes by status</h3>
      <p class="kv">{snap.events.length === 0 ? 'none' : [...snap.events].sort((a, b) => a.status.localeCompare(b.status)).map(e => <span>{e.status} <b>{fmtNum(e.n)}</b></span>)}</p>
      <h3>Apps</h3>
      <AppsTable snap={snap} data={data} now={now} active={active} watch={watch} />
      <p class="kv">
        <span>Linked to 2+ apps: <b id="n-multi">{fmtNum(twoPlus)}</b></span>
        <span>No app link: <b id="n-no-link">{fmtNum(noLink)}</b></span>
        {threePlus > 0 ? <span>Linked to 3+ apps: <b>{fmtNum(threePlus)}</b></span> : null}
      </p>
      <p class="mute">Only what reached Sentral. Masjids an app never sent (for example JM's failed: unmapped_state) are only in that app's own data.</p>
    </section>
  )
}

function AppsTable({ snap, data, active, now, watch }: { snap: Snapshot; data: DashboardData; active: number; now: Date; watch: string[] }) {
  const apps = new Set<string>()
  for (const r of snap.link_sets) {
    if (r.napps >= 1 && r.napps <= 2) {
      if (r.app_min) apps.add(r.app_min)
      if (r.napps === 2 && r.app_max) apps.add(r.app_max)
    }
  }
  for (const a of snap.activity) apps.add(a.origin_app)
  const keys: KeyRow[] | null = data.keys.ok ? data.keys.value : null
  if (keys) for (const k of keys) if (k.app_id && k.is_active && k.revoked_at === null && k.scopes.split(',').map(s => s.trim()).includes('write')) apps.add(k.app_id)
  for (const w of watch) apps.add(w)

  const list = [...apps].sort()
  if (list.length === 0) return <Empty>No app has written yet.</Empty>

  return (
    <div class="wrap">
      <table id="apps">
        <thead>
          <tr>
            <th>App</th><th class="n">Linked</th><th class="n">%</th>
            <th class="n">Created 24h</th><th class="n">7d</th><th class="n">Updated 24h</th><th class="n">7d</th>
            <th class="n">Del+merge 7d</th><th class="n">Programme 7d</th><th>Last write</th><th class="n">Active keys</th>
          </tr>
        </thead>
        <tbody>
          {list.map(app => {
            const mine = snap.activity.filter(a => a.origin_app === app)
            const sum = (entity: string, ops: string[], col: 'n_24h' | 'n_7d') =>
              sumBy(mine, a => a[col], a => a.entity === entity && ops.includes(a.op))
            const linked = sumBy(snap.link_sets, r => r.n, r => r.napps >= 1 && r.napps <= 2 && (r.app_min === app || (r.napps === 2 && r.app_max === app)))
            const last = mine.map(a => a.last_at).filter((x): x is string => !!x).sort().pop() ?? null
            const nKeys = keys ? keys.filter(k => k.app_id === app && k.is_active && k.revoked_at === null).length : null
            return (
              <tr>
                <td>{appLabel(app)}</td>
                <td class="n">{fmtNum(linked)}</td>
                <td class="n">{active > 0 ? `${Math.round((linked / active) * 100)}%` : dash}</td>
                <td class="n">{fmtNum(sum('masjid', ['create'], 'n_24h'))}</td>
                <td class="n">{fmtNum(sum('masjid', ['create'], 'n_7d'))}</td>
                <td class="n">{fmtNum(sum('masjid', ['update'], 'n_24h'))}</td>
                <td class="n">{fmtNum(sum('masjid', ['update'], 'n_7d'))}</td>
                <td class="n">{fmtNum(sum('masjid', ['delete', 'merge'], 'n_7d'))}</td>
                <td class="n">{fmtNum(sumBy(mine, a => a.n_7d, a => a.entity === 'event'))}</td>
                <td>{last ? when(last, now) : dash}</td>
                <td class="n">{nKeys === null ? '?' : fmtNum(nKeys)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ─── Live sections ───────────────────────────────────────────────────────────

function FeedSection({ data, now }: { data: DashboardData; now: Date }) {
  return (
    <section data-section="feed" id="feed">
      <h2>Change feed</h2>
      {!data.feed.ok ? <Failed error={data.feed.error} /> : (
        <>
          <p>latest_seq <b id="latest-seq">{data.feed.value.latest_seq}</b></p>
          <div class="wrap">
            <table>
              <thead><tr><th class="n">seq</th><th>time</th><th>app</th><th>entity</th><th>op</th><th class="n">id</th><th>masjid</th><th class="n">v</th><th>changed</th></tr></thead>
              <tbody>
                {data.feed.value.rows.map(r => <FeedLine r={r} now={now} />)}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  )
}

function FeedLine({ r, now }: { r: FeedRow; now: Date }) {
  const label = r.entity === 'event' ? (r.event_title ?? null) : (r.masjid_name ?? null)
  return (
    <tr>
      <td class="n">{r.seq}</td>
      <td>{r.occurred_at} ({ago(r.occurred_at, now)})</td>
      <td>{appLabel(r.origin_app)}</td>
      <td>{r.entity}</td>
      <td>{r.op}</td>
      <td class="n">{r.entity_id}</td>
      <td class="w">{r.masjid_id ?? dash}{label !== null ? ` ${trunc(label, 80)}` : ''}</td>
      <td class="n">{r.version}</td>
      <td class="w">{fieldsText(r.changed_fields)}</td>
    </tr>
  )
}

function scanState(st: ScanData | null, now: Date): string {
  if (!st) return 'Unknown'
  if (isScanStalled(st, now)) return 'Stalled'
  if (st.last_error === SCAN_RUNNING) return `Running since ${st.last_run_at}`
  if (st.last_error !== null) return 'Failed'
  if (st.last_run_at === null) return 'Never run'
  return 'OK'
}

function PairSide({ id, name, type, status, apps }: { id: number; name: string | null; type: string | null; status: string | null; apps: string | null }) {
  return (
    <>
      <td class="n">{id}</td>
      <td class="w">{name === null ? dash : trunc(name, 80)}</td>
      <td>{type ?? dash}</td>
      <td>{status ?? dash}</td>
      <td>{apps ? apps.split(',').map(appLabel).join(', ') : 'none'}</td>
    </>
  )
}

function PairLine({ p, now }: { p: PairRow; now: Date }) {
  return (
    <tr>
      <td class="n">{p.id}</td>
      <td class="n">{p.score.toFixed(2)}</td>
      <td class="n">{p.distance_m} m</td>
      <td>{ago(p.created_at, now)}</td>
      <PairSide id={p.masjid_a} name={p.a_name} type={p.a_type} status={p.a_status} apps={p.a_apps} />
      <PairSide id={p.masjid_b} name={p.b_name} type={p.b_type} status={p.b_status} apps={p.b_apps} />
    </tr>
  )
}

function ScanSection({ data, now }: { data: DashboardData; now: Date }) {
  const snap = data.snapshot.ok ? data.snapshot.value : null
  return (
    <section data-section="scan" id="scan">
      <h2>Duplicate scan</h2>
      {!data.scan.ok ? <Failed error={data.scan.error} /> : data.scan.value === null ? <Empty>scan_state row missing.</Empty> : (
        <ScanBody st={data.scan.value} snap={snap} now={now} />
      )}
      <h3>Duplicate queue</h3>
      {!data.queue.ok ? <Failed error={data.queue.error} /> : (
        <>
          <p>pending pairs <b id="n-pending">{fmtNum(data.queue.value.pending)}</b> <span class="mute">(newest {data.queue.value.rows.length} shown). Review with GET /admin/duplicates</span></p>
          {data.queue.value.rows.length === 0 ? null : (
            <div class="wrap">
              <table id="pairs">
                <thead>
                  <tr>
                    <th class="n">pair</th><th class="n">score</th><th class="n">distance</th><th>created</th>
                    <th class="n">A id</th><th>A name</th><th>type</th><th>status</th><th>apps</th>
                    <th class="n">B id</th><th>B name</th><th>type</th><th>status</th><th>apps</th>
                  </tr>
                </thead>
                <tbody>{data.queue.value.rows.map(p => <PairLine p={p} now={now} />)}</tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  )
}

function ScanBody({ st, snap, now }: { st: ScanData; snap: Snapshot | null; now: Date }) {
  const shown = st.skipped_ids.slice(0, SKIPPED_SHOWN)
  const more = st.skipped_ids.length - shown.length
  return (
    <div class="kv">
      <p><span>state <b id="scan-state">{scanState(st, now)}</b></span></p>
      <p>
        <span>last run {when(st.last_run_at, now)}</span>
        <span>scanned {fmtNum(st.last_run_scanned)}</span>
        <span>queued {fmtNum(st.last_run_queued)}</span>
      </p>
      <p>
        <span>consecutive failures {st.consecutive_failures}</span>
        <span>cursor {st.last_updated_at === '' ? '(start)' : st.last_updated_at}, id {st.last_id}</span>
      </p>
      <p>skipped ids: {shown.length === 0 ? 'none' : shown.join(', ')}{more > 0 ? ` +${more} more` : ''}</p>
      <p>
        backlog:{' '}
        {snap
          ? `${fmtNum(snap.scan_remaining)} masjids, about ${fmtNum(Math.ceil(snap.scan_remaining / SCAN_MAX_MASJIDS))} hourly runs (as of ${hhmm(snap.computed_at)} UTC)`
          : 'unknown (totals not loaded)'}
        . SCAN_MAX_MASJIDS = {SCAN_MAX_MASJIDS}
      </p>
    </div>
  )
}

function WebhookLine({ w, now }: { w: WebhookRow; now: Date }) {
  const keyStatus = w.key_revoked_at !== null ? 'revoked' : w.key_active ? 'active' : 'inactive'
  return (
    <tr>
      <td class="n">{w.id}</td>
      <td>{appLabel(w.app_id)}</td>
      <td class="n">{w.api_key_id}</td>
      <td>{w.host}</td>
      <td>{w.active ? 'yes' : 'no'}</td>
      <td>{keyStatus}</td>
      <td>{w.delivery_status ?? dash}</td>
      <td class="n">{w.latest_seq ?? dash}</td>
      <td class="n">{w.attempts ?? dash}</td>
      <td>{w.next_attempt_at ? when(w.next_attempt_at, now) : dash}</td>
      <td class="w">{w.last_error ? trunc(w.last_error, 200) : dash}</td>
      <td>{w.updated_at ? ago(w.updated_at, now) : dash}</td>
    </tr>
  )
}

function WebhooksSection({ data, now }: { data: DashboardData; now: Date }) {
  return (
    <section data-section="webhooks" id="webhooks">
      <h2>Webhooks</h2>
      {!data.webhooks.ok ? <Failed error={data.webhooks.error} /> : data.webhooks.value.length === 0 ? (
        <Empty>No webhooks registered. Apps rely on their scheduled pull of /changes.</Empty>
      ) : (
        <div class="wrap">
          <table>
            <thead>
              <tr><th class="n">id</th><th>app</th><th class="n">key</th><th>host</th><th>active</th><th>key status</th><th>delivery</th><th class="n">latest_seq</th><th class="n">attempts</th><th>next attempt</th><th>last error</th><th>updated</th></tr>
            </thead>
            <tbody>{data.webhooks.value.map(w => <WebhookLine w={w} now={now} />)}</tbody>
          </table>
        </div>
      )}
    </section>
  )
}

function KeysSection({ data, now }: { data: DashboardData; now: Date }) {
  return (
    <section data-section="keys" id="keys">
      <h2>API keys</h2>
      {!data.keys.ok ? <Failed error={data.keys.error} /> : (
        <>
          <div class="wrap">
            <table>
              <thead><tr><th class="n">id</th><th>app_id</th><th>scopes</th><th>status</th><th>created</th></tr></thead>
              <tbody>
                {data.keys.value.map(k => (
                  <tr>
                    <td class="n">{k.id}</td>
                    <td>{k.app_id ?? dash}</td>
                    <td>{k.scopes}</td>
                    <td>{k.revoked_at !== null ? `revoked ${when(k.revoked_at, now)}` : k.is_active ? 'active' : 'inactive'}</td>
                    <td>{when(k.created_at, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p class="mute">Last use is not tracked.</p>
        </>
      )}
    </section>
  )
}

// ─── Page ────────────────────────────────────────────────────────────────────

export interface PageProps {
  data: DashboardData
  warnings: Warning[]
  now: Date
  nonce: string
  watchApps: string[]
  quietHours: number
  ttlSeconds: number
}

export function Page({ data, warnings, now, nonce, watchApps: watch, quietHours, ttlSeconds }: PageProps) {
  const snap = data.snapshot.ok ? data.snapshot.value : null
  const age = snap ? ago(snap.computed_at, now) : null
  return (
    <>
      {raw('<!DOCTYPE html>')}
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <meta name="robots" content="noindex, nofollow" />
          <title>Masjid Sentral admin</title>
          <style nonce={nonce} dangerouslySetInnerHTML={{ __html: CSS }} />
        </head>
        <body>
          <header data-section="header">
            <h1>Masjid Sentral admin (read-only)</h1>
            <p class="mute">Generated {now.toISOString().replace(/\.\d{3}Z$/, 'Z')}</p>
            <nav>
              <a href="/">Refresh</a>
              <a href="/cdn-cgi/access/logout">Sign out</a>
              <a href="#alerts">Alerts</a>
              <a href="#totals">Totals</a>
              <a href="#feed">Change feed</a>
              <a href="#scan">Duplicate scan</a>
              <a href="#webhooks">Webhooks</a>
              <a href="#keys">API keys</a>
            </nav>
          </header>
          <Alerts warnings={warnings} />
          {!data.snapshot.ok ? (
            <section data-section="totals" id="totals"><h2>Totals</h2><Failed error={data.snapshot.error} /></section>
          ) : (
            <Totals snap={data.snapshot.value} data={data} now={now} watch={watch} />
          )}
          <FeedSection data={data} now={now} />
          <ScanSection data={data} now={now} />
          <WebhooksSection data={data} now={now} />
          <KeysSection data={data} now={now} />
          <footer data-section="footer">
            <p>This load: <span id="load-queries">{data.queries}</span> D1 queries, <span id="load-rows">{fmtNum(data.rows_read)}</span> rows read.</p>
            <p>
              {snap ? `Totals as of ${snap.computed_at} (${age}; cached up to ${ttlSeconds} s)` : 'Totals not loaded'}
              {' · '}
              <a href="/?fresh=1">Recompute now (reads about {snap ? fmtNum(snap.rows_read) : '?'} rows)</a>
            </p>
            <p>Watching: {watch.length === 0 ? 'nothing' : watch.join(', ')} (quiet after {quietHours} h)</p>
          </footer>
        </body>
      </html>
    </>
  )
}
