/**
 * 🎾 Tennis Ranking System — Server Entry Point
 *
 * This file is the thin orchestration layer. All logic is delegated to:
 *   config/     — environment, cookie, CORS settings
 *   lib/        — Redis cache, JWT encryption, security helpers
 *   middleware/  — auth, CSRF, compression, rate limiting
 *   routes/     — API routes grouped by domain
 *
 * Runs identically under: bare-metal node, PM2 cluster, or Docker.
 */

// O4: Set maxListeners on the global default to 100 to prevent ioredis socket
// warnings (each in-flight Redis command adds a 'timeout' listener). Scoped to
// the global default rather than per-instance to cover all Redis connections.
// In a production app with many EventEmitters, this could mask real leaks —
// but for this small app surface, the trade-off is acceptable.
import { EventEmitter } from 'events'
(EventEmitter as any).initAsyncHooks = undefined // suppress deprecation warning
EventEmitter.defaultMaxListeners = 100

import express from 'express'
import type { Response } from 'express'
import { join } from 'path'
import cors from 'cors'
import helmet from 'helmet'
import bcrypt from 'bcrypt'
import cookieParser from 'cookie-parser'
import { validationResult } from 'express-validator'

// ── Internal modules ────────────────────────────────────────────────────────
import config from './config/env.js'
import { withCookieDefaults, clearCookieAllPaths } from './config/cookie.js'
import { generateToken, generateRefreshToken, readToken } from './lib/jwt-encryption.js'
import { globalCSRFProtection, deriveCSRFSecretFromUser, createReusableToken, verifyReusableToken } from './middleware/csrf.js'
import { createCompressionMiddleware } from './middleware/compression.js'
import {
  applyGlobalRateLimiting, logRateLimitConfig, disconnectRateLimitRedis,
  initRateLimitRedis,
  refreshLimiter, initLimiter, smartApiLimiter, conditionalRateLimit,
  createLimiter, updateLimiter, deleteLimiter, exportLimiter, criticalLimiter, loginLimiter, deviceRegisterLimiter, cspReportLimiter
} from './middleware/rate-limiter.js'
import { buildAuthMiddleware, invalidateTokenVersionCache, invalidateLocalTokenVersionCache, setTokenVersionInvalidationPublisher } from './middleware/auth.js'
import { privateApiCacheControl } from './middleware/api-cache-control.js'
import { createTimeoutMiddleware, mapDatabaseError, sendError } from './utils/async-handler.js'
import RedisCache from './lib/redis-cache.js'
import TennisDatabase from './databases/postgresql/index.js'
import { createPushSender } from './lib/push-sender.js'
import { redactUrlCredentials } from './lib/security-helpers.js'
import { createCorsPolicy } from './lib/cors-policy.js'
import { logAccess } from './access-logger.js'
import { uploadRoot } from './lib/upload-storage.js'

// Route factories
import { createPlayerRouter } from './routes/players.js'
import { createSeasonRouter } from './routes/seasons.js'
import { createMatchRouter } from './routes/matches.js'
import { createRankingRouter } from './routes/rankings.js'
import { createExportRouter } from './routes/export.js'
import { createAuthRouter } from './routes/users.js'
import { createAdminRouter } from './routes/admin.js'
import { createBackupRouter } from './routes/backup.js'
import { createHealthRouter } from './routes/health.js'
import { createSystemRouter } from './routes/system.js'
import { createDeviceRouter } from './routes/devices.js'
import { createInlineAuthRouter } from './routes/auth-inline.js'
import { createImageRouter } from './routes/images.js'
import { createCupRouter } from './routes/cups.js'

// ── Bootstrap ───────────────────────────────────────────────────────────────

const distDirectory = join(process.cwd(), 'dist')

const app = express()
const PORT = config.port
const SUBPATH = config.subpath
// L1: Hoist subpathNorm to module scope — computed once, reused in two middleware locations
const subpathNorm = SUBPATH.endsWith('/') ? SUBPATH.slice(0, -1) : SUBPATH
const isDevelopment = config.isDevelopment
const allowRasterUpload = (req, res, next) => {
  if (!/\.(png|jpe?g|webp|gif)$/i.test(req.path)) {
    return res.status(404).json({ error: 'File not found' })
  }
  next()
}

