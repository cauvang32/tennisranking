import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import type { Algorithm, JwtPayload, SignOptions, VerifyOptions } from 'jsonwebtoken'
import config from '../config/env.js'
import { timingSafeCompare } from './security-helpers.js'

/**
 * Token generation and migration helper.
 *
 * Signing algorithm:
 *   - RS256 (asymmetric) when RSA_PRIVATE_KEY + RSA_PUBLIC_KEY are set
 *     (2026 OWASP recommendation for long-lived tokens).
 *   - HS256 (symmetric) as fallback when only JWT_SECRET is set.
 *
 * Encryption (legacy token migration):
 *   - GCM 3-part format (current): AES-256-GCM with scrypt key derivation
 *   - CBC 2-part format (legacy, deprecated): AES-256-CBC with scrypt key derivation
 *     The legacy CBC path is deprecated and will be removed in a future version.
 *     Existing CBC tokens will continue to work until all tokens are rotated.
 *
 * - generateToken() / generateRefreshToken() — sign with the configured algorithm.
 * - readToken() — migration helper that decrypts legacy AES-wrapped tokens
 *   (GCM 3-part or CBC 2-part format) and passes through raw JWTs unchanged.
 */

/**
 * Migration helper: decrypt legacy encrypted tokens, or pass through raw JWTs.
 * Keeps the scrypt key computation scoped here so it is not exported.
 * @param {string} encryptedOrRaw - Encrypted token (old format) or raw JWT
 * @returns {string|null} Decrypted / raw JWT, or null for truly invalid input
 */
export function readToken(encryptedOrRaw) {
  if (!encryptedOrRaw || typeof encryptedOrRaw !== 'string') return null

  // Pass through raw JWT (starts with eyJ header)
  if (encryptedOrRaw.startsWith('eyJ')) return encryptedOrRaw

  try {
    const parts = encryptedOrRaw.split(':')

    // Legacy CBC format removed — all tokens have been rotated to GCM.
    // If a legacy token appears, it will be rejected and the user must re-login.

    // Current GCM format (3 parts: iv:ciphertext:authTag)
    if (parts.length === 3) {
      const [ivHex, encrypted, authTagHex] = parts
      // Strictly validate 12-byte GCM nonce (24 hex), 16-byte auth tag (32 hex),
      // and bounded even-length hex ciphertext before deriving key or decrypting.
      if (
        !/^[0-9a-f]{24}$/i.test(ivHex) ||
        !/^[0-9a-f]{32}$/i.test(authTagHex) ||
        !encrypted ||
        encrypted.length > 8192 ||
        encrypted.length % 2 !== 0 ||
        !/^[0-9a-f]+$/i.test(encrypted)
      ) {
        return null
      }
      const key = getCachedScryptKey()
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'))
      decipher.setAuthTag(Buffer.from(authTagHex, 'hex'))
      return decipher.update(encrypted, 'hex', 'utf8') + decipher.final('utf8')
    }

    return null // unrecognized format
  } catch {
    // The input is an attacker-supplied cookie, and a malformed IV or auth tag
    // makes node quote the offending bytes (`unable to authenticate … for 'aa'`).
    // Failure here is expected for stale or forged tokens, so log a fixed string
    // instead of copying attacker-controlled text into the log stream.
    console.warn('readToken: token could not be decrypted — treated as signed out')
    return null
  }
}

// Cache the scrypt-derived key for legacy token decryption.
// Computed once at module load time instead of per-request.
let _scryptKeyCache = null

/**
 * Compute and cache the scrypt-derived key for legacy token decryption.
 * The key is derived from JWT_SECRET + static salt, cached indefinitely.
 */
function getCachedScryptKey() {
  if (!_scryptKeyCache) {
    _scryptKeyCache = crypto.scryptSync(config.jwtSecret, 'jwt-salt', 32)
  }
  return _scryptKeyCache
}

