// Dashboard auth fails closed, dispatch leaves the API alone (SPEC_admin-dashboard.md §10 tests 1-16).
import { describe, it, expect, beforeAll } from 'vitest'
import { env, SELF } from 'cloudflare:test'
import app from '../src/index'
import { app as apiApp } from '../src/index'
import { createDashboardApp } from '../src/dashboard'
import { createAccessVerifier } from '../src/dashboard/access'
import { isDashboardRequest } from '../src/dashboard/config'
import { AUD, CONFIG, HOST, KID, OWNER_EMAIL, TEAM, b64url, jwksStub, makeKey, signToken, type TestKey } from './dashboard-helpers'
import { KEYS, bearer } from './helpers'

const URL_ROOT = `https://${HOST}/`
const T0 = Date.parse('2026-12-08T10:00:00Z')

let key: TestKey
let otherKey: TestKey

beforeAll(async () => {
  key = await makeKey(KID)
  otherKey = await makeKey('other-kid')
})

/** A dashboard app with its own verifier, a controllable clock and a JWKS stub. */
function setup(opts: { keys?: TestKey[]; config?: Record<string, string> } = {}) {
  const clock = { t: T0 }
  const stub = jwksStub(opts.keys ?? [key])
  const verifier = createAccessVerifier({ fetchJwks: stub.fetch, now: () => new Date(clock.t) })
  const dash = createDashboardApp({ verifier })
  const e = { ...env, ...CONFIG, ...(opts.config ?? {}) }
  const get = (token: string | null, extra: Record<string, string> = {}) =>
    dash.request(URL_ROOT, { headers: { ...(token === null ? {} : { 'Cf-Access-Jwt-Assertion': token }), ...extra } }, e)
  const good = (over: Record<string, unknown> = {}) => signToken(key, over, clock.t)
  return { clock, stub, get, good, dash, e }
}