console.log('🎯 Server subpath configuration:', SUBPATH)
console.log('🔧 Environment:', config.nodeEnv)

// ── Hash passwords on startup ───────────────────────────────────────────────

const hashedAdminPassword = await bcrypt.hash(config.admin.password, config.bcryptRounds)
const hashedEditorPassword = await bcrypt.hash(config.editor.password, config.bcryptRounds)

// ── Database & Cache ────────────────────────────────────────────────────────

const db = new TennisDatabase()
const dbReady = await db.init()
if (!dbReady) {
  console.warn('⚠️  PostgreSQL unavailable at startup - server will keep retrying in the background')
}

const rankingsCache = new RedisCache({
  redisUrl: config.redisUrl,
  ttl: config.cacheTtlSeconds,
  devLogging: isDevelopment,
  maxKeySize: 256 * 1024
})
rankingsCache.db = db

// One-time check for expired seasons at startup (previously per-request in seasons routes).
if (db.pool) {
  try {
    const expiredSeasons = await db.checkAndEndExpiredSeasons()
    if (expiredSeasons.length > 0) {
      console.log(`🏁 Auto-ended ${expiredSeasons.length} expired season(s) at startup`)
      await rankingsCache.invalidateOnSeasonChange()
    }
  } catch (err) {
    console.error('❌ Startup expired-season check failed:', err.message)
  }
}

try {
  const redisConnected = await rankingsCache.connect()
  if (redisConnected) {
    console.log('✅ Redis cache initialized')
    if (db.pool) await rankingsCache.subscribeToDbChanges(db.pool)
  } else {
    console.warn('⚠️  Redis connection failed - cache will operate in degraded mode')
    // Still subscribe to PostgreSQL LISTEN/NOTIFY for cross-worker token revocation
    if (db.pool) await rankingsCache.subscribeToDbChanges(db.pool)
  }
} catch (error) {
  console.error('❌ Redis initialization failed:', error.message)
  console.warn('⚠️  Server starting without Redis cache')
}

// Cross-worker tokenVersion cache invalidation via PostgreSQL NOTIFY.
rankingsCache.on('tokenVersionInvalidate', (userId) => {
  invalidateLocalTokenVersionCache(userId)
})
if (db.pool) {
  setTokenVersionInvalidationPublisher((userId) => {
    db.query(
      "SELECT pg_notify('cache_invalidation', $1)",
      [JSON.stringify({ table: 'users', action: 'TOKEN_INVALIDATE', id: userId })]
    ).catch(() => {})
  })
}

// Initialize rate limiter Redis client (must connect before accepting requests)
await initRateLimitRedis()

try {
  await rankingsCache.clearAndPreload(db)
} catch (error) {
  console.error('❌ Initial cache setup failed:', error.message)
  console.warn('⚠️  Server starting with empty cache - first requests will be slower')
}

// Periodic cache check
const cacheCheckInterval = setInterval(async () => {
  try {
    await rankingsCache.preloadCommonData(db)
    const stats = rankingsCache.getStats()
    if (stats.hits + stats.misses > 0) {
      console.log(`📊 Cache Stats: ${stats.hitRate} hit rate, connected: ${stats.isConnected}`)
    }
  } catch (error) {
    console.error('❌ Periodic cache check failed:', error.message)
  }
}, config.cachePreloadInterval)
cacheCheckInterval.unref()

// ── FCM push notifications ──────────────────────────────────────────────────
// Disabled/no-op if FIREBASE_SERVICE_ACCOUNT_PATH is unset or unreadable.
// Wrapped to mirror the redis init pattern above: a real firebase-admin failure
// (native binding mismatch, malformed service-account JSON, etc.) degrades to
// a warning rather than crashing startup.
let pushSender
try {
  pushSender = await createPushSender({ db })
} catch (error) {
  console.error('📵 FCM init threw unexpectedly, push notifications disabled:', error.message)
  pushSender = { enabled: false, sendMatch: async () => {}, sendSeason: async () => {}, close: async () => {} }
}
app.locals.pushSender = pushSender

