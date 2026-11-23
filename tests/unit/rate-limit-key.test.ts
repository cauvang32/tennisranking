import { describe, expect, it } from 'vitest'

// Set required env vars before importing modules
process.env.ADMIN_USERNAME = 'test_admin'
process.env.ADMIN_PASSWORD = 'test_password'
process.env.EDITOR_USERNAME = 'test_editor'
process.env.EDITOR_PASSWORD = 'test_password'
process.env.JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long_xyz'
process.env.CSRF_SECRET = 'test_csrf_secret_at_least_32_characters_long_xyz'

const rateLimiterModule = await import('../../middleware/rate-limiter.js')
const { buildRateLimitKey, clientIPBucket } = rateLimiterModule

// req.ip is the source the limiter trusts in production (trust proxy on).
const reqFromIP = (ip) => ({ ip, get: () => undefined, connection: {}, socket: {} })

describe('buildRateLimitKey', () => {
  it('collapses IPv6 addresses inside one delegated prefix to a single key', () => {
    // A residential IPv6 connection rotates addresses within its delegated
    // prefix; separate keys per address would defeat every per-IP limiter.
    const first = buildRateLimitKey(reqFromIP('2001:db8:1234:1::1'), false)
    const second = buildRateLimitKey(reqFromIP('2001:db8:1234:ab::feed'), false)

    expect(first).toBe(second)
  })

  it('keeps distinct IPv6 prefixes in distinct keys', () => {
    const a = buildRateLimitKey(reqFromIP('2001:db8:1234:1::1'), false)
    const b = buildRateLimitKey(reqFromIP('2001:db8:99::1'), false)

    expect(a).not.toBe(b)
  })

  it('keys IPv4 clients by their address', () => {
    expect(buildRateLimitKey(reqFromIP('203.0.113.7'), false)).toBe('ip:203.0.113.7')
    expect(buildRateLimitKey(reqFromIP('203.0.113.8'), false)).toBe('ip:203.0.113.8')
  })

  it('shares one bucket between an IPv4 address and its IPv4-mapped form', () => {
    expect(buildRateLimitKey(reqFromIP('::ffff:203.0.113.7'), false)).toBe('ip:203.0.113.7')
  })

  it('falls back to a stable key when no client IP can be resolved', () => {
    expect(buildRateLimitKey(reqFromIP(undefined), false)).toBe('ip:unknown')
  })

  it('prefers the account key when user-aware limiting is enabled', () => {
    const req = { ...reqFromIP('203.0.113.7'), user: { id: 42 } }

    expect(buildRateLimitKey(req, true)).toBe('user:42')
    // Anonymous traffic on the same route still falls back to the IP bucket.
    expect(buildRateLimitKey(reqFromIP('203.0.113.7'), true)).toBe('ip:203.0.113.7')
  })
})

describe('clientIPBucket', () => {
  it('gives the SSE connection cap one bucket per IPv6 prefix', () => {
    // Without prefix bucketing, one delegated prefix could open
    // MAX_SSE_PER_IP sockets per address and exhaust MAX_SSE_CLIENTS.
    const first = clientIPBucket(reqFromIP('2001:db8:1234:1::1'))
    const second = clientIPBucket(reqFromIP('2001:db8:1234:ab::feed'))
    const other = clientIPBucket(reqFromIP('2001:db8:99::1'))

    expect(first).toBe(second)
    expect(first).not.toBe(other)
  })

  it('is the same bucket the rate limiters key on', () => {
    expect(buildRateLimitKey(reqFromIP('2001:db8:1234:1::1'), false)).toBe(`ip:${clientIPBucket(reqFromIP('2001:db8:1234:1::1'))}`)
  })
})
