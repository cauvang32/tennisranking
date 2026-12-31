import { rateLimit, ipKeyGenerator } from 'express-rate-limit'
import { RedisStore } from 'rate-limit-redis'
import IORedisModule from 'ioredis'
import os from 'os'
import config from '../config/env.js'
import { getRealClientIP, logError } from '../access-logger.js'

const IORedis = IORedisModule as unknown as new (...args: any[]) => any

/**
 * Rate limiting module.
 *
 * Features:
 * - Redis-backed distributed rate limiting (cluster/PM2 safe)
 * - Dynamic scaling based on CPU/RAM pressure
 * - User-aware limits (admin > authenticated > anonymous)
 * - Graceful degradation if Redis is down (fail-open: requests pass through)
 */

// ── Dedicated Redis client for rate limiting ────────────────────────────────
// Separate from cache client so failures are isolated.
// enableOfflineQueue defaults to true — commands are queued while connecting,
// not accumulated when Redis is down. passOnStoreError: true on each limiter
// ensures fail-open behavior: requests pass through when Redis is unavailable.
//
// IMPORTANT: The client is created lazily (lazyRateLimitClient) to avoid a
// startup race when Redis runs inside Docker with a host port mapping
// (e.g. 127.0.0.1:6380). Docker's port forwarding takes 10-30s to become
// ready; creating the client at module load time would cause IORedis to
// throw "Stream isn't writeable" when RedisStore calls SCRIPT LOAD during
// construction. The client is created on first use by initRateLimitRedis().
let rateLimitRedis = null
const createRateLimitClient = () => {
  // Return existing client if it's in a healthy state.
  if (rateLimitRedis && ['ready', 'connecting', 'reconnecting'].includes(rateLimitRedis.status)) {
    return rateLimitRedis
  }

  // If a client was previously created but is in a bad state (end/fault/disconnected),
  // try to reconnect it instead of creating a brand new one. This is critical when
  // Docker port forwarding is flaky — the existing client may just need a reconnect.
  if (rateLimitRedis) {
    rateLimitRedis.connect().catch(() => { /* ignore — passOnStoreError handles this */ })
  } else {
    // First time — create a new client.
    // Fail fast on outages (enableOfflineQueue: false, maxRetriesPerRequest: 1)
    // so express-rate-limit's passOnStoreError (fail-closed / fail-open) engages
    // immediately instead of hanging HTTP requests in an unbounded offline queue.
    rateLimitRedis = new IORedis(config.rateLimitRedisUrl, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 5000,
      commandTimeout: 3000,
      retryStrategy(times) {
        const delay = Math.min(1000 * (2 ** Math.min(times, 5)), 60000)
        return delay
      }
    })
    // Permanent error listener prevents unhandled EventEmitter crashes when Redis drops.
    rateLimitRedis.on('error', (err) => {
      if (process.env.NODE_ENV !== 'test') {
        console.warn('⚠️ Rate-limit Redis error:', err?.message || err)
      }
    })
  }

  return rateLimitRedis
}

// ── Redis store for rate limiting (v5 compatible) ─────────────────────────
// rate-limit-redis v5 handles SCRIPT LOAD, EVALSHA retries, and error recovery
// internally. We just forward raw commands to the Redis client.
// The library's passOnStoreError option handles fail-open/fail-closed policy.
const createRedisRateLimitStore = (suffix) => new RedisStore({
  sendCommand: (command, ...args) => createRateLimitClient().call(command, ...args),
  prefix: `rate-limit-redis-tennis:${suffix}:`,
})

// ── Dynamic resource sampling ───────────────────────────────────────────────

let resourceSnapshot = { cpuPct: 0, ramUsedPct: 0, updatedAt: 0 }

const sampleServerResources = () => {
  try {
    const cpuCores = os.cpus()?.length || 1
    const load1 = Array.isArray(os.loadavg?.()) ? os.loadavg()[0] : 0
    const cpuPct = cpuCores > 0 ? (load1 / cpuCores) * 100 : 0
    const totalMem = os.totalmem?.() || 0
    const freeMem = os.freemem?.() || 0
    const ramUsedPct = totalMem > 0 ? ((totalMem - freeMem) / totalMem) * 100 : 0
    resourceSnapshot = { cpuPct, ramUsedPct, updatedAt: Date.now() }
  } catch {
    // keep last good snapshot
  }
}