// Daily cleanup of FCM tokens not refreshed in 60 days.
// Run once at startup so freshly-stale tokens from prior deploys are reaped
// immediately (not after a 24h wait), then schedule the daily cadence.
// The null-pool guard makes this safe even when DB init failed at boot.
const runDeviceCleanup = async () => {
  if (!db.pool) return
  try {
    const removed = await db.deleteStaleDevices(config.fcm.tokenRetentionDays)
    if (removed > 0) console.log(`🧹 Removed ${removed} stale FCM device token(s) (retention: ${config.fcm.tokenRetentionDays}d)`)
  } catch (error) {
    console.error('❌ Stale device cleanup failed:', error.message)
  }
}
runDeviceCleanup()
const deviceCleanupInterval = setInterval(runDeviceCleanup, 24 * 60 * 60 * 1000)
deviceCleanupInterval.unref()

// ── Security helpers ────────────────────────────────────────────────────────

function formatSecureTimestamp(date = new Date()) {
  return date.toISOString()
}

function sanitizeResponse(data) {
  if (typeof data === 'object' && data !== null) {
    // Handle Date objects from PostgreSQL — convert to ISO string
    if (data instanceof Date) return data.toISOString()
    if (Array.isArray(data)) return data.map(sanitizeResponse)
    const sanitized = {}
    for (const [key, value] of Object.entries(data)) {
      if ((key === 'created_at' || key === 'updated_at' || key === 'timestamp') && typeof value === 'number') {
        sanitized[key] = new Date(value * 1000).toISOString()
      } else if (value instanceof Date) {
        sanitized[key] = value.toISOString()
      } else if (typeof value === 'object' && value !== null) {
        sanitized[key] = sanitizeResponse(value)
      } else {
        sanitized[key] = value
      }
    }
    return sanitized
  }
  return data
}

// ── Build auth middleware with security helpers ─────────────────────────────

const securityForAuth = {
  clearCookieAllPaths,
  readToken,
  deriveCSRFSecretFromUser
}

const { authenticateToken, checkAuth, requireAdmin, requireEditor } = buildAuthMiddleware({
  security: securityForAuth,
  db
})

// ── Middleware stack ─────────────────────────────────────────────────────────

// Trust proxy
if (config.trustProxy) {
  app.set('trust proxy', config.trustProxyHops)
  console.log(`🔗 Trust proxy enabled (${config.trustProxyHops} trusted hop(s))`)
} else {
  app.set('trust proxy', false)
  console.log('🔧 Trust proxy disabled - development mode')
}

// Helmet security headers
// xssFilter removed: deprecated in helmet 7.x and redundant with CSP
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "https://fonts.googleapis.com"],
      scriptSrc: ["'self'", "https://static.cloudflareinsights.com"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"], mediaSrc: ["'self'"], frameSrc: ["'none'"],
      baseUri: ["'self'"],
      fontSrc: ["'self'", "data:", "https://fonts.gstatic.com"],
      formAction: ["'self'"], frameAncestors: ["'none'"],
      scriptSrcAttr: ["'none'"], upgradeInsecureRequests: [],
      workerSrc: ["'none'"], manifestSrc: ["'self'"], childSrc: ["'none'"],
      reportUri: ['/api/csp-report']
    }
  },
  crossOriginEmbedderPolicy: false,
  hsts: { maxAge: 63072000, includeSubDomains: true, preload: true },
  permissionsPolicy: {
    camera: [], microphone: [], geolocation: [], gyroscope: [],
    magnetometer: [], usb: [], autoplay: [], payment: [],
    pictureInPicture: [], accelerometer: [], ambientLightSensor: [],
    displayCapture: [], documentDomain: [], encryptedMedia: [],
    executionWhileNotRendered: [], executionWhileOutOfViewport: [],
    fullscreen: ["'self'"], midi: [], navigationOverride: [],
    notifications: [], oversizedImages: [], publicKeyCredentialsGet: [],
    pushMessaging: [], screenWakeLock: [], syncScript: [], syncXhr: [],
    unsizedMedia: [], webShare: [], xrSpacialTracking: []
  },
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  noSniff: true, frameguard: { action: 'deny' }
} as any))

// Path-specific middleware below is keyed by exact path, but a request reaches
// this app either already stripped (`/api/...`, when the proxy removes the
// subpath) or still prefixed (`/tennis/api/...`). Use `subpathNorm` (no trailing
// slash) so we never produce double-slash patterns like `/tennis//api/...`.
const apiPathVariants = (routePath: string) =>
  subpathNorm && subpathNorm !== '/' ? [`${subpathNorm}${routePath}`, routePath] : [routePath]

