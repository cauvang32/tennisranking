import crypto from 'crypto'
import { resolve } from 'path'

/**
 * Validate that a resolved file path stays within a allowed base directory.
 * Returns the resolved path if safe, or null if it escapes the base.
 * Defense-in-depth against path traversal via tampered DB values.
 * @param {string} basePath - The allowed root directory (e.g. project root)
 * @param {string} relativePath - The relative path from DB/config
 * @returns {string|null} Resolved path if contained, null otherwise
 */
export const validateFilePath = (basePath, relativePath) => {
  if (!relativePath || typeof relativePath !== 'string') return null
  const fullPath = resolve(basePath, relativePath)
  const resolvedBase = resolve(basePath)
  if (!fullPath.startsWith(resolvedBase + '/') && fullPath !== resolvedBase) {
    return null
  }
  return fullPath
}

// Timing-safe string comparison to prevent timing attacks
export const timingSafeCompare = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false
  }
  // Use same-length comparison to prevent timing leak
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) {
    // Compare against self to maintain constant time
    crypto.timingSafeEqual(bufA, bufA)
    return false
  }
  return crypto.timingSafeEqual(bufA, bufB)
}

/**
 * Strip credentials from a connection URL before logging it.
 * REDIS_URL/DATABASE_URL may embed a password (e.g. redis://:pw@host), and
 * startup logs land in PM2/journald/CI output where that password must not sit.
 * @param {string} url - Connection URL to sanitize
 * @returns {string} The URL with any password replaced by a placeholder
 */
export const redactUrlCredentials = (url) => {
  const value = String(url ?? '')
  try {
    const parsed = new URL(value)
    if (parsed.password) parsed.password = 'redacted'
    return parsed.toString()
  } catch {
    // Unparseable (custom scheme or malformed) — still drop a "user:pass@" prefix.
    return value.replace(/\/\/[^/@]*@/, '//')
  }
}

export const createSecurityHelpers = ({
  jwtSecret,
  csrfSecret,
  cookieDefaults,
  cookiePaths
}) => {
  if (!jwtSecret) throw new Error('jwtSecret is required')
  if (!csrfSecret) throw new Error('csrfSecret is required')

  // The scrypt-derived JWT encryption key used to be computed here; it moved to
  // lib/jwt-encryption.ts together with the AES-GCM helpers, and this module keeps
  // only the cookie/CSRF plumbing. The guard stays: a missing secret must fail at
  // startup, not on the first login.
  const withCookieDefaults = (options = {}) => ({
    ...cookieDefaults,
    path: '/',
    ...options
  })

  const clearCookieAllPaths = (res, name, extraOptions = {}) => {
    cookiePaths.forEach((path) => {
      res.clearCookie(name, {
        ...cookieDefaults,
        httpOnly: true,
        path,
        ...extraOptions
      })
    })
  }

  // Identity must resolve exactly like middleware/csrf.ts does: the global CSRF
  // middleware verifies against its own derivation, so any divergence here hands
  // out a token the middleware then rejects. Env-based accounts (admin/editor)
  // carry id: null, and falling back to 'anonymous' for them gave the two most
  // privileged accounts the same secret as any anonymous visitor.
  //
  // The `csrfSessionId` machinery that used to sit beside this function
  // (generateSessionId / deriveCSRFSecret / issueCSRFCookie / ensureCSRFCookie /
  // regenerateSession / verifyCSRFToken) was dead — no such cookie is set or read
  // anywhere — and it is what the mobile handoff doc described as a requirement.
  const deriveCSRFSecretFromUser = (user) => {
    const identity = user?.id ?? user?.username ?? 'anonymous'
    return crypto.createHmac('sha256', csrfSecret)
      .update(identity.toString())
      .digest('base64')
  }

  return {
    withCookieDefaults,
    clearCookieAllPaths,
    deriveCSRFSecretFromUser,
    timingSafeCompare
  }
}
