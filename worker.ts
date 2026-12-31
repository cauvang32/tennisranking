import config from './config/env.js' // Loads and validates required environment variables at boot
import http from 'http'
import DB from './databases/postgresql/index.js'
import { createPushSender } from './lib/push-sender.js'

// Module-level refs so the health server closure can access them.
// Assigned inside start() after initialization.
let db = null
let pushSender = null

// Cache readiness probe results briefly so repeated health hits cannot amplify
// into per-request DB + Redis queries.
let cachedHealth: { ts: number; status: number; body: string } | null = null
const HEALTH_CACHE_MS = 5000

// ── Lightweight health check server (for Docker HEALTHCHECK) ────────────────
// Separate from the main app so the worker has its own health probe.
// Checks: process alive, DB reachable, Redis reachable (via pushSender).
const healthServer = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    const now = Date.now()
    if (cachedHealth && now - cachedHealth.ts < HEALTH_CACHE_MS) {
      res.writeHead(cachedHealth.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(cachedHealth.body)
      return
    }
    let dbStatus = 'disconnected'
    let queueStatus = 'disconnected'
    try {
      if (db?.isConnected) {
        await db.query('SELECT 1')
        dbStatus = 'connected'
      }
    } catch { /* unhealthy response below */ }
    try {
      if (pushSender?.getStatus && await pushSender.getStatus()) {
        queueStatus = 'connected'
      }
    } catch { /* unhealthy response below */ }
    const fcmStatus = pushSender?.enabled ? 'active' : 'disabled'
    const isReady = dbStatus === 'connected' && queueStatus === 'connected'
    const status = isReady ? 200 : 503
    const body = config.isProduction
      ? JSON.stringify({ status: isReady ? 'healthy' : 'starting' })
      : JSON.stringify({
          status: isReady ? 'healthy' : 'starting',
          db: dbStatus,
          queue: queueStatus,
          fcm: fcmStatus,
          uptime: process.uptime()
        })
    cachedHealth = { ts: now, status, body }
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(body)
  } else {
    res.writeHead(404)
    res.end()
  }
})
healthServer.headersTimeout = 5000
healthServer.requestTimeout = 5000

async function start() {
  console.log('🤖 Starting background FCM worker process...')

  // Initialize PostgreSQL database
  db = new DB()
  try {
    const initialized = await db.init()
    if (!initialized) throw new Error('Database initialization returned an unhealthy status')
    console.log('✅ PostgreSQL database connection established')
  } catch (error) {
    console.error('❌ PostgreSQL initialization failed:', error.message)
    process.exit(1)
  }

  // Initialize push sender with workers enabled
  try {
    pushSender = await createPushSender({ db, runWorkers: true })
    console.log('🚀 FCM worker queue and background worker engines started successfully')
  } catch (error) {
    console.error('❌ FCM push-sender worker initialization failed:', error.message)
    process.exit(1)
  }

  console.log('✨ FCM background worker is listening for jobs in Redis.')

  // Start health check server on port 3002 (default loopback-only; set
  // WORKER_HEALTH_HOST=0.0.0.0 explicitly only where external probes require it,
  // e.g. Kubernetes pod readiness probes).
  const healthPort = parseInt(process.env.WORKER_HEALTH_PORT || '3002', 10) || 3002
  const healthHost = process.env.WORKER_HEALTH_HOST || '127.0.0.1'
  healthServer.listen(healthPort, healthHost, () => {
    console.log(`🩺 Worker health check listening on ${healthHost}:${healthPort}`)
  })

  // Graceful shutdown handling
  let isShuttingDown = false
  const shutdown = async (signal) => {
    if (isShuttingDown) return
    isShuttingDown = true
    console.log(`\nStopping FCM worker gracefully on ${signal}...`)
    try {
      healthServer.close()
      if (pushSender) {
        await pushSender.close()
        console.log('📁 Notification queues closed.')
      }
      await db.close()
      console.log('🗄️ PostgreSQL database connection pool closed.')
      console.log('👋 FCM worker stopped successfully.')
      process.exit(0)
    } catch (err) {
      console.error('⚠️ Error during graceful shutdown:', err.message)
      process.exit(1)
    }
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

start().catch(err => {
  console.error('❌ Uncaught exception in worker process:', err)
  process.exit(1)
})
