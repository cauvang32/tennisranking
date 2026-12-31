import crypto from 'crypto'
import csrf from 'csrf'
import config from '../config/env.js'
import { readToken, verifyToken } from '../lib/jwt-encryption.js'

/**
 * CSRF protection middleware.
 *
 * Strategy: The CSRF secret is derived from the authenticated user's ID
 * (or 'anonymous' for unauthenticated requests) using HMAC-SHA256.
 * No csrfSessionId cookie is needed. The frontend reads the derived
 * CSRF token from API responses (/api/csrf-token, /api/auth/login, /api/auth/status).
 */

const tokens = new csrf() as any

export { tokens }

// `csrf@3.1.0` creates salted tokens that remain verifiable against the derived
// user secret (create/verify take no options object — the frontend caches and
// sends the token on each state-changing request via X-CSRF-Token).
export function createReusableToken(secret) {
  return tokens.create(secret)
}

export function verifyReusableToken(secret, token) {
  return tokens.verify(secret, token)
}

/**
 * Derive a CSRF secret from a user object.
 * Same user ID always produces the same secret (deterministic).
 *
 * SECURITY (S-5): env-based accounts (admin/editor) have id:null. Falling back
 * to 'anonymous' for them gave the two most privileged accounts the SAME CSRF
 * secret as any anonymous visitor — the token layer provided no per-user
 * binding exactly where it mattered. Fall back to the username so every
 * account (DB or env) derives a distinct, stable secret.
 * @param {object} user - User object with id (and username) property, or null/undefined
 * @returns {string} Base64-encoded HMAC secret
 */
export function deriveCSRFSecretFromUser(user) {
  const identity = user?.id ?? user?.username ?? 'anonymous'
  return crypto.createHmac('sha256', config.csrfSecret)
    .update(identity.toString())
    .digest('base64')
}

// ── Route helpers ───────────────────────────────────────────────────────────

const SUBPATH = config.subpath
const normalizedSubpath = SUBPATH !== '/' ? SUBPATH.replace(/\/+$/, '') : ''

const matchesApiRoute = (req, route) => {
  if (!route) return false
  const { path, originalUrl } = req
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`
  if (path === route) return true
  const normalized = originalUrl?.split('?')[0]
  if (normalized === route || normalized === normalizedRoute) return true
  if (normalizedSubpath && (normalized === `${normalizedSubpath}${normalizedRoute}` || normalized === `${normalizedSubpath}${normalizedRoute}/`)) return true
  return false
}

// ── Global CSRF protection middleware ───────────────────────────────────────

export const globalCSRFProtection = (req, res, next) => {
  // Skip CSRF for GET requests (read-only operations)
  if (req.method === 'GET') return next()

  // Skip CSRF for login endpoint (needs to issue CSRF token)
  if (matchesApiRoute(req, '/api/auth/login')) return next()

  // Skip CSRF for token refresh: the httpOnly SameSite=strict refreshToken
  // cookie IS the CSRF boundary here (cross-site requests never carry it),
  // and the endpoint only rotates the caller's own session — no state or
  // privilege change. Requiring a CSRF token would break the SPA's
  // auto-refresh (it has no token to send once the access token expired).
  if (matchesApiRoute(req, '/api/auth/refresh')) return next()

  // Skip CSRF for public CSRF token endpoint
  if (matchesApiRoute(req, '/api/csrf-token')) return next()

  // Skip CSRF for CSP violation reports (browsers don't send CSRF tokens)
  if (matchesApiRoute(req, '/api/csp-report')) return next()

  // Skip CSRF for non-authenticated users on logout
  if (matchesApiRoute(req, '/api/auth/logout') && !req.cookies.authToken) return next()

  // No exemption for /api/devices/register: it used to be skipped for callers
  // without an authToken cookie because the route accepted anonymous writes.
  // The route now requires an editor session, which can always present the
  // csrfToken handed out by POST /api/auth/login or GET /api/auth/status.

  // Derive the CSRF identity from the auth token without mutating `req.user`
  // (route-level authenticateToken/checkAuth performs full revocation checks).
  let csrfUser = req.user
  if (!csrfUser) {
    let token = req.cookies.authToken
      || (req.headers['authorization'] && req.headers['authorization'].split(' ')[1])

    if (token) {
      if (req.cookies.authToken && token === req.cookies.authToken) {
        const raw = readToken(token)
        if (raw) token = raw
      }
      try {
        const user = verifyToken(token)
        // verifyToken returns null for invalid/expired tokens — guard before .type access
        if (user && user.type === 'access') {
          csrfUser = user
        }
      } catch { /* invalid token — authenticateToken will reject later */ }
    }
  }

  // Apply CSRF validation for all other state-changing operations
  const csrfToken = req.get('X-CSRF-Token') || req.body?._csrf

  const secret = deriveCSRFSecretFromUser(csrfUser || { id: 'anonymous' })

  if (!csrfToken || !verifyReusableToken(secret, csrfToken)) {
    return res.status(403).json({
      error: 'Invalid CSRF token',
      csrfRequired: true
    })
  }

  next()
}