if (config.rateLimit.dynamic.enabled) {
  sampleServerResources()
  const interval = setInterval(sampleServerResources, config.rateLimit.dynamic.sampleMs)
  if (typeof interval.unref === 'function') interval.unref()
}

const getRateLimitDynamicMultiplier = () => {
  if (!config.rateLimit.dynamic.enabled) return 1
  const { cpuPct, ramUsedPct } = resourceSnapshot
  const d = config.rateLimit.dynamic
  let multiplier = 1
  if (cpuPct >= d.cpuCriticalPct || ramUsedPct >= d.ramCriticalPct) {
    multiplier = d.scaleCritical
  } else if (cpuPct >= d.cpuHighPct || ramUsedPct >= d.ramHighPct) {
    multiplier = d.scaleHigh
  }
  return Math.max(d.minScale, Math.min(1, multiplier))
}

// ── Rate limit key ─────────────────────────────────────────────────────────
// IPv6 addresses must be bucketed by prefix: a residential connection is handed
// a whole delegated prefix and rotates addresses within it, so keying on the raw
// address lets one client bypass every per-IP limiter. ipKeyGenerator collapses
// IPv6 to its /56 network (and unwraps IPv4-mapped ::ffff: addresses); it passes
// non-IP values such as 'unknown' through untouched.
export const clientIPBucket = (req) => ipKeyGenerator(getRealClientIP(req))

export const buildRateLimitKey = (req, userAwareKey) =>
  userAwareKey && req.user?.id
    ? `user:${req.user.id}`
    : `ip:${clientIPBucket(req)}`

// ── Limiter factory ─────────────────────────────────────────────────────────

// failClosed decides what happens when the Redis store is unreachable.
// It is deliberately separate from `essential`: `essential` also makes a
// limiter survive DISABLE_RATE_LIMITING (an operator escape hatch), so
// overloading it would mean an operator could not turn the limiter off
// without also changing its outage behaviour.
const createProxyAwareRateLimiter = ({
  storePrefix,
  essential = false,
  failClosed = essential,
  userAwareKey = false,
  skipStaticAssets = false,
  ...options
}) => {
  if (config.rateLimit.disabled && !essential) {
    return (_req, _res, next) => next()
  }

  const baseLimit = options.limit
  const dynamicLimit = (req, res) => {
    const resolvedBase = typeof baseLimit === 'function' ? baseLimit(req, res) : baseLimit
    const numericBase = Number(resolvedBase)
    const safeBase = Number.isFinite(numericBase) && numericBase > 0 ? numericBase : 1
    const multiplier = getRateLimitDynamicMultiplier()
    const computed = Math.floor(safeBase * multiplier)
    return computed > 0 ? computed : 1
  }

  const store = storePrefix ? createRedisRateLimitStore(storePrefix) : undefined
  const isStaticAssetExt = /\.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf)$/i

  return rateLimit({
    ...options,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    limit: dynamicLimit,
    store,
    // v5: passOnStoreError controls fail-open/fail-closed when Redis is down.
    // Essential limiters (auth, login, refresh, device-register) are fail-closed:
    // requests are BLOCKED when Redis is down, preventing brute-force attacks
    // during outages. Non-essential limiters are fail-open: requests pass through
    // to avoid a total site outage when Redis is temporarily unavailable.
    passOnStoreError: !failClosed,
    // Route middleware that runs after checkAuth can use a stable account key.
    // This prevents a busy household, office, or reverse proxy from making
    // authenticated users share one small IP-based allowance.
    keyGenerator: (req) => buildRateLimitKey(req, userAwareKey),
    // Only skip the unauthenticated liveness probe (`/health`), never `/api/health`
    // or API routes. Static-asset skipping is restricted to GET/HEAD outside `/api`
    // on `generalLimiter` only, preventing extension-suffix rate-limit bypasses.
    skip: (req) => {
      if (req.path === '/health') return true
      if (
        skipStaticAssets &&
        (req.method === 'GET' || req.method === 'HEAD') &&
        !req.path.startsWith('/api') &&
        !req.originalUrl?.includes('/api/') &&
        isStaticAssetExt.test(req.path)
      ) {
        return true
      }
      return false
    },
    handler: (req, res, _next, opts) => {
      const clientIP = getRealClientIP(req)
      const userInfo = req.user ? `${req.user.username}(${req.user.role})` : 'anonymous'
      const safePath = String(req.path || '').replace(/[\r\n\x00-\x1f\x7f]/g, '_').slice(0, 200)
      console.warn(`⚠️ Rate limit exceeded: ${clientIP} | ${userInfo} | ${req.method} ${safePath}`)
      logError(new Error(`Rate limit exceeded: ${req.method} ${safePath}`), req, req.user)
      res.status(opts.statusCode || 429).json(
        opts.message || { error: 'Too many requests from this IP, please try again later.' }
      )
    }
  })
}

