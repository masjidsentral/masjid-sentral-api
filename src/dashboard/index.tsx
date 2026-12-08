// The admin dashboard: its own Hono app, served on DASHBOARD_HOST behind Cloudflare Access (SPEC_admin-dashboard.md).
// Never mounted on the API app. Read-only: it writes nothing.

import { Hono } from 'hono'
import { readDashboardConfig, type DashboardConfig, type DashboardEnv } from './config'
import { accessVerifier, MAX_TOKEN_LENGTH, type AccessVerifier } from './access'
import { createCacheApiSnapshotCache, defaultLoaders, loadDashboard, type Loaders, type SnapshotCache } from './data'
import { computeWarnings } from './warnings'
import { Page } from './view'

export type DashboardBindings = CloudflareBindings & DashboardEnv

export type DashboardVars = { nonce: string; config: DashboardConfig }

export interface DashboardDeps {
  verifier?: AccessVerifier
  /** The totals cache. Undefined = the Cache API of the data centre; null = no cache. */
  snapshotCache?: SnapshotCache | null
  now?: () => Date
  /** Replace single loaders (tests). */
  loaders?: Partial<Loaders>
}

const warnedConfig = new Set<string>()

function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return btoa(String.fromCharCode(...bytes))
}

export function createDashboardApp(deps: DashboardDeps = {}) {
  const verifier = deps.verifier ?? accessVerifier
  const app = new Hono<{ Bindings: DashboardBindings; Variables: DashboardVars }>()

  // (1) Headers on every response, whatever happens next (401, 403, 404, 500, 503 included).
  app.use('*', async (c, next) => {
    const nonce = randomNonce()
    c.set('nonce', nonce)
    c.header('Cache-Control', 'no-store')
    c.header(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    )
    c.header('X-Frame-Options', 'DENY')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('Cross-Origin-Opener-Policy', 'same-origin')
    c.header('Cross-Origin-Resource-Policy', 'same-origin')
    c.header('Strict-Transport-Security', 'max-age=31536000')
    c.header('X-Robots-Tag', 'noindex, nofollow')
    await next()
  })

  // (2) Auth: a valid Access token for this exact app and an allowed email, or nothing.
  app.use('*', async (c, next) => {
    const cfg = readDashboardConfig(c.env)
    if (!cfg.ok) {
      for (const name of cfg.invalid) {
        if (!warnedConfig.has(name)) {
          warnedConfig.add(name)
          console.error(`dashboard: ${name} is not configured`)
        }
      }
      return c.text('Dashboard is not configured', 503)
    }

    const token = c.req.header('Cf-Access-Jwt-Assertion')
    if (!token || token.length > MAX_TOKEN_LENGTH) {
      console.warn('dashboard auth: missing_token')
      return c.text('Unauthorized', 401)
    }

    const result = await verifier.verify(token, { teamDomain: cfg.config.teamDomain, aud: cfg.config.aud })
    if (!result.ok) {
      return c.text(result.status === 503 ? 'Sign-in cannot be verified right now' : 'Unauthorized', result.status)
    }
    // The email is only compared with the allowlist: never logged, never stored on the context, never rendered.
    if (result.email === null || !cfg.config.allowedEmails.has(result.email.toLowerCase())) {
      console.warn('dashboard auth: email_not_allowed')
      return c.text('Forbidden', 403)
    }

    c.set('config', cfg.config)
    await next()
  })

  // (3) Routes. GET / (HEAD comes with it). Anything else is 404.
  app.get('/', async (c) => {
    const config = c.get('config')
    const now = deps.now ? deps.now() : new Date()
    const loaders: Loaders = { ...defaultLoaders, ...deps.loaders }
    const cache = deps.snapshotCache === undefined ? createCacheApiSnapshotCache(new URL(c.req.url).hostname) : deps.snapshotCache
    let ctx: { waitUntil(p: Promise<unknown>): void } | undefined
    try {
      ctx = c.executionCtx
    } catch {
      ctx = undefined // no execution context (some tests): the cache write is awaited
    }

    const data = await loadDashboard(c.env.DB, loaders, {
      cache,
      ttlSeconds: config.ttlSeconds,
      fresh: c.req.query('fresh') === '1',
      now,
      defer: ctx ? (p) => ctx.waitUntil(p) : undefined,
    })
    const warnings = computeWarnings(data, config, now)
    return c.html(
      <Page
        data={data}
        warnings={warnings}
        now={now}
        nonce={c.get('nonce')}
        watchApps={config.watchApps}
        quietHours={config.quietHours}
        ttlSeconds={config.ttlSeconds}
      />,
    )
  })

  app.notFound((c) => c.text('Not found', 404))

  app.onError((err, c) => {
    console.error('dashboard error:', err instanceof Error ? err.message : 'unknown')
    return c.text('Internal error', 500)
  })

  return app
}

export const dashboardApp = createDashboardApp()
