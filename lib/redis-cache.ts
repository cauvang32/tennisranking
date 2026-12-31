import RedisModule from 'ioredis'
import crypto from 'crypto'
import { EventEmitter } from 'events'

const Redis = RedisModule as unknown as new (...args: any[]) => any

/**
 * Redis-based cache for tennis rankings system
 * Replaces the in-memory cache with distributed Redis caching
 * 
 * Cache Keys:
 * - tennis:rankings:lifetime - Lifetime player rankings with forms
 * - tennis:rankings:season:{id} - Season-specific rankings
 * - tennis:players - All players list
 * - tennis:seasons - All seasons list
 * - tennis:season:active - Currently active season
 * - tennis:matches:date:{YYYY-MM-DD} - Matches for specific date (last 5 days with matches)
 * - tennis:playdates - List of all play dates
 * - tennis:version - Data version for client cache sync
 */
export default class RedisCache extends EventEmitter {
  [key: string]: any

  constructor(options: Record<string, any> = {}) {
    super()
    this.prefix = options.prefix || 'tennis:'
    this.defaultTTL = options.ttl || 24 * 60 * 60 // 24 hours in seconds
    this.devLogging = options.devLogging || process.env.NODE_ENV === 'development'
    
    // Redis connection config
    this.redisUrl = options.redisUrl || process.env.REDIS_URL || 'redis://localhost:6379'
    this.client = null
    this.subscriber = null // For PostgreSQL LISTEN/NOTIFY
    this.pgClient = null // PostgreSQL client for LISTEN
    this.isConnected = false
    this.isDisconnecting = false
    this.connectPromise = null
    this.reconnectTimer = null
    this.retryAttempt = 0
    this.maxReconnectDelayMs = 60000
    
    // Database reference for cache warmup (set by server.ts after construction)
    this.db = null

    // Startup cache keys - stored permanently (no TTL), recreated on invalidation
    // These are preloaded at server startup and kept fresh via invalidation
    this.startupCacheKeys = new Set([
      'rankings:lifetime',
      'players',
      'seasons',
      'playdates',
      'playdate:latest',
      'season:active',
      'seasons:active'
      // Note: rankings:season:{id} and rankings:date:{date} are added dynamically
    ])
    
    // Stats tracking
    this.stats = {
      hits: 0,
      misses: 0,
      sets: 0,
      invalidations: 0,
      preloads: 0,
      errors: 0,
      connectionRetries: 0,
      keyCount: 0  // Tracked count of cached keys (avoids O(N) SCAN)
    }

    // Max key size in bytes (256 KB) — skip caching oversized values to prevent Redis memory bloat
    this.maxKeySize = options.maxKeySize || 256 * 1024

    // Lua script for atomic cache invalidation (SCAN + DEL in one operation)
    // This prevents race conditions where keys are added between SCAN and DEL.
    // Defined lazily in _connectOnce() because this.client is null in the constructor.
    this._invalidateByPrefixScriptDefined = false

    // Data version for client synchronization
    this.dataVersion = Date.now()
    // Per-lock unique owner tokens so a slow worker can never release another worker's lock
    this._lockTokens = new Map<string, string>()
  }

  log(...args) {
    if (this.devLogging) {
      console.log(...args)
    }
  }

  /**
   * Initialize Redis connection
   */
  async connect() {
    if (this.client && this.isConnected) {
      return true
    }

    if (this.connectPromise) {
      return this.connectPromise
    }

    this.connectPromise = this._connectOnce()

    try {
      return await this.connectPromise
    } finally {
      this.connectPromise = null
    }
  }