/**
 * Get the signing key for JWT generation.
 * Returns the RSA private key (for RS256) or JWT_SECRET (for HS256).
 */
/**
 * Get the signing key and algorithm for JWT generation.
 * Returns { key, algorithm } so callers always use a consistent pair.
 * Falls back to HS256 when the RSA key is invalid or missing.
 */
function getSigningKey() {
  if (config.rsaPrivateKey && config.rsaPublicKey) {
    try {
      // Format RSA private key for jsonwebtoken (handle PEM header/newlines)
      const raw = config.rsaPrivateKey.trim()
      const keyObj = raw.startsWith('-----BEGIN') ? raw : crypto.createPrivateKey({
        key: raw,
        format: 'pem'
      })
      return { key: keyObj, algorithm: 'RS256' }
    } catch {
      // Invalid/incomplete RSA key — fall back to HS256
      console.warn('⚠️ RSA_PRIVATE_KEY is not a valid key, falling back to HS256')
    }
  }
  return { key: config.jwtSecret, algorithm: 'HS256' }
}

// Bounded 2-slot cache ('admin' / 'editor') so key-stretched scrypt derivation
// runs once per credential value instead of per request.
const systemAccountVersionCache = new Map<string, { username: string; password: string; version: string }>()

export function getSystemAccountAuthVersion(username) {
  if (typeof username !== 'string') return null
  const account = username === config.admin.username
    ? { role: 'admin', password: config.admin.password, enabled: !config.disableEnvAdmin }
    : username === config.editor.username
      ? { role: 'editor', password: config.editor.password, enabled: !config.disableEnvEditor }
      : null
  if (!account) return null

  const passwordStr = String(account.password || '')
  const cached = systemAccountVersionCache.get(account.role)
  if (cached && cached.username === username && cached.password === passwordStr) {
    return { role: account.role, enabled: account.enabled, version: cached.version }
  }

  // Derive with scrypt (memory-hard KDF) using a secret-bound salt so JWT
  // claims never expose a fast password hash even if JWT_SECRET is compromised.
  const salt = crypto.createHmac('sha256', config.jwtSecret)
    .update(`sys-auth-v1:${username}:${account.role}`)
    .digest()
  const version = crypto.scryptSync(passwordStr, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex')
  systemAccountVersionCache.set(account.role, { username, password: passwordStr, version })
  return { role: account.role, enabled: account.enabled, version }
}

export function isSystemAccountCurrent(user) {
  if (!user || user.id) return true
  const account = getSystemAccountAuthVersion(user.username)
  if (!account) {
    // Reject any renamed system-account token everywhere, and reject any unknown
    // id-less token unconditionally in production.
    return !config.isProduction && !user.systemAccountVersion
  }
  if (!account.enabled || user.role !== account.role) return false
  if (typeof user.systemAccountVersion !== 'string') return false
  return timingSafeCompare(user.systemAccountVersion, account.version)
}

/**
 * Generate a short-lived access token.
 * Uses RS256 (asymmetric) when RSA keys are configured, HS256 otherwise.
 */
export function generateToken(user) {
  if (!user?.role || typeof user.role !== 'string') {
    throw new Error('User role is required to generate an access token')
  }
  const { key, algorithm } = getSigningKey()
  return jwt.sign(
    {
      id: user.id || null,
      username: user.username,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion ?? user.token_version ?? 0,
      ...(user.systemAccountVersion ? { systemAccountVersion: user.systemAccountVersion } : {}),
      type: 'access'
    },
    key,
    {
      expiresIn: config.jwtAccessTokenExpiry,
      algorithm,
      issuer: config.jwtIssuer,
      audience: config.jwtAudience
    } as SignOptions
  )
}

/**
 * Generate a long-lived refresh token.
 * Uses RS256 (asymmetric) when RSA keys are configured, HS256 otherwise.
 */
export function generateRefreshToken(user) {
  if (!user?.role || typeof user.role !== 'string') {
    throw new Error('User role is required to generate a refresh token')
  }
  const { key, algorithm } = getSigningKey()
  return jwt.sign(
    {
      id: user.id || null,
      username: user.username,
      role: user.role,
      tokenVersion: user.tokenVersion ?? user.token_version ?? 0,
      ...(user.systemAccountVersion ? { systemAccountVersion: user.systemAccountVersion } : {}),
      type: 'refresh',
      jti: crypto.randomUUID()
    },
    key,
    {
      expiresIn: config.jwtRefreshTokenExpiry,
      algorithm,
      issuer: config.jwtIssuer,
      audience: config.jwtAudience
    } as SignOptions
  )
}

/**
 * Get the verification key for JWT verification.
 * Returns the RSA public key (for RS256) or JWT_SECRET (for HS256).
 * Supports dual verification during transition: tries RS256 first, then HS256.
 */
export function getVerificationKeys() {
  const keys = []
  if (config.rsaPublicKey) {
    try {
      const raw = config.rsaPublicKey.trim()
      keys.push(raw.startsWith('-----BEGIN') ? raw : crypto.createPublicKey({
        key: raw,
        format: 'pem'
      }).export({ format: 'pem', type: 'spki' }))
    } catch {
      // Invalid public key — skip, will fall back to HS256
    }
  }
  if (config.jwtSecret) {
    keys.push(config.jwtSecret)
  }
  return keys
}

/**
 * Verify a JWT enforcing the active signing algorithm.
 * When RS256 is active (both RSA keys configured), HS256 tokens are rejected
 * to prevent symmetric-secret downgrade attacks unless JWT_ALLOW_HS256_FALLBACK=true
 * is explicitly set during a migration window.
 * @param {string} token - Raw JWT string
 * @returns {object|null} Decoded payload, or null if invalid
 */
export function verifyToken(token): JwtPayload | null {
  try {
    const decoded = jwt.decode(token, { complete: true })
    const algorithm = decoded?.header?.alg
    if (algorithm !== 'HS256' && algorithm !== 'RS256') return null

    const rs256Active = Boolean(config.rsaPrivateKey && config.rsaPublicKey)
    const allowHs256Fallback = process.env.JWT_ALLOW_HS256_FALLBACK === 'true'
    if (rs256Active && algorithm === 'HS256' && !allowHs256Fallback) {
      return null
    }

    const verifyOpts: VerifyOptions = {
      algorithms: [algorithm as Algorithm],
      issuer: config.jwtIssuer,
      audience: config.jwtAudience
    }
    if (algorithm === 'HS256') {
      const verified = jwt.verify(token, config.jwtSecret, verifyOpts)
      return typeof verified === 'string' ? null : verified
    }
    if (algorithm === 'RS256' && config.rsaPublicKey) {
      const verified = jwt.verify(token, getVerificationKeyForVerify(), verifyOpts)
      return typeof verified === 'string' ? null : verified
    }
    return null
  } catch {
    return null
  }
}

/**
 * Get the appropriate key for verification based on configured algorithm.
 */
function getVerificationKeyForVerify() {
  if (config.rsaPublicKey) {
    try {
      const raw = config.rsaPublicKey.trim()
      return raw.startsWith('-----BEGIN') ? raw : crypto.createPublicKey({
        key: raw,
        format: 'pem'
      }).export({ format: 'pem', type: 'spki' })
    } catch {
      // Invalid public key — fall through to HS256
    }
  }
  // Fallback: if only the private key is configured (RSA key pair files
  // may be split across systems), derive the public key from it.
  if (config.rsaPrivateKey) {
    try {
      const raw = config.rsaPrivateKey.trim()
      const keyObj = raw.startsWith('-----BEGIN') ? raw : crypto.createPrivateKey({
        key: raw,
        format: 'pem'
      })
      return crypto.createPublicKey(keyObj).export({ format: 'pem', type: 'spki' })
    } catch {
      // Invalid private key — fall through to HS256
    }
  }
  return config.jwtSecret
}