// Rate limiting (mount smartApiLimiter on both stripped and subpath-prefixed API roots)
logRateLimitConfig()
applyGlobalRateLimiting(app, apiPathVariants('/api'))

// CORS — tie dev-origin allowance to explicit env var, not NODE_ENV
const allowDevOrigins = (() => {
  const raw = process.env.ALLOW_DEV_ORIGINS
  if (raw !== undefined) {
    const n = raw.toString().trim().toLowerCase()
    return n === 'true' || n === '1' || n === 'yes'
  }
  return isDevelopment
})()
// The cors package's origin callback receives only (origin, callback) — no
// request — so the request Host is captured in a preceding middleware to
// detect same-origin requests (the compiled server serving its own SPA on the
// same host:port must never be blocked, in any mode). createCorsPolicy only
// trusts a Host that matches a host this deployment is reachable on.
const corsPolicy = createCorsPolicy({
  allowedOrigins: config.allowedOrigins,
  publicDomain: config.publicDomain,
  allowDevOrigins,
  isProduction: config.isProduction,
  debug: isDevelopment
})
app.use(corsPolicy.captureRequestHost)
const corsOptions = {
  origin: corsPolicy.resolveOrigin,
  credentials: true,
  optionsSuccessStatus: 200
}
app.use(cors(corsOptions))

// Cookie parser
app.use(cookieParser())

// Compression (Brotli + gzip)
const [brotliMiddleware, gzipMiddleware] = createCompressionMiddleware()
app.use(brotliMiddleware)
app.use(gzipMiddleware)

const useJsonLimit = (routePath: string, limit: string, type?: string | string[]) => {
  const opts = type ? { limit, type } : { limit }
  for (const variant of apiPathVariants(routePath)) {
    app.use(variant, express.json(opts))
  }
}

// Request timeout (skip SSE — it's a long-lived connection)
const _timeoutMw = createTimeoutMiddleware(config.requestTimeoutMs)
for (const apiRoot of apiPathVariants('/api')) {
  app.use(apiRoot, (req, res, next) => {
    if (req.path === '/events') return next()
    // AI provider calls have a 60s AbortSignal timeout; give the socket a small
    // cleanup margin without allowing multi-minute connection exhaustion.
    if (req.path === '/matches/parse-image') {
      req.socket.setTimeout(75000)
      return next()
    }
    _timeoutMw(req, res, next)
  })
}

// Route-specific limits must run before the global parser. A later parser
// cannot increase the limit after the request stream has been consumed.
useJsonLimit('/api/restore', '50mb')
useJsonLimit('/api/matches/parse-image', '12mb')
// SECURITY (S-3): the CSP report endpoint is anonymous + CSRF-exempt, so its
// 1kb limit must be enforced here across all CSP report content types.
useJsonLimit('/api/csp-report', '1kb', ['application/json', 'application/csp-report', 'application/reports+json'])

// Body parsing
app.use(express.json({ limit: '1mb' }))

