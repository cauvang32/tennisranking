import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import express from 'express'
import cookieParser from 'cookie-parser'
import bcrypt from 'bcrypt'
import { validationResult } from 'express-validator'

// Set required env vars before importing modules (config/env.ts exits if absent).
process.env.ADMIN_USERNAME = 'test_admin'
process.env.ADMIN_PASSWORD = 'test_password'
process.env.EDITOR_USERNAME = 'test_editor'
process.env.EDITOR_PASSWORD = 'test_password'
process.env.JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long_xyz'
process.env.CSRF_SECRET = 'test_csrf_secret_at_least_32_characters_long_xyz'

const { createInlineAuthRouter } = await import('../../routes/auth-inline.js')
const { createReusableToken, deriveCSRFSecretFromUser, verifyReusableToken } = await import('../../middleware/csrf.js')
const { buildAuthMiddleware } = await import('../../middleware/auth.js')
const { generateToken, generateRefreshToken, readToken } = await import('../../lib/jwt-encryption.js')
const config = (await import('../../config/env.js')).default

const csrfSecretFor = (user) => deriveCSRFSecretFromUser(user)

const security = (await import('../../lib/security-helpers.js')).createSecurityHelpers({
  jwtSecret: process.env.JWT_SECRET!,
  csrfSecret: process.env.CSRF_SECRET!,
  cookieDefaults: { httpOnly: true, sameSite: 'strict' },
  cookiePaths: ['/']
})

const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg, validationError: true })
  }
  return next()
}

const noopLimiter = (_req, _res, next) => next()

// bcrypt cost 4 keeps the suite fast; the hashes are throwaway.
const hashedAdminPassword = bcrypt.hashSync('admin-password', 4)
const hashedEditorPassword = bcrypt.hashSync('editor-password', 4)
const revokedRefreshSessions = []

const app = express()
app.use(express.json())
app.use(cookieParser())
app.use(createInlineAuthRouter({
  db: {
    getUserByUsername: async () => null,
    createRefreshSession: async () => {},
    revokeRefreshSession: async () => {},
    revokeAllRefreshSessionsForUser: async (user) => { revokedRefreshSessions.push(user) },
    rotateRefreshSession: async () => true,
    incrementTokenVersion: async () => {},
    getTokenVersion: async () => 0
  },
  checkAuth: (_req, _res, next) => next(),
  hashedAdminPassword,
  hashedEditorPassword,
  generateToken,
  generateRefreshToken,
  readToken,
  withCookieDefaults: security.withCookieDefaults,
  clearCookieAllPaths: security.clearCookieAllPaths,
  deriveCSRFSecretFromUser,
  createReusableToken,
  verifyReusableToken,
  refreshLimiter: noopLimiter,
  loginLimiter: noopLimiter,
  handleValidationErrors,
  invalidateTokenVersionCache: () => {}
}))
const { authenticateToken } = buildAuthMiddleware({
  security,
  db: { getTokenVersion: async () => null }
})
app.get('/test-protected', authenticateToken, (_req, res) => res.json({ success: true }))