  async _connectOnce() {
    if (!this.client) {
      this.client = new Redis(this.redisUrl, {
        maxRetriesPerRequest: null,
        retryStrategy: (times) => {
          const delay = Math.min(1000 * (2 ** Math.min(times, 5)), this.maxReconnectDelayMs)
          return Math.round(delay * (0.8 + Math.random() * 0.4))
        },
        retryUnfulfilledCommands: false,
        enableOfflineQueue: false,
        connectTimeout: 5000,
        lazyConnect: false,
        reconnectOnError: (err) => {
          const targetError = 'READONLY'
          if (err.message.includes(targetError)) {
            return true
          }
          return false
        }
      })



      // Define the Lua script for atomic cache invalidation (SCAN + DEL).
      // Must be done here (not in the constructor) because this.client is null there.
      this.invalidateByPrefixScript = this.client.defineCommand('invalidateByPrefix', {
        numberOfKeys: 0,
        lua: `
          local cursor = '0'
          local totalDeleted = 0
          repeat
            local result = redis.call('SCAN', cursor, 'MATCH', ARGV[1], 'COUNT', 100)
            cursor = result[1]
            local keys = result[2]
            if #keys > 0 then
              redis.call('DEL', unpack(keys))
              totalDeleted = totalDeleted + #keys
            end
            cursor = result[1]
          until cursor == '0'
          return totalDeleted
        `
      })

      this.client.on('connect', () => {
        this.isConnected = true
        this.retryAttempt = 0
        this.log('🟢 Redis connected')
      })

      this.client.on('error', (err) => {
        this.stats.errors++
        console.error('❌ Redis error:', err.message)
      })

      this.client.on('close', () => {
        this.isConnected = false
        if (this.isDisconnecting) return
        this.log('🔴 Redis connection closed')
        this.scheduleReconnect()
      })

      this.client.on('reconnecting', () => {
        this.stats.connectionRetries++
        this.log('🔄 Redis reconnecting...')
      })

      this.client.on('ready', async () => {
        this.isConnected = true
        try {
          await this.ensureVersionKey()
        } catch (error) {
          console.error('❌ Redis version bootstrap failed:', error.message)
        }
        // M2: Warm up cache on reconnect with stampede protection.
        // In a PM2 cluster, only one worker should preload — others wait and read from Redis.
        if (this.db) {
          const lockAcquired = await this.acquireLock('reconnect-warmup', 60)
          if (lockAcquired) {
            try {
              await this.preloadCommonData(this.db)
            } catch (err) {
              console.error('❌ Redis reconnect warmup failed:', err.message)
            } finally {
              await this.releaseLock('reconnect-warmup')
            }
          } else {
            this.log('🔄 Another worker is warming cache on reconnect — skipping')
          }
        }
      })
    }

    try {
      await this.waitForReady(5000)
      await this.ensureVersionKey()
      this.log(`🚀 Redis cache initialized (version: ${this.dataVersion})`)
      return true
    } catch (error) {
      this.stats.errors++
      console.error('❌ Redis connection failed:', error.message)
      this.isConnected = false
      this.scheduleReconnect()
      return false
    }
  }

  async waitForReady(timeoutMs = 5000) {
    if (this.isConnected) {
      return true
    }

    return await new Promise((resolve, reject) => {
      const onReady = () => {
        cleanup()
        resolve(true)
      }

      const onError = (error) => {
        cleanup()
        reject(error)
      }

      const timeout = setTimeout(() => {
        cleanup()
        reject(new Error('Redis connection timed out'))
      }, timeoutMs)

      const cleanup = () => {
        clearTimeout(timeout)
        this.client?.off('ready', onReady)
        this.client?.off('error', onError)
      }

      this.client.once('ready', onReady)
      this.client.once('error', onError)
    })
  }

  async ensureVersionKey() {
    if (!this.client || !this.isConnected) {
      return
    }

    const storedVersion = await this.client.get(`${this.prefix}version`)
    const storedNum = storedVersion ? parseInt(storedVersion, 10) : 0

    if (storedNum > this.dataVersion) {
      // Another worker bumped the version — sync our in-memory copy
      this.dataVersion = storedNum
    } else if (storedNum < this.dataVersion) {
      // We have a newer version (invalidations happened while Redis was down)
      // Write it back so all workers converge on the latest version
      await this.client.set(`${this.prefix}version`, this.dataVersion.toString())
    }
    // If equal, nothing to do
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.isDisconnecting) {
      return
    }

