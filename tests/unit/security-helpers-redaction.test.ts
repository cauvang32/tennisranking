import { describe, expect, it } from 'vitest'
import { redactUrlCredentials } from '../../lib/security-helpers.js'

describe('redactUrlCredentials', () => {
  it('removes a password from a Redis URL that carries one', () => {
    const redacted = redactUrlCredentials('redis://:sup3rs3cret@redis.internal:6379/0')

    expect(redacted).not.toContain('sup3rs3cret')
    expect(redacted).toContain('redis.internal:6379/0')
  })

  it('removes a user:password pair from a Postgres URL', () => {
    const redacted = redactUrlCredentials('postgresql://tennis_user:hunter2@127.0.0.1:5432/tennis_ranking')

    expect(redacted).not.toContain('hunter2')
    expect(redacted).toContain('tennis_user')
  })

  it('leaves credential-free URLs untouched', () => {
    expect(redactUrlCredentials('redis://127.0.0.1:6380')).toBe('redis://127.0.0.1:6380')
  })

  it('still strips credentials from a value the URL parser rejects', () => {
    expect(redactUrlCredentials('custom://user:pass@host/db')).not.toContain('pass@')
  })
})