// ── Pre-built limiters ──────────────────────────────────────────────────────

const wm = config.rateLimit.windowMs

export const generalLimiter = createProxyAwareRateLimiter({
  windowMs: wm, limit: config.rateLimit.maxRequests, storePrefix: 'general', failClosed: true,
  skipStaticAssets: true,
  message: { error: 'Too many requests from this IP, please try again later.' }
})

export const apiLimiter = createProxyAwareRateLimiter({
  windowMs: wm, limit: config.rateLimit.apiMax, storePrefix: 'api', failClosed: true,
  message: { error: 'Too many API requests from this IP, please try again later.' }
})

// Dedicated login brute-force limiter: 10 requests per 5 minutes, per IP.
// Compensates for the CSRF bypass on the login endpoint.
// (An earlier `authLimiter` — 5 per window, attached to nothing — was removed:
// a limiter that guards nothing is a false sense of safety, and this one already
// covers the path more strictly.)
export const loginLimiter = createProxyAwareRateLimiter({
  windowMs: 5 * 60 * 1000, limit: 10, storePrefix: 'login', essential: true,
  message: { error: 'Too many login attempts. Please wait before trying again.' }
})

// Refresh-token rotation limiter: 10/hour, always enforced (essential).
// Prevents logged-in attackers from spamming token-version reads/writes
// and flooding Redis with rotation events.
export const refreshLimiter = createProxyAwareRateLimiter({
  windowMs: 60 * 60 * 1000, limit: 10, storePrefix: 'refresh', essential: true,
  message: { error: 'Too many token refresh attempts. Please try again later.' }
})

// Init endpoint limiter. It runs after checkAuth, so signed-in users are
// bucketed per account instead of per shared IP. The allowance comfortably
// covers many open tabs plus post-restore reloads; the frontend debounces
// version-driven reloads, and the dynamic CPU/RAM scaler still tightens the
// limit under load. Anonymous traffic stays tightly bounded.
//
// Both numbers come from config so RATE_LIMIT_ANONYMOUS_MAX /
// RATE_LIMIT_AUTHENTICATED_MAX actually mean something — they were previously
// hardcoded to 120/600, which silently overrode an operator-set
// RATE_LIMIT_ANONYMOUS_MAX. Authenticated traffic keeps a 3x multiplier because
// /api/init is the reload-heavy endpoint (one call per tab plus every SSE
// version change), so the plain per-user allowance would be too tight.
export const initLimiter = createProxyAwareRateLimiter({
  windowMs: 60 * 1000,
  limit: (req) => req.user ? config.rateLimit.authenticatedMax * 3 : config.rateLimit.anonymousMax,
  storePrefix: 'init',
  userAwareKey: true,
  message: { error: 'Too many init requests. Please slow down.' }
})

// Device registration limiter: 60/hour per IP. FCM token rotations are bursty
// (reinstall, token refresh, multi-account on one device) but bounded.
// essential: true — survives DISABLE_RATE_LIMITING so an attacker can't spam
// devices table inserts when an operator toggles the global disable flag.
export const deviceRegisterLimiter = createProxyAwareRateLimiter({
  windowMs: 60 * 60 * 1000, limit: 60, storePrefix: 'device-register', essential: true,
  message: { error: 'Too many device registration attempts. Please try again later.' }
})

export const deleteLimiter = createProxyAwareRateLimiter({
  windowMs: wm, limit: 50, storePrefix: 'delete',
  message: { error: 'Too many delete requests from this IP, please try again later.' }
})

export const createLimiter = createProxyAwareRateLimiter({
  windowMs: wm, limit: 200, storePrefix: 'create',
  message: { error: 'Too many create requests from this IP, please try again later.' }
})