let server
let base
beforeEach(async () => {
  config.disableEnvAdmin = false
  config.disableEnvEditor = false
  config.admin.username = 'test_admin'
  config.admin.password = 'test_password'
  revokedRefreshSessions.length = 0
  await new Promise<void>(resolve => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`
      resolve()
    })
  })
})
afterEach(async () => { await new Promise<void>(resolve => server.close(resolve)) })

// Fetch does not expose Set-Cookie usefully here, so the bootstrap pair is
// handled explicitly: read the token from the GET body and send it back both as
// the cookie and as the echoed body field, like the SPA does.
const bootstrap = async () => {
  const res = await fetch(`${base}/api/auth/login`)
  const body = await res.json()
  const cookie = (res.headers.getSetCookie?.() ?? [])
    .map(line => line.split(';')[0])
    .find(entry => entry.startsWith('loginCsrf='))
  return { token: body.loginCsrf, cookie }
}

const attemptLogin = (options: { cookie?: string; body?: Record<string, unknown> }) =>
  fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.cookie ? { cookie: options.cookie } : {})
    },
    body: JSON.stringify({ username: 'nobody', password: 'wrong-password', ...(options.body ?? {}) })
  })

const loginAsEnvironmentAdmin = async () => {
  const { token, cookie } = await bootstrap()
  const response = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie
    },
    body: JSON.stringify({
      username: 'test_admin',
      password: 'admin-password',
      _loginCsrf: token
    })
  })
  const refreshCookie = (response.headers.getSetCookie?.() ?? [])
    .map(line => line.split(';')[0])
    .find(entry => entry.startsWith('refreshToken='))
  const accessCookie = (response.headers.getSetCookie?.() ?? [])
    .map(line => line.split(';')[0])
    .find(entry => entry.startsWith('authToken='))
  return { response, refreshCookie, accessCookie }
}

describe('login CSRF bootstrap', () => {
  it('issues a loginCsrf cookie and body value on GET', async () => {
    const { token, cookie } = await bootstrap()
    expect(token).toBeTruthy()
    expect(cookie).toBe(`loginCsrf=${token}`)
  })

  it('lets the cookie + echoed value pair reach the credential check', async () => {
    const { token, cookie } = await bootstrap()
    const res = await attemptLogin({ cookie, body: { _loginCsrf: token } })
    // 401 (not 403) proves the CSRF gate passed and the request was rejected
    // on credentials.
    expect(res.status).toBe(401)
    expect((await res.json()).error).toBe('Invalid credentials')
  })

  it('rejects a login with the cookie but a non-matching echoed value', async () => {
    const { cookie } = await bootstrap()
    const res = await attemptLogin({ cookie, body: { _loginCsrf: 'guessed-value' } })
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('Invalid login CSRF token')
  })

  it('rejects a login with no bootstrap cookie at all', async () => {
    const res = await attemptLogin({ body: { _loginCsrf: 'whatever' } })
    expect(res.status).toBe(403)
  })

  it('no longer accepts the anonymous CSRF token in place of the bootstrap pair', async () => {
    // The removed fallback was bypassable by construction: the anonymous secret
    // is HMAC(CSRF_SECRET, 'anonymous'), identical for every visitor and
    // handed out by the public /api/csrf-token.
    const anonymousToken = createReusableToken(csrfSecretFor({ id: 'anonymous' }))
    expect(verifyReusableToken(csrfSecretFor({ id: 'anonymous' }), anonymousToken)).toBe(true)

    const res = await attemptLogin({ body: { _csrf: anonymousToken } })
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('Invalid login CSRF token')
  })
})

describe('environment-account refresh revocation', () => {
  it('rejects and revokes refresh sessions when the account is disabled', async () => {
    const { response, refreshCookie, accessCookie } = await loginAsEnvironmentAdmin()
    expect(response.status).toBe(200)
    expect(refreshCookie).toBeTruthy()
    expect(accessCookie).toBeTruthy()

    config.disableEnvAdmin = true
    const accessResponse = await fetch(`${base}/test-protected`, {
      headers: { cookie: accessCookie! }
    })
    const refreshResponse = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: refreshCookie! }
    })

    expect(accessResponse.status).toBe(401)
    expect(refreshResponse.status).toBe(401)
    expect(revokedRefreshSessions).toContainEqual({ userId: null, username: 'test_admin' })
  })

  it('rejects and revokes refresh sessions when the account password changes', async () => {
    const { response, refreshCookie, accessCookie } = await loginAsEnvironmentAdmin()
    expect(response.status).toBe(200)
    expect(refreshCookie).toBeTruthy()
    expect(accessCookie).toBeTruthy()

    config.admin.password = 'rotated-password'
    const accessResponse = await fetch(`${base}/test-protected`, {
      headers: { cookie: accessCookie! }
    })
    const refreshResponse = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: refreshCookie! }
    })

    expect(accessResponse.status).toBe(401)
    expect(refreshResponse.status).toBe(401)
    expect(revokedRefreshSessions).toContainEqual({ userId: null, username: 'test_admin' })
  })

  it('rejects system-account tokens when the configured username is renamed', async () => {
    const { response, refreshCookie, accessCookie } = await loginAsEnvironmentAdmin()
    expect(response.status).toBe(200)

    config.admin.username = 'renamed_admin'
    const accessResponse = await fetch(`${base}/test-protected`, {
      headers: { cookie: accessCookie! }
    })
    const refreshResponse = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: refreshCookie! }
    })

    expect(accessResponse.status).toBe(401)
    expect(refreshResponse.status).toBe(401)
  })
})

describe('CSRF secret identity', () => {
  it('gives an env-based account (id: null) its own secret, not the anonymous one', () => {
    const envAccount = { id: null, username: 'test_admin', role: 'admin' }
    expect(csrfSecretFor(envAccount)).not.toBe(csrfSecretFor({ id: 'anonymous' }))
    expect(csrfSecretFor(envAccount)).toBe(csrfSecretFor({ username: 'test_admin' }))
  })
})
