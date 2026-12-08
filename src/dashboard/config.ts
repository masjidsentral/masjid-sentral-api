// Dashboard config (SPEC_admin-dashboard.md §3.1, §9). Read per request; invalid settings fail closed.

/** The API host. A wrong DASHBOARD_HOST must never send API traffic to the dashboard. */
export const API_HOST = 'api.masjidsentral.com'

/** The vars and the secret the dashboard reads. All optional here: they are validated by format, never by value. */
export interface DashboardEnv {
  DASHBOARD_HOST?: string
  ACCESS_TEAM_DOMAIN?: string
  ACCESS_AUD?: string
  /** Secret (wrangler secret put). Not in the generated types. */
  DASHBOARD_ALLOWED_EMAILS?: string
  DASHBOARD_WATCH_APPS?: string
  DASHBOARD_QUIET_HOURS?: string
  DASHBOARD_TOTALS_TTL_S?: string
}

export interface DashboardConfig {
  teamDomain: string
  aud: string
  /** Lowercased. */
  allowedEmails: Set<string>
  watchApps: string[]
  quietHours: number
  ttlSeconds: number
}

export type ConfigResult = { ok: true; config: DashboardConfig } | { ok: false; invalid: string[] }

const TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/
const AUD = /^[A-Za-z0-9]{32,}$/
const APP_ID = /^[a-z][a-z0-9_]{1,63}$/

function intIn(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return fallback
  const n = Number(value.trim())
  return n >= min && n <= max ? n : fallback
}

export function readDashboardConfig(env: DashboardEnv): ConfigResult {
  const invalid: string[] = []

  const team = typeof env.ACCESS_TEAM_DOMAIN === 'string' ? env.ACCESS_TEAM_DOMAIN : ''
  if (!TEAM_DOMAIN.test(team)) invalid.push('ACCESS_TEAM_DOMAIN')

  const aud = typeof env.ACCESS_AUD === 'string' ? env.ACCESS_AUD : ''
  if (!AUD.test(aud)) invalid.push('ACCESS_AUD')

  const emails = (typeof env.DASHBOARD_ALLOWED_EMAILS === 'string' ? env.DASHBOARD_ALLOWED_EMAILS : '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(e => e !== '')
  if (emails.length === 0 || emails.some(e => !e.includes('@'))) invalid.push('DASHBOARD_ALLOWED_EMAILS')

  if (invalid.length > 0) return { ok: false, invalid }

  const watch = (typeof env.DASHBOARD_WATCH_APPS === 'string' ? env.DASHBOARD_WATCH_APPS : '')
    .split(',')
    .map(a => a.trim())
    .filter(a => APP_ID.test(a))

  return {
    ok: true,
    config: {
      teamDomain: team,
      aud,
      allowedEmails: new Set(emails),
      watchApps: [...new Set(watch)],
      quietHours: intIn(env.DASHBOARD_QUIET_HOURS, 1, 168, 72),
      ttlSeconds: intIn(env.DASHBOARD_TOTALS_TTL_S, 0, 3600, 900),
    },
  }
}

/** True only for a request to the configured dashboard host (never the API host, never when the var is empty). */
export function isDashboardRequest(request: Request, env: { DASHBOARD_HOST?: string }): boolean {
  const host = (typeof env.DASHBOARD_HOST === 'string' ? env.DASHBOARD_HOST : '').trim().toLowerCase()
  if (host === '' || host === API_HOST) return false
  try {
    return new URL(request.url).hostname === host
  } catch {
    return false
  }
}
