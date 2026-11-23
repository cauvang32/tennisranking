import { describe, expect, it } from 'vitest'
import { buildTrustedHosts, createCorsPolicy, normalizeHostHeader } from '../../lib/cors-policy.js'

const buildPolicy = (options = {}) => createCorsPolicy({
  allowedOrigins: ['https://tennis.example.com'],
  publicDomain: 'tennis.example.com',
  isProduction: true,
  ...options
})

// Mirrors the server wiring: captureRequestHost runs before cors(), so the
// resolver sees the Host of the request being decided on.
const decide = (policy, origin, host) => {
  let allowed
  policy.captureRequestHost({ headers: { host } }, {}, () => {})
  policy.resolveOrigin(origin, (_err, result) => { allowed = result })
  return allowed
}

describe('normalizeHostHeader', () => {
  it('lower-cases and strips scheme and path', () => {
    expect(normalizeHostHeader('HTTPS://Tennis.Example.com/some/path')).toBe('tennis.example.com')
    expect(normalizeHostHeader('Example.COM:8443')).toBe('example.com:8443')
    expect(normalizeHostHeader(undefined)).toBeNull()
  })
})

describe('buildTrustedHosts', () => {
  it('collects hosts from configured origins and the public domain', () => {
    const hosts = buildTrustedHosts({
      allowedOrigins: ['https://tennis.example.com', 'http://localhost:5173'],
      publicDomain: 'tennis.example.com'
    })

    expect(hosts.has('tennis.example.com')).toBe(true)
    expect(hosts.has('www.tennis.example.com')).toBe(true)
    expect(hosts.has('localhost:5173')).toBe(true)
  })

  it('keeps a non-default port from a configured origin', () => {
    const hosts = buildTrustedHosts({ allowedOrigins: ['https://tennis.example.com:8443'] })
    expect(hosts.has('tennis.example.com:8443')).toBe(true)
  })
})

describe('CORS same-origin decision', () => {
  it('accepts a same-origin request whose Host is one we serve', () => {
    expect(decide(buildPolicy(), 'https://tennis.example.com', 'tennis.example.com')).toBe(true)
  })

  it('does not let a spoofed Host rename the attacker origin to same-origin', () => {
    // The vulnerability: Host is client-supplied, so an unvalidated capture
    // made `Origin: https://evil.example` look same-origin.
    const policy = buildPolicy()
    expect(decide(policy, 'https://evil.example', 'evil.example')).toBe(false)
    expect(decide(policy, 'http://evil.example', 'evil.example')).toBe(false)
  })

  it('ignores a Host that was never trusted instead of reusing the previous one', () => {
    const policy = buildPolicy()
    // A request on a host we do not serve must not inherit the earlier trust.
    expect(decide(policy, 'https://tennis.example.com', 'tennis.example.com')).toBe(true)
    expect(decide(policy, 'https://evil.example', 'evil.example')).toBe(false)
    expect(decide(policy, 'https://evil.example', 'somewhere-else.test')).toBe(false)
  })

  it('still allows a configured origin regardless of Host', () => {
    expect(decide(buildPolicy(), 'https://tennis.example.com', 'internal-lb:3001')).toBe(true)
  })

  it('allows requests with no Origin header (same-origin tools, curl, health checks)', () => {
    expect(decide(buildPolicy(), undefined, 'tennis.example.com')).toBe(true)
  })

  it('rejects an origin that is neither configured nor same-origin', () => {
    expect(decide(buildPolicy(), 'https://evil.example', 'tennis.example.com')).toBe(false)
  })

  it('only accepts loopback dev origins when dev origins are enabled', () => {
    expect(decide(buildPolicy(), 'http://localhost:5173', 'tennis.example.com')).toBe(false)

    const dev = buildPolicy({ allowDevOrigins: true, isProduction: false })
    expect(decide(dev, 'http://localhost:5173', 'localhost:3001')).toBe(true)
    expect(decide(dev, 'http://192.168.1.20:5173', 'localhost:3001')).toBe(true)
  })

  it('matches the public domain over https in production and http in dev', () => {
    const policy = buildPolicy({ allowedOrigins: [], publicDomain: 'cauvang32.example' })
    expect(decide(policy, 'https://cauvang32.example', 'other.host')).toBe(true)
    expect(decide(policy, 'http://cauvang32.example', 'other.host')).toBe(false)

    const dev = buildPolicy({ allowedOrigins: [], publicDomain: 'cauvang32.example', isProduction: false })
    expect(decide(dev, 'http://cauvang32.example', 'other.host')).toBe(true)
  })
})