function expectHeaders(res: Response) {
  expect(res.headers.get('Cache-Control')).toBe('no-store')
  const csp = res.headers.get('Content-Security-Policy') ?? ''
  expect(csp).toContain("frame-ancestors 'none'")
  expect(csp).toMatch(/style-src 'nonce-[A-Za-z0-9+/=]+'/)
  expect(res.headers.get('X-Frame-Options')).toBe('DENY')
  expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
  expect(res.headers.get('Referrer-Policy')).toBe('no-referrer')
  expect(res.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin')
  expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin')
  expect(res.headers.get('Strict-Transport-Security')).toBe('max-age=31536000')
  expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
  expect(res.headers.get('Set-Cookie')).toBeNull()
}

describe('dashboard auth fails closed', () => {
  it('1. real export on the dashboard host answers 503 with the committed placeholders, no data, with headers', async () => {
    const res = await SELF.fetch(URL_ROOT)
    expect(res.status).toBe(503)
    expect(await res.text()).toBe('Dashboard is not configured')
    expectHeaders(res)
  })

  it('2. no token, an empty token and a validly signed token over 8,192 characters give 401 without a JWKS fetch', async () => {
    const { get, good, stub } = setup()
    expect((await get(null)).status).toBe(401)
    expect((await get('')).status).toBe(401)
    const long = await good({ pad: 'x'.repeat(9000) })
    expect(long.length).toBeGreaterThan(8192)
    expect((await get(long)).status).toBe(401)
    expect(stub.calls).toBe(0)
    // the same token without the padding is accepted, so the length is the only reason for the 401
    expect((await get(await good())).status).toBe(200)
  })

  it('3. garbage, two-part and bad-base64 tokens give 401', async () => {
    const { get } = setup()
    expect((await get('garbage')).status).toBe(401)
    expect((await get('aaa.bbb')).status).toBe(401)
    expect((await get('!!!.@@@.###')).status).toBe(401)
  })

  it('4. a token signed by a key that is not in the JWKS gives 401 and exactly one extra fetch', async () => {
    const { get, good, stub, clock } = setup()
    expect((await get(await good())).status).toBe(200) // warms the cache
    expect(stub.calls).toBe(1)
    clock.t = T0 + 61_000
    const token = await signToken(otherKey, {}, clock.t)
    expect((await get(token)).status).toBe(401)
    expect((await get(token)).status).toBe(401)
    expect(stub.calls).toBe(2)
  })

  it('4b. the right kid with a bad signature gives 401', async () => {
    const { get, clock } = setup()
    const forged = await makeKey(KID) // same kid, different key
    expect((await get(await signToken(forged, {}, clock.t))).status).toBe(401)
  })

  it('5. wrong aud, wrong iss, expired, no exp and a future nbf each give 401', async () => {
    const { get, good, clock } = setup()
    const nowS = Math.floor(clock.t / 1000)
    expect((await get(await good({ aud: ['x'.repeat(64)] }))).status).toBe(401)
    expect((await get(await good({ iss: 'https://evil.cloudflareaccess.com' }))).status).toBe(401)
    expect((await get(await good({ exp: nowS - 120 }))).status).toBe(401)
    expect((await get(await good({ exp: undefined }))).status).toBe(401)
    expect((await get(await good({ nbf: nowS + 300 }))).status).toBe(401)
    // sanity: the default token is fine
    expect((await get(await good())).status).toBe(200)
  })

  it('6. an HS256 token and an alg:none token give 401', async () => {
    const { get, clock } = setup()
    const nowS = Math.floor(clock.t / 1000)
    const payload = { iss: TEAM, aud: [AUD], email: OWNER_EMAIL, exp: nowS + 3600 }
    const none = `${b64url({ alg: 'none', typ: 'JWT', kid: KID })}.${b64url(payload)}.`
    expect((await get(none)).status).toBe(401)
    const hs = `${b64url({ alg: 'HS256', typ: 'JWT', kid: KID })}.${b64url(payload)}.${b64url('sig')}`
    expect((await get(hs)).status).toBe(401)
  })

  it('7. emails: not on the list 403, no email 403, other case 200', async () => {
    const { get, good } = setup()
    expect((await get(await good({ email: 'stranger@example.com' }))).status).toBe(403)
    expect((await get(await good({ email: undefined }))).status).toBe(403)
    expect((await get(await good({ email: 'OWNER@Example.COM' }))).status).toBe(200)
  })

  it('8. JWKS outage: nothing cached 503; stale up to 24 h works; older than that 503', async () => {
    const down = setup()
    down.stub.fail = true
    expect((await down.get(await down.good())).status).toBe(503)

    const s = setup()
    expect((await s.get(await s.good())).status).toBe(200) // caches the keys at T0
    s.stub.fail = true
    s.clock.t = T0 + 2 * 3600_000
    expect((await s.get(await s.good())).status).toBe(200)
    s.clock.t = T0 + 25 * 3600_000
    expect((await s.get(await s.good())).status).toBe(503)
  })

  it('8b. a cold JWKS failure is retried at most once per 60 s', async () => {
    const s = setup()
    s.stub.fail = true
    expect((await s.get(await s.good())).status).toBe(503)
    expect(s.stub.calls).toBe(1)
    s.clock.t = T0 + 10_000
    expect((await s.get(await s.good())).status).toBe(503)
    expect(s.stub.calls).toBe(1)
    s.clock.t = T0 + 61_000
    expect((await s.get(await s.good())).status).toBe(503)
    expect(s.stub.calls).toBe(2)
    s.stub.fail = false
    s.clock.t = T0 + 122_000
    expect((await s.get(await s.good())).status).toBe(200)
    expect(s.stub.calls).toBe(3)
  })

  it('9. key rotation: a new kid after 61 s refetches once and works; within 60 s it does not fetch', async () => {
    const s = setup()
    expect((await s.get(await s.good())).status).toBe(200)
    expect(s.stub.calls).toBe(1)

    const rotated = await makeKey('rotated-kid')
    s.stub.keys = [key, rotated]
    s.clock.t = T0 + 30_000
    expect((await s.get(await signToken(rotated, {}, s.clock.t))).status).toBe(401)
    expect(s.stub.calls).toBe(1)

    s.clock.t = T0 + 61_000
    expect((await s.get(await signToken(rotated, {}, s.clock.t))).status).toBe(200)
    expect(s.stub.calls).toBe(2)
  })

  it('10. bad config gives 503: no allowlist, bad team domain, placeholder AUD', async () => {
    for (const config of [
      { DASHBOARD_ALLOWED_EMAILS: '' },
      { DASHBOARD_ALLOWED_EMAILS: 'not-an-email' },
      { ACCESS_TEAM_DOMAIN: 'https://test.cloudflareaccess.com/' },
      { ACCESS_TEAM_DOMAIN: 'PENDING' },
      { ACCESS_AUD: 'PENDING' },
    ]) {
      const s = setup({ config })
      const res = await s.get(await s.good())
      expect(res.status).toBe(503)
      expect(await res.text()).toBe('Dashboard is not configured')
    }
  })

  it('11. an API key alone on the dashboard host gives 401', async () => {
    const { get } = setup()
    const res = await get(null, bearer(KEYS.admin.token))
    expect(res.status).toBe(401)
  })

  it('12. every response carries the security headers; an unknown path with a valid token is 404', async () => {
    const s = setup()
    const down = setup()
    down.stub.fail = true
    const responses = [
      await SELF.fetch(URL_ROOT),
      await s.get(null),
      await s.get('garbage'),
      await s.get(await s.good({ email: 'stranger@example.com' })),
      await s.get(await s.good()),
      await s.dash.request(`https://${HOST}/nope`, { headers: { 'Cf-Access-Jwt-Assertion': await s.good() } }, s.e),
      await s.dash.request(`https://${HOST}/__dashboard/snapshot/v1`, { headers: { 'Cf-Access-Jwt-Assertion': await s.good() } }, s.e),
      await down.get(await down.good()),
    ]
    for (const r of responses) expectHeaders(r)
    expect(responses[5].status).toBe(404)
    expect(await responses[5].text()).toBe('Not found')
    expect(responses[6].status).toBe(404)
    expect(responses[7].status).toBe(503) // JWKS down
    // only GET: a POST is a 404 too
    const post = await s.dash.request(URL_ROOT, { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': await s.good() } }, s.e)
    expect(post.status).toBe(404)
  })

  it('12b. an unexpected error gives 500 Internal error with the headers and no stack', async () => {
    const verifier = {
      verify: async () => { throw new Error('boom with details') },
    }
    const dash = createDashboardApp({ verifier })
    const res = await dash.request(URL_ROOT, { headers: { 'Cf-Access-Jwt-Assertion': 'x.y.z' } }, { ...env, ...CONFIG })
    expect(res.status).toBe(500)
    expect(await res.text()).toBe('Internal error')
    expectHeaders(res)
  })
})

describe('dispatch leaves the API alone', () => {
  it('13. /dashboard on other hosts is the API (401 JSON); the API sends no CSP', async () => {
    for (const url of ['http://example.com/dashboard', 'https://api.masjidsentral.com/dashboard']) {
      const res = await SELF.fetch(url)
      expect(res.status).toBe(401)
      expect(((await res.json()) as { code: string }).code).toBe('unauthorized')
    }
    const res = await SELF.fetch('https://api.masjidsentral.com/states', { headers: bearer(KEYS.read.token) })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('Content-Security-Policy')).toBeNull()
  })

  it('14. an API key on the dashboard host is not the API (503 with the committed vars)', async () => {
    const res = await SELF.fetch(`https://${HOST}/states`, { headers: bearer(KEYS.read.token) })
    expect(res.status).toBe(503)
  })

  it('15. isDashboardRequest', () => {
    const req = (u: string) => new Request(u)
    expect(isDashboardRequest(req(URL_ROOT), { DASHBOARD_HOST: '' })).toBe(false)
    expect(isDashboardRequest(req(URL_ROOT), {})).toBe(false)
    expect(isDashboardRequest(req('https://api.masjidsentral.com/'), { DASHBOARD_HOST: 'api.masjidsentral.com' })).toBe(false)
    expect(isDashboardRequest(req('https://other.example.com/'), { DASHBOARD_HOST: HOST })).toBe(false)
    expect(isDashboardRequest(req(URL_ROOT), { DASHBOARD_HOST: HOST })).toBe(true)
    expect(isDashboardRequest(req(URL_ROOT), { DASHBOARD_HOST: `  ${HOST.toUpperCase()} ` })).toBe(true)
  })

  it('16. app.routes has no dashboard route', () => {
    const paths = apiApp.routes.map(r => r.path)
    expect(paths.some(p => p.toLowerCase().includes('dashboard'))).toBe(false)
    expect(typeof app.fetch).toBe('function')
  })
})
