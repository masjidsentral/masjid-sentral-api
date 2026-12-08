// Cloudflare Access JWT verification with a JWKS cache (SPEC_admin-dashboard.md §3.2 to §3.5).
// Logs reason codes only: never the token, its claims or an email.

import { Jwt } from 'hono/utils/jwt'

type HonoJsonWebKey = JsonWebKey & { kid?: string }

export type FailReason = 'missing_token' | 'bad_token' | 'unknown_kid' | 'bad_signature' | 'bad_claims' | 'jwks_unavailable'

export type VerifyResult =
  | { ok: true; email: string | null }
  | { ok: false; status: 401 | 503; reason: FailReason }

export interface AccessVerifier {
  verify(token: string, opts: { teamDomain: string; aud: string }): Promise<VerifyResult>
}

export interface AccessVerifierOptions {
  /** Returns the parsed JWKS document ({ keys: [...] }) for a certs URL. Throws on any failure. */
  fetchJwks?: (url: string) => Promise<unknown>
  now?: () => Date
}

export const MAX_TOKEN_LENGTH = 8192
const JWKS_TTL_MS = 60 * 60 * 1000
const JWKS_REFETCH_MIN_MS = 60 * 1000
const JWKS_STALE_MAX_MS = 24 * 60 * 60 * 1000
const JWKS_TIMEOUT_MS = 5000
const JWKS_MAX_BYTES = 64 * 1024
const LEEWAY_S = 60

/** Production fetch: 5 s timeout, at most 64 KB. */
export async function defaultFetchJwks(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) })
  if (!res.ok || !res.body) throw new Error(`JWKS HTTP ${res.status}`)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > JWKS_MAX_BYTES) {
      await reader.cancel()
      throw new Error('JWKS too large')
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength }
  return JSON.parse(new TextDecoder().decode(bytes))
}

function usableKeys(doc: unknown): HonoJsonWebKey[] {
  const keys = (doc as { keys?: unknown } | null)?.keys
  if (!Array.isArray(keys)) return []
  const out: HonoJsonWebKey[] = []
  for (const k of keys as Array<Record<string, unknown>>) {
    if (k && k.kty === 'RSA' && typeof k.kid === 'string' && typeof k.n === 'string' && typeof k.e === 'string' && (k.alg === undefined || k.alg === 'RS256')) {
      out.push({ kty: 'RSA', kid: k.kid, n: k.n, e: k.e, alg: 'RS256' })
    }
  }
  return out
}

interface CacheEntry {
  keys: HonoJsonWebKey[]
  fetchedAt: number
  attemptedAt: number
}

export function createAccessVerifier(opts: AccessVerifierOptions = {}): AccessVerifier {
  const fetchJwks = opts.fetchJwks ?? defaultFetchJwks
  const now = opts.now ?? (() => new Date())
  const cache = new Map<string, CacheEntry>()
  const inflight = new Map<string, Promise<boolean>>()
  /** Time of the last failed fetch while nothing is cached (so a cold failure is not retried on every request). */
  const failedAt = new Map<string, number>()

  /** Fetch and store the keys. Returns false when it failed (the old entry, if any, is kept). */
  function refresh(teamDomain: string): Promise<boolean> {
    const running = inflight.get(teamDomain)
    if (running) return running
    const p = (async () => {
      const t = now().getTime()
      const prev = cache.get(teamDomain)
      try {
        const keys = usableKeys(await fetchJwks(`${teamDomain}/cdn-cgi/access/certs`))
        if (keys.length === 0) throw new Error('no usable keys')
        cache.set(teamDomain, { keys, fetchedAt: t, attemptedAt: t })
        failedAt.delete(teamDomain)
        return true
      } catch {
        console.error('dashboard: JWKS fetch failed')
        if (prev) cache.set(teamDomain, { ...prev, attemptedAt: t })
        else failedAt.set(teamDomain, t)
        return false
      }
    })().finally(() => inflight.delete(teamDomain))
    inflight.set(teamDomain, p)
    return p
  }

  const fail = (status: 401 | 503, reason: FailReason): VerifyResult => {
    console.warn(`dashboard auth: ${reason}`)
    return { ok: false, status, reason }
  }

  return {
    async verify(token, { teamDomain, aud }) {
      let kid: unknown
      try {
        const header = Jwt.decode(token).header
        kid = header.kid
        if (typeof kid !== 'string' || kid === '') return fail(401, 'bad_token')
      } catch {
        return fail(401, 'bad_token')
      }

      let fetchedThisCall = false
      let entry = cache.get(teamDomain)
      const t0 = now().getTime()
      const expired = !entry || t0 - entry.fetchedAt >= JWKS_TTL_MS
      const lastFail = failedAt.get(teamDomain)
      const coldBlocked = !entry && lastFail !== undefined && t0 - lastFail < JWKS_REFETCH_MIN_MS
      if (!coldBlocked && (!entry || (expired && t0 - entry.attemptedAt >= JWKS_REFETCH_MIN_MS))) {
        await refresh(teamDomain)
        fetchedThisCall = true
        entry = cache.get(teamDomain)
      }
      if (!entry) return fail(503, 'jwks_unavailable')
      if (now().getTime() - entry.fetchedAt > JWKS_STALE_MAX_MS) return fail(503, 'jwks_unavailable')

      if (!entry.keys.some(k => k.kid === kid)) {
        // Unknown kid: one refetch, unless keys were fetched less than 60 s ago (or just now).
        if (!fetchedThisCall && now().getTime() - entry.attemptedAt >= JWKS_REFETCH_MIN_MS) {
          await refresh(teamDomain)
          entry = cache.get(teamDomain) ?? entry
        }
        if (!entry.keys.some(k => k.kid === kid)) return fail(401, 'unknown_kid')
      }

      let payload: Record<string, unknown>
      try {
        payload = await Jwt.verifyWithJwks(token, {
          keys: entry.keys,
          allowedAlgorithms: ['RS256'],
          verification: { iss: teamDomain, aud, exp: false, nbf: false, iat: false },
        })
      } catch (err) {
        const name = err instanceof Error ? err.name : ''
        if (name === 'JwtTokenSignatureMismatched') return fail(401, 'bad_signature')
        if (name === 'JwtTokenIssuer' || name === 'JwtTokenAudience' || name === 'JwtPayloadRequiresAud') return fail(401, 'bad_claims')
        return fail(401, 'bad_token')
      }

      // Times: checked here with 60 s leeway (Hono's own checks are off).
      const nowS = now().getTime() / 1000
      const { exp, nbf, iat } = payload
      if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= nowS - LEEWAY_S) return fail(401, 'bad_claims')
      for (const v of [nbf, iat]) {
        if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v > nowS + LEEWAY_S)) return fail(401, 'bad_claims')
      }

      return { ok: true, email: typeof payload.email === 'string' ? payload.email : null }
    },
  }
}

/** One instance per isolate (the JWKS cache lives in it). */
export const accessVerifier = createAccessVerifier()