// Static files (production only)
if (!isDevelopment) {
  app.use(SUBPATH, express.static(distDirectory, {
    setHeaders: (res, filePath) => {
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('X-Frame-Options', 'DENY')
      const lp = filePath.toLowerCase()
      if (lp.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
      } else if (/\.(js|css|mjs|cjs|svg|png|jpg|jpeg|gif|ico|webp|avif|woff|woff2|ttf)$/i.test(lp)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
      } else {
        res.setHeader('Cache-Control', 'public, max-age=86400')
      }
    }
  }))
  console.log(`📁 Static files served from: ${SUBPATH}`)

  // Serve uploaded images with long cache headers + content guard (S3).
  // SECURITY (S1/S3): uploads are viewable by anyone, so the write routes are
  // admin-only and everything served here is constrained: the upload pipeline
  // rejects SVG (embedded script/executable content is a stored-XSS vector),
  // allowRasterUpload blocks non-raster paths, and the header below neutralises
  // any .svg that predates the fix.
  // The old gate on this mount read req.isAuthenticated, which no earlier
  // middleware populated for this path, so it was dead code that 401'd every
  // request. Images are public content, so the mount is now open on purpose;
  // the same bytes are already served by the public /api image routes.
  app.use('/uploads', allowRasterUpload)
  app.use('/uploads', express.static(uploadRoot, {
    maxAge: '365d',
    setHeaders: (res, filePath) => {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
      // SECURITY: Block SVG execution even if file exists (defense-in-depth).
      // An SVG uploaded before this fix was applied could still be on disk.
      if (filePath.toLowerCase().endsWith('.svg')) {
        res.setHeader('Content-Type', 'text/plain')
      } else {
        res.setHeader('X-Content-Type-Options', 'nosniff')
      }
    }
  }))
  console.log('📁 Upload directory served at /uploads (public read, admin-only writes)')
} else {
  console.log('🚧 Development mode: Static files handled by Vite')
  // Serve uploads in dev with the same rules as production, so behaviour does
  // not diverge between the two environments.
  app.use('/uploads', allowRasterUpload)
  app.use('/uploads', express.static(uploadRoot, {
    maxAge: '0',
    setHeaders: (res, filePath) => {
      res.setHeader('Cache-Control', 'public, no-cache')
      // SECURITY (S3): Block SVG execution even in dev (defense-in-depth)
      if (filePath.toLowerCase().endsWith('.svg')) {
        res.setHeader('Content-Type', 'text/plain')
      } else {
        res.setHeader('X-Content-Type-Options', 'nosniff')
      }
    }
  }))
}

// Subpath API normalisation (production + development)
// Strips the configured subpath (e.g. /tennis) from incoming API requests so that
// routes defined as /api/... work regardless of whether the client includes the
// subpath prefix.
if (SUBPATH !== '/') {
  // SUBPATH is normalized to always end with '/' (e.g. /tennis/).
  // Strip the trailing slash for URL matching to avoid double-slash mismatches.
  app.use((req, res, next) => {
    if (req.originalUrl?.startsWith(`${subpathNorm}/api`)) {
      const normalized = req.originalUrl.slice(subpathNorm.length)
      req.url = normalized.startsWith('/') ? normalized : `/${normalized}`
    }
    next()
  })
}

// Authenticated API responses must never be stored or conditionally completed
// before route-level authorization runs. Client data synchronization uses SSE.
const apiCachePaths = subpathNorm !== '/' ? [`${subpathNorm}/api`, '/api'] : ['/api']

app.use(apiCachePaths, privateApiCacheControl)

// Access logging — skip static assets, health checks, and SPA HTML to avoid
// log spam (an SPA page load can request 10+ assets, each would allocate a
// 60-property object and write to disk).
const isLoggablePath = (p) => {
  if (!p) return false
  if (p === '/health' || p.startsWith('/health')) return false
  if (p === '/favicon.ico' || p.endsWith('/favicon.ico')) return false
  // Normalize SUBPATH prefix for static asset match
  const stripped = SUBPATH !== '/' && p.startsWith(SUBPATH) ? p.slice(SUBPATH.length) : p
  return !/\.(js|css|mjs|cjs|map|svg|png|jpg|jpeg|gif|ico|webp|avif|woff|woff2|ttf|mp4|webm)$/i.test(stripped)
}

app.use((req, res, next) => {
  if (!isLoggablePath(req.path)) return next()
  const startTime = Date.now()
  const originalEnd = res.end
  ;(res.end as any) = function (...args: any[]) {
    logAccess(req, res, Date.now() - startTime, req.user || null)
    return (originalEnd as any).apply(res, args)
  }
  next()
})

// CSRF protection (global)
app.use(globalCSRFProtection)

// Validation middleware
const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: 'Validation failed', details: errors.array() })
  }
  next()
}

// ── SSE setup ───────────────────────────────────────────────────────────────

const sseClients = new Set<Response>()

rankingsCache.on('versionChange', (version) => {
  const payload = `data: ${JSON.stringify({ version })}\n\n`
  // Snapshot the client set and write in batches via setImmediate.
  // A synchronous loop over 1000 clients would hold the event loop until
  // the slowest socket accepts the write; batching yields between groups
  // so one slow client can't backpressure the entire broadcast.
  const clients = Array.from(sseClients)
  const BATCH_SIZE = 50
  let i = 0
  const writeBatch = () => {
    const end = Math.min(i + BATCH_SIZE, clients.length)
    while (i < end) {
      const client = clients[i++]
      try {
        client.write(payload)
        if (typeof client.flush === 'function') client.flush()
      } catch { sseClients.delete(client) }
    }
    if (i < clients.length) setImmediate(writeBatch)
  }
  setImmediate(writeBatch)
})

