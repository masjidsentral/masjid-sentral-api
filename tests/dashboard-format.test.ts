// Pure format helpers of the dashboard (SPEC_admin-dashboard.md §5.3).
import { describe, it, expect } from 'vitest'
import { ago, hideUrls, when } from '../src/dashboard/format'

const NOW = new Date('2026-12-08T12:00:00Z')

describe('ago', () => {
  it('prints past times', () => {
    expect(ago('2026-12-08T11:48:00Z', NOW)).toBe('12 min ago')
    expect(ago('2026-12-08T09:00:00Z', NOW)).toBe('3 h ago')
    expect(ago('2026-12-06T12:00:00Z', NOW)).toBe('2 d ago')
    expect(ago('2026-12-08 11:00:00', NOW)).toBe('1 h ago') // api_keys format, UTC
  })
  it('prints future times', () => {
    expect(ago('2026-12-08T12:10:00Z', NOW)).toBe('in 10 min')
    expect(ago('2026-12-08T15:00:00Z', NOW)).toBe('in 3 h')
    expect(ago('2026-12-10T12:00:00Z', NOW)).toBe('in 2 d')
  })
  it('prints just now under a minute either way', () => {
    expect(ago('2026-12-08T12:00:00Z', NOW)).toBe('just now')
    expect(ago('2026-12-08T11:59:30Z', NOW)).toBe('just now')
    expect(ago('2026-12-08T12:00:30Z', NOW)).toBe('just now')
  })
  it('prints ? for junk and when() pairs the UTC time with the age', () => {
    expect(ago('nonsense', NOW)).toBe('?')
    expect(when('2026-12-08T12:10:00Z', NOW)).toBe('2026-12-08T12:10:00Z (in 10 min)')
    expect(when('2026-12-08 11:00:00', NOW)).toBe('2026-12-08T11:00:00Z (1 h ago)')
  })
})

describe('hideUrls', () => {
  it('replaces a URL by its host, including a ) inside the query', () => {
    const out = hideUrls('HTTP 500 from https://hooks.example/path?a=b)c&token=SECRETX done')
    expect(out).toBe('HTTP 500 from hooks.example done')
    expect(out).not.toContain('SECRETX')
  })
  it('stops at whitespace, quotes, < and >', () => {
    expect(hideUrls('x "https://a.example/p?q=1" y')).toBe('x "a.example" y')
    expect(hideUrls('<https://a.example/p?q=1>')).toBe('<a.example>')
  })
})
