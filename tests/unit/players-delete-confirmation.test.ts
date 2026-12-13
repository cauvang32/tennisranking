import { afterEach, describe, expect, it } from 'vitest'
import express from 'express'
import { validationResult } from 'express-validator'

// Set required env vars before importing modules (config/env.ts exits if absent).
process.env.ADMIN_USERNAME = 'test_admin'
process.env.ADMIN_PASSWORD = 'test_password'
process.env.EDITOR_USERNAME = 'test_editor'
process.env.EDITOR_PASSWORD = 'test_password'
process.env.JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long_xyz'
process.env.CSRF_SECRET = 'test_csrf_secret_at_least_32_characters_long_xyz'

const { createPlayerRouter } = await import('../../routes/players.js')

const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    const [err] = errors.array()
    return res.status(400).json({ error: err.msg, validationError: true })
  }
  return next()
}
const adminAuth = (req, _res, next) => { req.user = { username: 'admin', role: 'admin' }; next() }
const noopLimiter = (_req, _res, next) => next()
const makeCache = () => ({
  getOrSet: async (_k, fn) => ({ data: await fn(), hit: false }),
  invalidateOnPlayerChange: async () => {},
  invalidateOnMatchChange: async () => {},
})

let server
let base
const startApp = (db) => new Promise<void>((resolve) => {
  const app = express()
  app.use(express.json())
  app.use('/api/players', createPlayerRouter({
    db,
    checkAuth: adminAuth,
    authenticateToken: adminAuth,
    requireAdmin: adminAuth,
    conditionalRateLimit: () => noopLimiter,
    createLimiter: noopLimiter,
    deleteLimiter: noopLimiter,
    handleValidationErrors,
    rankingsCache: makeCache(),
    sanitizeResponse: (data) => data
  }))
  server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve() })
})
afterEach(async () => { await new Promise((r) => server.close(r)) })

const del = (path, body?: unknown) => fetch(`${base}${path}`, {
  method: 'DELETE',
  headers: body ? { 'content-type': 'application/json' } : {},
  body: body ? JSON.stringify(body) : undefined
})

// removePlayer deletes every match the player ever played, so one call rewrites
// ranking history. The admin UI asks first; this guard is for every other caller.
describe('DELETE /api/players/:id confirmation', () => {
  it('refuses an unconfirmed delete and touches nothing', async () => {
    let removed = false
    await startApp({ removePlayer: async () => { removed = true } })
    const res = await del('/api/players/4')
    expect(res.status).toBe(409)
    expect(removed).toBe(false)
    const body = await res.json()
    expect(body.requiresConfirmation).toBe(true)
    expect(body.error).toContain('lịch sử thi đấu')
  })

  it('deletes when the body confirms', async () => {
    let removedId = null
    await startApp({ removePlayer: async (id) => { removedId = id } })
    const res = await del('/api/players/4', { confirmDelete: true })
    expect(res.status).toBe(200)
    expect(removedId).toBe(4)
  })

  it('accepts the query-string form a script may prefer', async () => {
    let removed = false
    await startApp({ removePlayer: async () => { removed = true } })
    const res = await del('/api/players/4?confirmDelete=true')
    expect(res.status).toBe(200)
    expect(removed).toBe(true)
  })

  it('still rejects an id that overflows the integer column', async () => {
    let removed = false
    await startApp({ removePlayer: async () => { removed = true } })
    const res = await del('/api/players/999999999999?confirmDelete=true')
    expect(res.status).toBe(400)
    expect(removed).toBe(false)
  })
})
