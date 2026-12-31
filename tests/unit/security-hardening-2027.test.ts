import { describe, expect, it } from 'vitest'

process.env.ADMIN_USERNAME = 'test_admin'
process.env.ADMIN_PASSWORD = 'test_password'
process.env.EDITOR_USERNAME = 'test_editor'
process.env.EDITOR_PASSWORD = 'test_password'
process.env.JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long_xyz'
process.env.CSRF_SECRET = 'test_csrf_secret_at_least_32_characters_long_xyz'

const { isRestoreRoleSafe } = await import('../../databases/postgresql/backup.js')
const { normalizeHostHeader } = await import('../../lib/cors-policy.js')
const { readImageDimensions } = await import('../../lib/image-dimensions.js')
const { generateToken, generateRefreshToken } = await import('../../lib/jwt-encryption.js')
const { timingSafeCompare, redactUrlCredentials } = await import('../../lib/security-helpers.js')
const { getRealClientIP } = await import('../../access-logger.js')
const { default: RedisCache } = await import('../../lib/redis-cache.js')
const { parseMatchText } = await import('../../src/features/matches/match-text-parser.js')

describe('Security hardening regressions', () => {
  describe('PostgreSQL restore role superuser/SET ROLE guard', () => {
    it('accepts only a non-superuser role with no superuser membership', () => {
      expect(isRestoreRoleSafe({ rolsuper: false, hasSuperuserMembership: false })).toBe(true)
    })

    it('rejects superusers, roles with superuser membership, and missing roles', () => {
      expect(isRestoreRoleSafe({ rolsuper: true, hasSuperuserMembership: false })).toBe(false)
      expect(isRestoreRoleSafe({ rolsuper: false, hasSuperuserMembership: true })).toBe(false)
      expect(isRestoreRoleSafe(null)).toBe(false)
      expect(isRestoreRoleSafe(undefined)).toBe(false)
    })
  })

  describe('ReDoS protections (CodeQL #48 & match-text-parser)', () => {
    it('normalizes slash-heavy Host headers in linear time', () => {
      const start = Date.now()
      const result = normalizeHostHeader('example.com' + '/'.repeat(50000))
      expect(result).toBe('example.com')
      expect(Date.now() - start).toBeLessThan(100)
    })

    it('handles pathological whitespace/punctuation in parseMatchText quickly and caps lines', () => {
      const start = Date.now()
      const pathological = Array.from({ length: 600 }, () => ' '.repeat(200) + 'a' + ','.repeat(200)).join('\n')
      const parsed = parseMatchText(pathological)
      expect(parsed.skippedLines.length).toBeLessThanOrEqual(500)
      expect(Date.now() - start).toBeLessThan(200)
    })
  })

  describe('Image dimension parser hardening', () => {
    it('rejects crafted WebP chunks whose FourCC only matches byte 3 (AAAX)', () => {
      const buf = Buffer.alloc(30)
      buf.write('RIFF', 0, 'ascii')
      buf.writeUInt32LE(22, 4)
      buf.write('WEBP', 8, 'ascii')
      buf.write('AAAX', 12, 'ascii')
      buf.writeUInt32LE(10, 16)
      buf.writeUIntLE(0, 24, 3)
      buf.writeUIntLE(0, 27, 3)
      expect(readImageDimensions(buf)).toBeNull()
    })

    it('rejects WebP VP8 lossy chunks missing the 0x9d 0x01 0x2a start code', () => {
      const buf = Buffer.alloc(30)
      buf.write('RIFF', 0, 'ascii')
      buf.writeUInt32LE(24, 4)
      buf.write('WEBP', 8, 'ascii')
      buf.write('VP8 ', 12, 'ascii')
      buf.writeUInt32LE(10, 16)
      buf.writeUInt16LE(100, 26)
      buf.writeUInt16LE(100, 28)
      expect(readImageDimensions(buf)).toBeNull()
    })

    it('rejects PNG buffers missing the IHDR chunk header', () => {
      const buf = Buffer.alloc(24)
      buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
      buf.write('FAKE', 12, 'ascii')
      buf.writeUInt32BE(100, 16)
      buf.writeUInt32BE(100, 20)
      expect(readImageDimensions(buf)).toBeNull()
    })
  })

  describe('JWT role enforcement & security helpers', () => {
    it('refuses to mint access or refresh tokens when role is missing', () => {
      expect(() => generateToken({ username: 'bob' })).toThrow(/role/i)
      expect(() => generateRefreshToken({ username: 'bob' })).toThrow(/role/i)
    })

    it('compares strings safely across differing lengths and redacts @ in passwords', () => {
      expect(timingSafeCompare('secret-1', 'secret-1')).toBe(true)
      expect(timingSafeCompare('secret-1', 'secret-12')).toBe(false)
      expect(redactUrlCredentials('redis://:p@ss@127.0.0.1:6379/0')).not.toContain('p@ss')
    })
  })

  describe('Client IP spoofing guard & Redis bounded cache keys', () => {
    it('ignores spoofed proxy headers when req.ip is missing and falls back to socket address', () => {
      const req = {
        ip: undefined,
        get: (h: string) => ({ 'X-Forwarded-For': '1.2.3.4', 'CF-Connecting-IP': '5.6.7.8' }[h]),
        socket: { remoteAddress: '127.0.0.1' }
      }
      expect(getRealClientIP(req)).toBe('127.0.0.1')
    })

    it('does not treat arbitrary season ranking keys as permanent startup cache', () => {
      const cache = new RedisCache()
      expect(cache.isStartupCacheKey('rankings:lifetime')).toBe(true)
      expect(cache.isStartupCacheKey('rankings:season:999999')).toBe(false)
      expect(cache.isStartupCacheKey('rankings:date:2026-01-01')).toBe(false)
    })
  })
})