// ── Shared context for route factories ──────────────────────────────────────

const routeCtx = {
  db, app, rankingsCache, sseClients, pushSender,
  authenticateToken, checkAuth, requireAdmin, requireEditor,
  conditionalRateLimit, smartApiLimiter,
  refreshLimiter, initLimiter, createLimiter, updateLimiter, deleteLimiter, exportLimiter, criticalLimiter, cspReportLimiter,
  deviceRegisterLimiter,
  handleValidationErrors, sanitizeResponse, formatSecureTimestamp,
  // S5: Invalidate token version cache when user is modified/deleted
  invalidateTokenVersionCache,
  // Auth helpers for inline routes
  hashedAdminPassword, hashedEditorPassword,
  generateToken, generateRefreshToken, readToken,
  withCookieDefaults, clearCookieAllPaths, deriveCSRFSecretFromUser
}

// ── Mount routes ────────────────────────────────────────────────────────────

// Domain routes (already extracted before this refactoring)
app.use('/api/players', createPlayerRouter(routeCtx))
app.use('/api/seasons', createSeasonRouter(routeCtx))
app.use('/api/matches', createMatchRouter(routeCtx))
app.use('/api/rankings', createRankingRouter(routeCtx))
app.use('/api/export-excel', createExportRouter(routeCtx))
app.use('/api/auth', createAuthRouter(routeCtx))
app.use('/api/devices', createDeviceRouter(routeCtx))
app.use('/api/images', createImageRouter(routeCtx))
app.use('/api/cups', createCupRouter(routeCtx))

// System & admin routes (newly extracted)
app.use('/api/admin', createAdminRouter(routeCtx))
app.use('/api', createBackupRouter(routeCtx))
app.use('/', createHealthRouter(routeCtx))
const systemRouter = createSystemRouter(routeCtx)
app.use('/', systemRouter)

// ── Inline auth routes (login / logout / refresh / status) ────────────────
// Extracted from server.ts for modularity.
app.use(createInlineAuthRouter({
  db, checkAuth, hashedAdminPassword, hashedEditorPassword,
  generateToken, generateRefreshToken, readToken,
  withCookieDefaults, clearCookieAllPaths, deriveCSRFSecretFromUser,
  createReusableToken, verifyReusableToken,
  refreshLimiter, loginLimiter, handleValidationErrors,
  invalidateTokenVersionCache
}))

// Legacy play-dates routes (frontend calls /api/play-dates directly)
app.get('/api/play-dates', checkAuth, async (req, res) => {
  try {
    const { data } = await rankingsCache.getOrSet('playdates', () => db.getPlayDates())
    res.json(data)
  } catch (error) { console.error('Error:', error); res.status(500).json({ error: 'Failed to get play dates' }) }
})

app.get('/api/play-dates/latest', checkAuth, async (req, res) => {
  try {
    const { data } = await rankingsCache.getOrSet('playdate:latest', () => db.getLatestPlayDate())
    res.json({ playDate: data })
  } catch (error) { console.error('Error:', error); res.status(500).json({ error: 'Failed to get latest play date' }) }
})

// ── Serve application ───────────────────────────────────────────────────────

if (isDevelopment) {
  app.get(SUBPATH, (_req, res) => {
    res.send(`<html><head><title>Tennis Ranking - Development</title></head><body>
      <h2>Tennis Ranking System</h2>
      <p>Development mode: Please use <a href="http://localhost:5173${SUBPATH}">http://localhost:5173${SUBPATH}</a></p>
    </body></html>`)
  })
} else {
  // Serve index.html. npmplus proxy already sets no-store headers for HTML
  // and proxy_cache off for the /tennis/ location. The no-cache header here
  // is a belt-and-suspenders approach for direct access.
  app.get(SUBPATH, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
    res.sendFile(join(distDirectory, 'index.html'))
  })
  // Express 5.x requires named splat parameter syntax: {/*splat} instead of bare *
  app.get(`${SUBPATH}{/*splat}`, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
    res.sendFile(join(distDirectory, 'index.html'))
  })
}

