// Dashboard test helpers: an RSA key pair, an Access-like JWT signer and a JWKS stub.
import { Jwt } from 'hono/utils/jwt'

export const TEAM = 'https://test.cloudflareaccess.com'
export const AUD = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
export const OWNER_EMAIL = 'owner@example.com'
export const HOST = 'admin.masjidsentral.com'
export const KID = 'test-kid-1'

/** The config values the dashboard reads, to merge into the test `env`. */
export const CONFIG = {
  DASHBOARD_HOST: HOST,
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  DASHBOARD_ALLOWED_EMAILS: OWNER_EMAIL,
  DASHBOARD_WATCH_APPS: 'jejak_masjid',
  DASHBOARD_QUIET_HOURS: '72',
  DASHBOARD_TOTALS_TTL_S: '900',
}

export interface TestKey {
  kid: string
  privateJwk: JsonWebKey & { kid: string }
  publicJwk: JsonWebKey & { kid: string; alg: string }
}

export async function makeKey(kid = KID): Promise<TestKey> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const privateJwk = { ...(await crypto.subtle.exportKey('jwk', pair.privateKey)), kid } as TestKey['privateJwk']
  const publicJwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid, alg: 'RS256' } as TestKey['publicJwk']
  return { kid, privateJwk, publicJwk }
}

/** An Access-like token. Override or delete (undefined) any claim. */
export async function signToken(
  key: TestKey,
  overrides: Record<string, unknown> = {},
  nowMs: number = Date.now(),
): Promise<string> {
  const nowS = Math.floor(nowMs / 1000)
  const payload: Record<string, unknown> = {
    iss: TEAM,
    aud: [AUD],
    email: OWNER_EMAIL,
    sub: 'sub-1',
    iat: nowS,
    nbf: nowS,
    exp: nowS + 3600,
    ...overrides,
  }
  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k]
  return Jwt.sign(payload, key.privateJwk, 'RS256')
}

/** A JWKS fetcher that serves the given public keys and counts its calls. `fail` makes it throw. */
export function jwksStub(keys: TestKey[]) {
  const stub = {
    calls: 0,
    fail: false,
    keys,
    fetch: async (_url: string): Promise<unknown> => {
      stub.calls++
      if (stub.fail) throw new Error('jwks down')
      return { keys: stub.keys.map(k => k.publicJwk) }
    },
  }
  return stub
}

/** Base64url helpers for hand-built tokens. */
export function b64url(obj: unknown): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