    // M3: Add random jitter (0-1000ms) to prevent thundering herd in PM2 clusters
    // where all workers reconnect simultaneously after a Redis outage.
    const delayMs = Math.min(5000 * (2 ** this.retryAttempt), this.maxReconnectDelayMs)
      + Math.random() * 1000
    this.retryAttempt += 1

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      if (this.isDisconnecting) return
      try {
        await this.connect()
      } catch (error) {
        console.error('❌ Redis reconnect attempt failed:', error.message)
      }
    }, delayMs)

    this.reconnectTimer.unref?.()
    // Rate-limit reconnect warnings: log first 3 attempts as warnings,
    // then only log every 10th attempt as info to reduce log spam in PM2.
    const roundedDelay = Math.round(delayMs / 1000)
    if (this.retryAttempt <= 3) {
      console.warn(`⚠️ Redis unavailable, retrying connection in ${roundedDelay}s`)
    } else if (this.retryAttempt % 10 === 0) {
      console.log(`🔄 Redis still unavailable, next retry in ${roundedDelay}s (attempt ${this.retryAttempt})`)
    }
  }

  /**
   * Subscribe to PostgreSQL NOTIFY events for cache invalidation
   * @param {object} pgPool - PostgreSQL pool from database module
   */
  async subscribeToDbChanges(pgPool) {
    if (!pgPool) {
      this.log('⚠️ No PostgreSQL pool provided for LISTEN/NOTIFY')
      return
    }

    try {
      this.pgClient = await pgPool.connect()

      // Prevent unhandled EventEmitter crashes if the Postgres connection drops
      // (e.g. DB restart or idle TCP reset), and schedule a resubscribe.
      this.pgClient.on('error', (err) => {
        console.error('❌ PostgreSQL LISTEN client error:', err.message)
        try { this.pgClient?.release(true) } catch { /* ignore */ }
        this.pgClient = null
        if (!this.isDisconnecting) {
          const t = setTimeout(() => {
            if (!this.isDisconnecting) this.subscribeToDbChanges(pgPool).catch(() => {})
          }, 5000)
          t.unref?.()
        }
      })

      // Subscribe to cache invalidation channel
      await this.pgClient.query('LISTEN cache_invalidation')
      
      this.pgClient.on('notification', async (msg) => {
        if (msg.channel === 'cache_invalidation') {
          try {
            const payload = JSON.parse(msg.payload)
            await this.handleDbChange(payload)
          } catch (parseError) {
            console.error('❌ Failed to parse notification payload:', parseError.message)
          }
        }
      })
      
      this.log('🔔 Subscribed to PostgreSQL cache_invalidation channel')
    } catch (error) {
      console.error('❌ Failed to subscribe to PostgreSQL notifications:', error.message)
    }
  }

  /**
   * Handle database change notifications for selective cache invalidation
   * @param {object} payload - { table, action, id, date }
   */
  async handleDbChange(payload) {
    const { table, action, date, eventId } = payload
    if (table === 'users' && action === 'TOKEN_INVALIDATE') {
      if (payload.id) this.emit('tokenVersionInvalidate', payload.id)
      return
    }
    this.log('📣 DB Change:', table, action, date ? `date: ${date}` : '')

    // Every PM2 worker receives LISTEN/NOTIFY. Claim a transaction-scoped event
    // once in Redis so only one worker performs shared invalidation. The owner
    // publishes the resulting version on the claim key so every other worker
    // can still notify its process-local SSE clients.
    let eventKey = null
    if (eventId && this.isConnected) {
      eventKey = `${this.prefix}cache-event:${eventId}`
      const claimed = await this.client.set(
        eventKey,
        'pending',
        'EX',
        60,
        'NX'
      )
      if (claimed !== 'OK') {
        const version = await this.waitForCacheEventVersion(eventKey)
        if (version !== null) {
          this.emitSynchronizedVersion(version)
          return
        }
        // If the owner crashed or Redis lost the marker, duplicate
        // invalidation is safer than leaving this worker's clients stale.
        this.log('⚠️ Cache event owner timed out; applying invalidation locally')
      }
    }

    try {
      await this.applyDbChange(payload)
      if (eventKey && this.isConnected) {
        await this.client.set(eventKey, String(this.dataVersion), 'EX', 60)
      }
    } catch (error) {
      if (eventKey && this.isConnected) {
        await this.client.del(eventKey).catch(() => {})
      }
      throw error
    }
  }

  async applyDbChange(payload) {
    const { table, date, oldDate, seasonId, oldSeasonId, id } = payload
    switch (table) {
      case 'matches':
        await this.invalidateOnMatchChange(date, seasonId, id)
        if (oldDate && (oldDate !== date || oldSeasonId !== seasonId)) {
          await this.invalidateOnMatchChange(oldDate, oldSeasonId, id)
        }
        break
      case 'players':
        await this.invalidateOnPlayerChange()
        break
      case 'seasons':
        await this.invalidateOnSeasonChange()
        break
      default:
        // Unknown table, clear all rankings to be safe
        await this.invalidateByPrefix('rankings:')
        await this.incrementVersion()
    }
  }

  async waitForCacheEventVersion(eventKey, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs

    try {
      while (Date.now() < deadline) {
        const value = await this.client.get(eventKey)
        if (value && value !== 'pending') {
          const version = Number.parseInt(value, 10)
          return Number.isFinite(version) ? version : null
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    } catch (error) {
      console.error('❌ Failed to synchronize cache event:', error.message)
    }

    return null
  }

  emitSynchronizedVersion(version) {
    this.dataVersion = Math.max(this.dataVersion, version)
    this.emitVersionChange()
  }

  emitVersionChange() {
    // A broken SSE listener must not fail the mutation that triggered it.
    try {
      this.emit('versionChange', this.dataVersion)
    } catch (error) {
      console.error('versionChange listener error:', error.message)
    }
  }

  /**
   * Check if a key is a startup cache key (should be permanent)
   * @param {string} key - Cache key (without prefix)
   * @returns {boolean} True if startup cache key
   */
  isStartupCacheKey(key) {
    // Direct match only — bounded fixed set of ~7 keys.
    if (this.startupCacheKeys.has(key)) return true

    // Parameterized keys (rankings:season:*, rankings:date:*, matches:date:*)
    // are deliberately NOT permanent. Their key space is driven by anonymous
    // URL parameters (/api/rankings/season/<id>, /api/rankings/date/<date>),
    // so making them permanent lets unauthenticated probes grow Redis without
    // bound and exhaust memory under `noeviction`.
    return false
  }

  /**
   * Store data in Redis cache
   * - Startup cache keys: stored permanently (no TTL)
   * - Other keys: stored with TTL (default 24 hours)
   * @param {string} key - Cache key (without prefix)
   * @param {any} data - Data to cache (will be JSON serialized)
   * @param {number} ttl - TTL in seconds (default: 24 hours, ignored for startup keys)
   */
  async set(key, data, ttl = this.defaultTTL) {
    if (!this.isConnected) {
      this.log('⚠️ Redis not connected, skipping set:', key)
      return false
    }

    try {
      const fullKey = `${this.prefix}${key}`
      const serialized = JSON.stringify(data)
      const byteSize = Buffer.byteLength(serialized, 'utf8')

      // Skip caching oversized values to prevent Redis memory bloat
      if (byteSize > this.maxKeySize) {
        const sizeMB = (byteSize / 1024 / 1024).toFixed(2)
        this.log('⚠️ Cache SET skipped:', key, `${sizeMB}MB exceeds maxKeySize (${this.maxKeySize / 1024}KB)`)
        return false
      }

      const isPermanent = this.isStartupCacheKey(key)

      if (isPermanent) {
        // Startup cache: no TTL (permanent until invalidation)
        await this.client.set(fullKey, serialized)
      } else {
        // Other cache: with TTL (lazy-load, auto-expire)
        await this.client.setex(fullKey, ttl, serialized)
      }

      this.stats.sets++
      this.stats.keyCount++

      const sizeKB = (byteSize / 1024).toFixed(1)
      this.log('📦 Cache SET:', key, `${sizeKB}KB, ${isPermanent ? 'permanent' : `TTL: ${ttl}s`}`)
      return true
    } catch (error) {
      this.stats.errors++
      console.error('❌ Redis SET error:', key, error.message)
      return false
    }
  }

  /**
   * Retrieve data from Redis cache
   * @param {string} key - Cache key (without prefix)
   * @returns {any|null} - Parsed data or null if not found/expired
   */
  async get(key) {
    if (!this.isConnected) {
      this.stats.misses++
      return null
    }

    try {
      const fullKey = `${this.prefix}${key}`
      const data = await this.client.get(fullKey)
      
      if (data === null) {
        this.stats.misses++
        this.log('❌ Cache MISS:', key)
        return null
      }
      
      this.stats.hits++
      const isPermanent = this.isStartupCacheKey(key)
      this.log('🎯 Cache HIT:', key, isPermanent ? 'permanent' : 'with TTL')
      return JSON.parse(data)
    } catch (error) {
      this.stats.errors++
      this.stats.misses++
      console.error('❌ Redis GET error:', key, error.message)
      return null
    }
  }

  /**
   * Delete a specific key from cache
   * @param {string} key - Cache key (without prefix)
   */
  async delete(key) {
    if (!this.isConnected) return false

    try {
      const fullKey = `${this.prefix}${key}`
      const deleted = await this.client.del(fullKey)

      if (deleted > 0) {
        this.stats.invalidations++
        this.stats.keyCount = Math.max(0, this.stats.keyCount - 1)
        this.log('🗑️ Cache DELETE:', key)
      }
      return deleted > 0
    } catch (error) {
      this.stats.errors++
      console.error('❌ Redis DELETE error:', key, error.message)
      return false
    }
  }

  /**
   * Delete all keys matching a prefix pattern using non-blocking SCAN + UNLINK
   * batches (avoids blocking single-threaded Redis inside a Lua loop).
   * @param {string} pattern - Key pattern to match (without main prefix)
   * @param {{ preserveMeta?: boolean }} options
   */
  async invalidateByPrefix(pattern, options: { preserveMeta?: boolean } = {}) {
    if (!this.isConnected) return 0

    try {
      const fullPattern = `${this.prefix}${pattern}*`
      const versionKey = `${this.prefix}version`
      const lockPrefix = `${this.prefix}lock:`
      let cursor = '0'
      let totalDeleted = 0

      if (typeof this.client.scan === 'function') {
        do {
          const [nextCursor, keys] = await this.client.scan(cursor, 'MATCH', fullPattern, 'COUNT', 100)
          cursor = String(nextCursor)
          const filtered = options.preserveMeta
            ? keys.filter((k: string) => k !== versionKey && !k.startsWith(lockPrefix))
            : keys
          if (filtered.length > 0) {
            const removed = typeof this.client.unlink === 'function'
              ? await this.client.unlink(...filtered)
              : await this.client.del(...filtered)
            totalDeleted += Number(removed) || filtered.length
          }
        } while (cursor !== '0')
      } else if (typeof this.client.invalidateByPrefix === 'function') {
        totalDeleted = await this.client.invalidateByPrefix(fullPattern)
      }

      if (totalDeleted > 0) {
        this.stats.invalidations += totalDeleted
        this.stats.keyCount = Math.max(0, this.stats.keyCount - totalDeleted)
        this.log('🗑️ Cache INVALIDATE:', pattern + '*', totalDeleted, 'keys')
      }
      return totalDeleted
    } catch (error) {
      this.stats.errors++
      console.error('❌ Redis INVALIDATE error:', pattern, error.message)
      return 0
    }
  }

  /**
   * Clear all cache entries while preserving the monotonic `version` counter and active locks.
   */
  async clear() {
    if (!this.isConnected) return 0

    try {
      const deleted = await this.invalidateByPrefix('', { preserveMeta: true })
      await this.incrementVersion()
      this.stats.keyCount = 0  // Reset tracked count after clearing all keys
      this.log(`🧹 Cache CLEAR: ${deleted} entries removed`)
      return deleted
    } catch (error) {
      this.stats.errors++
      console.error('❌ Redis CLEAR error:', error.message)
      return 0
    }
  }

  /**
   * Invalidate cache when a match changes.
   * P5: Targeted invalidation — only clear the affected date's rankings and
   * matches, not the entire cache. Lifetime rankings are left intact (they'll
   * be invalidated by invalidateOnPlayerChange when a player is modified).
   * @param {string} date - Match date in YYYY-MM-DD format
   */
  async invalidateOnMatchChange(date, seasonId = null, matchId = null) {
    this.log('🔄 Invalidating cache for match change (date:', date || 'unknown', ')')

    if (date) {
      // P5: Targeted invalidation for specific date — much cheaper than clearing everything
      await Promise.all([
        this.delete('rankings:lifetime'),
        seasonId ? this.delete(`rankings:season:${seasonId}`) : this.invalidateByPrefix('rankings:season:'),
        this.delete(`rankings:date:${date}`),
        this.delete(`matches:date:${date}`),
        seasonId ? this.invalidateByPrefix(`matches:season:${seasonId}`) : this.invalidateByPrefix('matches:season:'),
        matchId ? this.delete(`match:${matchId}`) : this.invalidateByPrefix('match:'),
        this.invalidateByPrefix('matches:list:'),
        this.delete('playdates'),
        this.delete('playdate:latest')
      ])
    } else {
      // No date provided — fallback to broader invalidation (e.g., bulk operations)
      await Promise.all([
        this.invalidateByPrefix('rankings:'),
        this.invalidateByPrefix('matches:date:'),
        this.invalidateByPrefix('matches:list:'),
        this.invalidateByPrefix('matches:season:'),
        this.invalidateByPrefix('match:'),
        this.delete('playdates'),
        this.delete('playdate:latest')
      ])
    }

    // Bump version synchronously so the requesting client gets fresh data
    await this.incrementVersion()
  }

  /**
   * Invalidate cache when a player changes
   * Clears: rankings, players list, season player lists, matches, playdates
   */
  async invalidateOnPlayerChange() {
    this.log('🔄 Invalidating cache for player change')
    
    await Promise.all([
      this.invalidateByPrefix('rankings:'),
      this.delete('players'),
      this.invalidateByPrefix('season:'),  // Clears season:active AND season:*:players
      this.invalidateByPrefix('matches:'), // Player deletion cascades to matches
      this.delete('playdates'),
      this.delete('playdate:latest')
    ])

    // Bump version synchronously so the requesting client gets fresh data
    await this.incrementVersion()
  }

  /**
   * Invalidate cache when a season changes
   * Clears: rankings, seasons lists, active season, season player lists, matches
   */
  async invalidateOnSeasonChange() {
    this.log('🔄 Invalidating cache for season change')
    
    await Promise.all([
      this.invalidateByPrefix('rankings:'),
      this.delete('seasons'),
      this.delete('seasons:active'),
      this.invalidateByPrefix('season:'),  // Clears season:active AND season:*:players
      this.invalidateByPrefix('matches:')  // Season name/lose_money affects match display
    ])

    // Bump version synchronously so the requesting client gets fresh data
    await this.incrementVersion()
  }

  /**
   * Invalidate cache when a site image changes
   * Clears: site-images list, hero banner, individual image keys
   */
  async invalidateOnImageChange() {
    this.log('🔄 Invalidating cache for image change')

    await Promise.all([
      this.delete('site-images'),
      this.invalidateByPrefix('image:'),
    ])

    // Bump version synchronously so the requesting client gets fresh data
    await this.incrementVersion()
  }

  /**
   * Increment data version for client cache sync.
   * Uses a short-lived Redis lock so all cluster workers converge on the
   * same version number — the first worker to win writes the canonical
   * value; all others read it back, ensuring every worker emits the
   * same version to their SSE clients.
   */
  async incrementVersion() {
    const newVersion = this.dataVersion + 1
    if (this.isConnected) {
      try {
        const versionKey = `${this.prefix}version`
        this.dataVersion = await this.client.incr(versionKey)
      } catch (error) {
        this.dataVersion = newVersion
        console.error('❌ Failed to update cache version:', error.message)
      }
    } else {
      this.dataVersion = newVersion
    }
    this.emitVersionChange()
  }

  /**
   * Get current data version for client sync
   */
  getDataVersion() {
    return this.dataVersion
  }

  // ==========================================
  // Cache Stampede Protection (Distributed Locks)
  // ==========================================

  /**
   * Acquire a distributed lock using Redis SET NX EX
   * Prevents cache stampede by ensuring only one process rebuilds cache
   * @param {string} key - Lock key (without prefix)
   * @param {number} ttlSeconds - Lock TTL in seconds (auto-release safety net)
   * @returns {boolean} True if lock acquired
   */
  async acquireLock(key, ttlSeconds = 10) {
    if (!this.isConnected) return true // Fallback: allow through if Redis is down

    try {
      const lockKey = `${this.prefix}lock:${key}`
      const ownerToken = crypto.randomUUID()
      // SET key value EX ttl NX - only set if key doesn't exist
      const result = await this.client.set(lockKey, ownerToken, 'EX', ttlSeconds, 'NX')
      const acquired = result === 'OK'
      if (acquired) {
        this._lockTokens.set(lockKey, ownerToken)
        this.log('🔒 Lock ACQUIRED:', key, `TTL: ${ttlSeconds}s`)
      }
      return acquired
    } catch (error) {
      this.stats.errors++
      console.error('❌ Lock acquire error:', key, error.message)
      return true // Fallback: allow through on error
    }
  }

  /**
   * Release a distributed lock (only if this worker still owns the token)
   * @param {string} key - Lock key (without prefix)
   */
  async releaseLock(key) {
    if (!this.isConnected) return

    const lockKey = `${this.prefix}lock:${key}`
    const ownerToken = this._lockTokens.get(lockKey)
    this._lockTokens.delete(lockKey)
    if (!ownerToken) return

    try {
      // Atomic check-and-delete ensures a slow worker never releases another worker's lock
      const releaseScript = `
        if redis.call('get', KEYS[1]) == ARGV[1] then
          return redis.call('del', KEYS[1])
        else
          return 0
        end
      `
      const released = await this.client.eval(releaseScript, 1, lockKey, ownerToken)
      if (released === 1) {
        this.log('🔓 Lock RELEASED:', key)
      } else {
        this.log('🔒 Lock', key, 'already released or stolen — skip')
      }
    } catch (error) {
      this.stats.errors++
      console.error('❌ Lock release error:', key, error.message)
    }
  }

  /**
   * Get-or-set with stampede protection
   * If cache miss: acquires lock, calls fetcher, sets cache, releases lock.
   * If another process holds the lock: waits briefly and retries cache read.
   * @param {string} key - Cache key (without prefix)
   * @param {Function} fetcher - Async function that returns data to cache
   * @param {number} ttl - TTL in seconds (ignored for startup keys)
   * @param {object} options - { lockTTL, retries, retryDelay }
   * @returns {{ data: any, hit: boolean }} Cached or freshly-fetched data with cache hit indicator
   */
  async getOrSet(key, fetcher, ttl = this.defaultTTL, options: { lockTTL?: number; retries?: number; retryDelay?: number } = {}) {
    const { lockTTL = 15, retries = 3, retryDelay = 200 } = options

    // 1. Try cache first
    let data = await this.get(key)
    if (data !== null) return { data, hit: true }

    // 2. Cache miss — try to acquire lock
    const lockAcquired = await this.acquireLock(key, lockTTL)

    if (lockAcquired) {
      // We own the lock — fetch from DB and populate cache
      try {
        // Double-check cache (another process may have filled it while we waited)
        data = await this.get(key)
        if (data !== null) return { data, hit: true }

        data = await fetcher()
        // Respect startup key status: permanent keys stored without TTL (matching preloadCommonData)
        if (this.isStartupCacheKey(key)) {
          await this.set(key, data)
        } else {
          await this.set(key, data, ttl)
        }
        return { data, hit: false }
      } finally {
        await this.releaseLock(key)
      }
    }

    // 3. Lock NOT acquired — another process is rebuilding; wait & retry
    for (let i = 0; i < retries; i++) {
      await new Promise(resolve => setTimeout(resolve, retryDelay * (i + 1)))
      data = await this.get(key)
      if (data !== null) {
        this.log('🔄 Lock wait HIT on retry', i + 1, key)
        return { data, hit: true }
      }
    }

    // 4. All retries exhausted — fall through to DB (no cache set to avoid stale data)
    this.log('⚠️ Lock wait exhausted for', key, '— falling through to DB')
    data = await fetcher()
    return { data, hit: false }
  }

  /**
   * Check if a cache key exists
   * @param {string} key - Cache key (without prefix)
   * @returns {boolean} True if key exists
   */
  async exists(key) {
    if (!this.isConnected) return false

    try {
      const fullKey = `${this.prefix}${key}`
      const result = await this.client.exists(fullKey)
      return result === 1
    } catch (error) {
      console.error('❌ Redis EXISTS error:', key, error.message)
      return false
    }
  }

  /**
   * Preload startup cache data (permanent entries)
   * Called at server startup after clearing cache, and periodically to ensure data exists
   * Only loads data if not already cached (invalidation handles updates)
   * @param {object} db - Database instance
   * @param {boolean} force - Force reload even if data exists (used at startup)
   */
  async preloadCommonData(db, force = false) {
    if (!db || !this.isConnected) return

    try {
      let loadedCount = 0
      
      // 1. Lifetime rankings (permanent)
      const lifetimeKey = 'rankings:lifetime'
      if (force || !(await this.exists(lifetimeKey))) {
        const rankings = await db.getPlayerStatsWithFormsLifetime(5)
        await this.set(lifetimeKey, rankings)
        this.stats.preloads++
        loadedCount++
        this.log('📦 Cache PRELOAD: rankings:lifetime')
      }

      // 2. Active season rankings (permanent)
      const activeSeason = await db.getActiveSeason()
      if (activeSeason) {
        const seasonKey = `rankings:season:${activeSeason.id}`
        if (force || !(await this.exists(seasonKey))) {
          const seasonRankings = await db.getPlayerStatsWithFormsBySeason(activeSeason.id, 5)
          await this.set(seasonKey, seasonRankings)
          this.stats.preloads++
          loadedCount++
          this.log(`📦 Cache PRELOAD: ${seasonKey}`)
        }

        // Cache active season object (permanent)
        if (force || !(await this.exists('season:active'))) {
          await this.set('season:active', activeSeason)
          this.stats.preloads++
          loadedCount++
        }
      }

      // 3. Players list (permanent)
      if (force || !(await this.exists('players'))) {
        const players = await db.getPlayers(null)
        await this.set('players', players)
        this.stats.preloads++
        loadedCount++
        this.log('📦 Cache PRELOAD: players')
      }

      // 4. Seasons list (permanent)
      if (force || !(await this.exists('seasons'))) {
        const seasons = await db.getSeasons(null)
        await this.set('seasons', seasons)
        this.stats.preloads++
        loadedCount++
        this.log('📦 Cache PRELOAD: seasons')
      }

      // 5. Play dates (permanent)
      if (force || !(await this.exists('playdates'))) {
        const playDates = await db.getPlayDates()
        await this.set('playdates', playDates)
        this.stats.preloads++
        loadedCount++
        this.log('📦 Cache PRELOAD: playdates')
      }

      // 6. Latest play date (permanent)
      if (force || !(await this.exists('playdate:latest'))) {
        const latestDate = await db.getLatestPlayDate()
        await this.set('playdate:latest', latestDate)
        this.stats.preloads++
        loadedCount++
        this.log('📦 Cache PRELOAD: playdate:latest')
      }

      // 7. Active seasons list (permanent)
      if (force || !(await this.exists('seasons:active'))) {
        const activeSeasons = await db.getActiveSeasons()
        await this.set('seasons:active', activeSeasons)
        this.stats.preloads++
        loadedCount++
        this.log('📦 Cache PRELOAD: seasons:active')
      }

      // 8. Warm recent play date rankings & matches (last 5 dates with matches)
      // These are permanent startup cache (no TTL) — invalidated via PG NOTIFY
      try {
        // Reuse playDates from step 5 cache or fetch if not available
        let cachedPlayDates = await this.get('playdates')
        if (!cachedPlayDates) cachedPlayDates = await db.getPlayDates()
        const recentDates = (cachedPlayDates || []).slice(0, 5).map(d => d.play_date?.split('T')[0] || d.play_date)
        
        await Promise.all(recentDates.map(async (date) => {
          if (!date) return
          
          // Warm date rankings (batch: 2 queries instead of N+1)
          const rankingsKey = `rankings:date:${date}`
          if (force || !(await this.exists(rankingsKey))) {
            const rankingsWithForm = await db.getPlayerStatsWithFormsByDate(date, 5)
            await this.set(rankingsKey, rankingsWithForm)
            this.stats.preloads++
            loadedCount++
            this.log('📦 Cache PRELOAD:', rankingsKey)
          }

          // Warm date matches
          const matchesKey = `matches:date:${date}`
          if (force || !(await this.exists(matchesKey))) {
            const matches = await db.getMatchesByPlayDate(date)
            await this.set(matchesKey, matches)
            this.stats.preloads++
            loadedCount++
            this.log('📦 Cache PRELOAD:', matchesKey)
          }
        }))
      } catch (warmError) {
        console.error('⚠️ Cache warming for recent dates failed:', warmError.message)
        // Non-critical — continue startup
      }

      if (loadedCount > 0) {
        this.log(`✅ Cache preload complete (${loadedCount} entries loaded)`)
      } else {
        this.log(`✅ Cache check complete (all startup data exists)`)
      }
    } catch (error) {
      console.error('❌ Cache preload error:', error.message)
    }
  }

  /**
   * Get cache statistics
   */
  getStats() {
    const hitRate = this.stats.hits + this.stats.misses > 0
      ? (this.stats.hits / (this.stats.hits + this.stats.misses) * 100).toFixed(2)
      : 0

    return {
      ...this.stats,
      hitRate: `${hitRate}%`,
      isConnected: this.isConnected,
      dataVersion: this.dataVersion,
      startupCacheKeys: Array.from(this.startupCacheKeys)
    }
  }

  /**
   * Get detailed cache info from Redis
   * Uses tracked key count instead of O(N) SCAN for performance.
   */
  async getInfo() {
    if (!this.isConnected) {
      return { error: 'Not connected' }
    }

    try {
      const info = await this.client.info('memory')
      const usedMemory = info.match(/used_memory_human:(\S+)/)?.[1] || 'unknown'

      return {
        ...this.getStats(),
        currentEntries: this.stats.keyCount,
        memoryUsage: usedMemory
      }
    } catch (error) {
      return { error: error.message }
    }
  }

  /**
   * Reset statistics
   */
  resetStats() {
    this.stats = {
      hits: 0,
      misses: 0,
      sets: 0,
      invalidations: 0,
      preloads: 0,
      errors: 0,
      connectionRetries: 0,
      keyCount: 0
    }
  }

  /**
   * Clear all cache and preload startup data
   * Called at server startup to ensure fresh cache state.
   * Preload runs asynchronously (fire-and-forget) so the first real
   * request can be served from the DB on cache miss without waiting
   * for preload to complete.
   * @param {object} db - Database instance
   */
  async clearAndPreload(db) {
    this.log('🚀 Server startup: warming shared cache...')
    const lockAcquired = await this.acquireLock('startup-warmup', 60)
    if (!lockAcquired) return
    try {
      await this.preloadCommonData(db)
    } finally {
      await this.releaseLock('startup-warmup')
    }
    this.log('✅ Server startup cache warmup complete')
  }

  /**
   * Disconnect from Redis
   */
  async disconnect() {
    this.isDisconnecting = true

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    if (this.pgClient) {
      this.pgClient.release()
      this.pgClient = null
    }
    
    if (this.client) {
      // Remove event listeners to prevent false warnings and reconnect attempts during graceful shutdown
      this.client.removeAllListeners('close')
      this.client.removeAllListeners('end')
      this.client.removeAllListeners('reconnecting')
      this.client.removeAllListeners('error')
      
      try {
        await this.client.quit()
      } catch {
        try {
          this.client.disconnect()
        } catch { /* ignore */ }
      }
      this.client = null
      this.isConnected = false
      this.log('🔴 Redis disconnected')
    }
  }
}