// Auto-redirect from domain root to subpath (controlled by ALLOW_SUBPATH_REDIRECT env).
if (config.allowSubpathRedirect) {
  app.get('/', (_req, res) => res.redirect(SUBPATH))
}

// Production 404 — Express 5.x requires named splat parameter syntax
if (!isDevelopment) {
  app.get('{/*splat}', (_req, res) => res.status(404).json({ error: 'Not found' }))
}

// Global error handler
// SECURITY (S-4): map client-caused errors to 4xx. Malformed JSON bodies and
// multer rejections (e.g. invalid upload type) were previously reported as
// 500, masking client errors and polluting server-error monitoring.
app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    console.warn('Request parse error:', err.message)
    if (!res.headersSent) return res.status(400).json({ error: 'Invalid request body' })
  }
  // body-parser limit exceeded (per-route or global) — client error, not a crash
  if (err?.type === 'entity.too.large') {
    console.warn('Request body too large:', err.message)
    if (!res.headersSent) return res.status(413).json({ error: 'Request body too large' })
  }
  if (err?.name === 'MulterError' || /Invalid image type|content does not match an allowed image|Unsupported backup file type/i.test(err?.message || '')) {
    console.warn('Upload rejected:', err.message)
    if (!res.headersSent) return res.status(400).json({ error: err.message || 'Invalid upload' })
  }
  // Out-of-range ids and impossible dates reach Postgres as SQLSTATE 22xxx/23xxx
  // and used to be reported — and logged — as server faults. They are client
  // mistakes; the driver text is kept out of the response on purpose.
  const dbError = mapDatabaseError(err)
  if (dbError) {
    const safePath = String(_req.path || '').replace(/[\r\n\x00-\x1f\x7f]/g, '_').slice(0, 200)
    console.warn(`Client-caused database error (${err?.code}): ${_req.method} ${safePath}`)
    if (!res.headersSent) return sendError(res, dbError.status, dbError.message, dbError.code)
  }
  console.error('Unhandled error:', err)
  if (!res.headersSent) res.status(500).json({ error: 'Internal server error' })
})

// ── Start server ────────────────────────────────────────────────────────────

const server = app.listen(PORT, config.host, () => {
  console.log(`🎾 Tennis Ranking System Server running on http://${config.host}:${PORT}`)
  console.log(`🔐 JWT signing algorithm: ${config.jwtAlgorithm}`)
  console.log(`🗄️ Using PostgreSQL database for data storage`)
  console.log(`🔌 Redis URL configured: ${redactUrlCredentials(config.redisUrl)}`)
  if (process.send) process.send('ready') // PM2 wait_ready
})

// ── Graceful shutdown ───────────────────────────────────────────────────────

let isShuttingDown = false
function gracefulShutdown(signal) {
  if (isShuttingDown) return
  isShuttingDown = true
  console.log(`\n📴 Received ${signal}, shutting down gracefully...`)

  // End long-lived SSE responses before server.close(). Otherwise Node waits
  // for those connections while Kubernetes eventually has to SIGKILL the pod.
  for (const client of sseClients) {
    try { client.end() } catch { /* already disconnected */ }
  }
  sseClients.clear()

  server.close(async () => {
    clearInterval(cacheCheckInterval)
    clearInterval(deviceCleanupInterval)
    const cleanupInterval = (systemRouter as any)?.sseCleanupInterval
    if (cleanupInterval) clearInterval(cleanupInterval)
    try { await rankingsCache.disconnect() } catch { /* ignore */ }
    try { await disconnectRateLimitRedis() } catch { /* ignore */ }
    try { if (pushSender?.close) await pushSender.close() } catch { /* ignore */ }
    try { await db.close() } catch { /* ignore */ }
    console.log('✅ Graceful shutdown complete')
    process.exit(0)
  })

  const shutdownTimeout = config.shutdownTimeoutMs
  setTimeout(() => { console.error(`⚠️  Forced shutdown after ${shutdownTimeout}ms timeout`); process.exit(1) }, shutdownTimeout).unref()
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => gracefulShutdown('SIGINT'))