// Edits are the same class of write as creates — they recompute rankings and
// fire push notifications — yet PUT /api/matches/:id carried no limiter at all
// while POST /api/matches and DELETE both did.
export const updateLimiter = createProxyAwareRateLimiter({
  windowMs: wm, limit: 200, storePrefix: 'update',
  message: { error: 'Too many update requests from this IP, please try again later.' }
})

export const exportLimiter = createProxyAwareRateLimiter({
  windowMs: wm, limit: 150, storePrefix: 'export',
  message: { error: 'Too many export requests from this IP, please try again later.' }
})

// Critical/expensive operations: backup, restore, and the paid AI screenshot
// parse. Keyed per ACCOUNT (every route using it is authenticated) so a shared
// NAT or office connection cannot spend — or be blocked by — someone else's
// paid-call budget, and fail-closed so the quota cannot evaporate the moment
// Redis is unreachable.
export const criticalLimiter = createProxyAwareRateLimiter({
  windowMs: 60 * 60 * 1000, limit: 10, storePrefix: 'critical',
  userAwareKey: true, failClosed: true,
  message: { error: 'Critical operation limit exceeded. Please wait 1 hour before trying again.' }
})

// R4: CSP report endpoint limiter — 30 requests per minute per IP.
// Prevents log flooding via crafted CSP violation reports.
// failClosed: this is the endpoint whose whole purpose is to bound log volume,
// so letting it run uncapped during a Redis outage defeats it.
export const cspReportLimiter = createProxyAwareRateLimiter({
  windowMs: 60 * 1000, limit: 30, storePrefix: 'csp-report', failClosed: true,
  message: { error: 'Too many CSP reports. Please try again later.' }
})

// User-aware rate limiter (different limits for authenticated users vs anonymous)
export const smartApiLimiter = createProxyAwareRateLimiter({
  windowMs: wm,
  storePrefix: 'smart-api',
  failClosed: true,
  limit: (req) => {
    if (req.user && req.user.role === 'admin') return config.rateLimit.authenticatedMax * 2
    if (req.user) return config.rateLimit.authenticatedMax
    return config.rateLimit.anonymousMax
  },
  message: (req) => ({
    error: `Too many requests from this IP. ${req.user ? 'Authenticated users receive higher limits' : 'Anonymous users are limited'}. Please try again later.`
  })
})

/**
 * Conditional rate limiter — bypasses only when RATE_LIMIT_BYPASS_IN_DEV=true.
 * Default behaviour: enforce limits in every environment.
 * Set RATE_LIMIT_BYPASS_IN_DEV=true to opt into bypass in non-production.
 */
export const conditionalRateLimit = (limiter) => {
  return (req, res, next) => {
    if (config.rateLimit.bypassInDev && !config.isProduction) return next()
    return limiter(req, res, next)
  }
}

/**
 * Apply global rate limiting to an Express app.
 * Mounts smartApiLimiter on all configured API root variants (e.g. both
 * `/tennis/api` and `/api`) so subpath requests never bypass API limits.
 */
export function applyGlobalRateLimiting(app, apiRoots: string[] = ['/api']) {
  if (!config.isDevelopment) {
    app.use(generalLimiter)
    // /api/init has its own limiter after authentication. Letting the global
    // API limiter run first treats every request as anonymous and can block a
    // normal restore/reload loop before the dedicated limiter sees the user.
    const uniqueRoots = Array.from(new Set(apiRoots.filter(Boolean)))
    for (const root of uniqueRoots) {
      app.use(root, (req, res, next) => {
        if (req.path === '/init') return next()
        return smartApiLimiter(req, res, next)
      })
    }
  } else {
    console.log('🚧 Development mode: Global rate limiting disabled')
  }
}

/**
 * Log rate limit configuration.
 */
export function logRateLimitConfig() {
  console.log('🔧 Rate Limiting Configuration:')
  console.log(`   Window: ${wm}ms (${wm / 60000} minutes)`)
  console.log(`   General Limit: ${config.rateLimit.maxRequests} requests`)
  console.log(`   API Limit: ${config.rateLimit.apiMax} requests`)
  console.log(`   Disabled: ${config.rateLimit.disabled}`)
  console.log(`   Dynamic Enabled: ${config.rateLimit.dynamic.enabled}`)
  if (config.rateLimit.dynamic.enabled) {
    const d = config.rateLimit.dynamic
    console.log(`   Dynamic Sample: ${d.sampleMs}ms`)
    console.log(`   CPU High/Critical: ${d.cpuHighPct}% / ${d.cpuCriticalPct}%`)
    console.log(`   RAM High/Critical: ${d.ramHighPct}% / ${d.ramCriticalPct}%`)
    console.log(`   Scale High/Critical: ${d.scaleHigh} / ${d.scaleCritical} (min ${d.minScale})`)
  }
}

