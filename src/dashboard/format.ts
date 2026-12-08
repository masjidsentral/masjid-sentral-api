// Small format helpers for the dashboard (SPEC_admin-dashboard.md §5.3). Pure; no D1.

const NUM = new Intl.NumberFormat('en-US')

export function fmtNum(n: number | null | undefined): string {
  return typeof n === 'number' && Number.isFinite(n) ? NUM.format(n) : '?'
}

/** Both `YYYY-MM-DDTHH:MM:SSZ` and api_keys' `YYYY-MM-DD HH:MM:SS` are UTC. Returns epoch ms, or NaN. */
export function parseUtc(s: string | null | undefined): number {
  if (!s) return NaN
  const iso = /Z$|[+-]\d\d:\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`
  return Date.parse(iso)
}

/** `12 min ago`, `3 h ago`, `2 d ago`; future times `in 10 min`; under a minute either way `just now`. */
export function ago(s: string | null | undefined, now: Date): string {
  const t = parseUtc(s)
  if (Number.isNaN(t)) return '?'
  const diff = Math.floor((now.getTime() - t) / 1000)
  const sec = Math.abs(diff)
  if (sec < 60) return 'just now'
  const span = sec < 3600 ? `${Math.floor(sec / 60)} min` : sec < 86400 ? `${Math.floor(sec / 3600)} h` : `${Math.floor(sec / 86400)} d`
  return diff < 0 ? `in ${span}` : `${span} ago`
}

/** `2026-12-08T10:00:00Z (12 min ago)`. */
export function when(s: string | null | undefined, now: Date): string {
  if (!s) return '-'
  return `${s.replace(' ', 'T').replace(/Z?$/, 'Z')} (${ago(s, now)})`
}

export function trunc(s: string | null | undefined, max: number): string {
  if (!s) return ''
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

export function hhmm(iso: string): string {
  return iso.slice(11, 16)
}

export function appLabel(app: string | null | undefined): string {
  if (!app) return '-'
  return app === 'sentral_admin' ? 'admin' : app
}

/** Host of a URL, or `(invalid url)`. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return '(invalid url)'
  }
}

/** Replace every URL in a text by its host (webhook errors may quote the stored URL). */
export function hideUrls(text: string | null | undefined, storedUrl?: string): string {
  if (!text) return ''
  let out = text
  if (storedUrl) out = out.split(storedUrl).join(hostOf(storedUrl))
  return out.replace(/https?:\/\/[^\s"'<>]+/gi, m => hostOf(m))
}

/** changed_fields is a JSON array of strings: `a, b`, or `?`. */
export function fieldsText(json: string | null | undefined): string {
  try {
    const v = JSON.parse(json ?? '[]')
    if (!Array.isArray(v)) return '?'
    return trunc(v.map(String).join(', '), 80)
  } catch {
    return '?'
  }
}