/**
 * Best-effort: enforce `maxmemory-policy noeviction` on the rate-limit Redis
 * so per-IP rate-limit counters are never evicted under memory pressure.
 *
 * This is a no-op if the policy is already noeviction. If the operator has
 * deliberately configured an eviction policy and we lack CONFIG permissions,
 * we log a warning with the manual command instead of failing startup.
 */
async function ensureNoEvictionPolicy(client) {
  try {
    const res = await client.call('CONFIG', 'GET', 'maxmemory-policy')
    const current = Array.isArray(res) ? res[1] : res
    if (current === 'noeviction') return
    await client.call('CONFIG', 'SET', 'maxmemory-policy', 'noeviction')
    console.warn(`🛡️  Rate-limit Redis: maxmemory-policy was "${current}" — set to "noeviction" so per-IP rate-limit counters cannot be evicted under memory pressure.`)
  } catch (error) {
    console.warn(`⚠️  Could not enforce noeviction on rate-limit Redis (${error.message}). Set it manually: redis-cli CONFIG SET maxmemory-policy noeviction`)
  }
}

/**
 * Start the rate-limit Redis client.
 * Call this from server.ts after the cache client connects so both
 * Redis clients start at roughly the same time, avoiding the startup race.
 *
 * For lazy-created clients (host PM2 with Docker Redis), this triggers
 * the connection. For already-connected clients (Docker FCM worker),
 * this is a no-op.
 */
export async function initRateLimitRedis() {
  // Create the client lazily (triggers connection). If the client was
  // already created by the first HTTP request, it's already connecting.
  const client = createRateLimitClient()

  // Set maxListeners on the existing stream if already connected.
  // The global defaultMaxListeners is raised in server.ts to cover new connections.
  if (client.stream) {
    client.stream.setMaxListeners(100)
  }

  const TIMEOUT_MS = config.rateLimit.redisTimeoutMs  // configurable via RATE_LIMIT_REDIS_TIMEOUT_MS

  try {
    // Wait for the IORedis client to become ready (it connects in background).
    // Use a timeout so server startup is not blocked forever if Redis is down.
    await Promise.race([
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Redis probe timed out after ' + (TIMEOUT_MS/1000) + 's')), TIMEOUT_MS)
      ),
      new Promise<void>((resolve, reject) => {
        const onReady = () => resolve()
        const onError = () => reject(new Error('Redis connection failed'))
        // Already ready?
        if (client.status === 'ready') return resolve()
        // Connecting? Wait for it.
        if (client.status === 'connecting') {
          client.once('ready', onReady).once('error', onError)
        } else {
          // Not yet started — trigger connection, then wait.
          client.connect().then(() => {
            client.once('ready', onReady).once('error', onError)
          }).catch(onError)
        }
      })
    ])

    // Probe PING to verify the store will work on first request.
    await client.call('PING')
    console.log('✅ Rate limiter Redis client initialized successfully')

    // SECURITY: rate-limit counters are security-critical. If Redis evicts
    // them under memory pressure (e.g. during a DDoS), every per-IP counter
    // silently resets to zero — the limiter fails open exactly when it is
    // most needed. Enforce `noeviction` best-effort. The cache layer
    // (lib/redis-cache.js) catches SET errors and falls back to Postgres, so
    // noeviction degrades the cache to "no new writes under OOM" rather than
    // dropping limiter state.
    await ensureNoEvictionPolicy(client)
  } catch (error) {
    console.warn('⚠️  Rate limiter Redis not ready at startup:', error.message,
      '— rate limiting will engage on first request (may add ~3s delay)')
    // Don't throw — let the server start. The 3-second blocking loop on
    // first request handles recovery gracefully.
  }
  return client
}

/**
 * Disconnect rate-limit Redis client (for graceful shutdown).
 */
export async function disconnectRateLimitRedis() {
  const client = createRateLimitClient()
  try {
    client.removeAllListeners('close')
    client.removeAllListeners('end')
    client.removeAllListeners('reconnecting')
    client.removeAllListeners('error')
    await client.quit()
  } catch { /* ignore */ }
}
