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

const { createSeasonRouter } = await import('../../routes/seasons.js')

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
  invalidateOnSeasonChange: async () => {},
  invalidateByPrefix: async () => {},
  incrementVersion: async () => {},
})

let server
let base
const startApp = (db) => new Promise<void>((resolve) => {
  const app = express()
  app.use(express.json())
  app.use('/api/seasons', createSeasonRouter({
    db,
    checkAuth: adminAuth,
    authenticateToken: adminAuth,
    requireAdmin: adminAuth,
    requireEditor: adminAuth,
    conditionalRateLimit: () => noopLimiter,
    createLimiter: noopLimiter,
    deleteLimiter: noopLimiter,
    handleValidationErrors,
    rankingsCache: makeCache(),
    sanitizeResponse: (data) => data,
    pushSender: null
  }))
  server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve() })
})
afterEach(async () => { await new Promise((r) => server.close(r)) })

const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const put = (path, body) => fetch(`${base}${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

// These guards live server-side because the SPA is not the only client: an ended
// season's dates are what the date-scoped rankings publish, so a silent rewrite of
// end_date retroactively moves every published standing.
describe('season lifecycle', () => {
  it('refuses to end a season that is already ended', async () => {
    let ended = false
    await startApp({
      getSeasonById: async () => ({ id: 2, name: 'Ended', is_active: false, start_date: '2026-01-01', end_date: '2026-06-30' }),
      endSeason: async () => { ended = true },
    })
    const res = await post('/api/seasons/2/end', { endDate: '2026-09-30' })
    expect(res.status).toBe(409)
    expect(ended).toBe(false)
  })

  it('refuses an end date before the season started', async () => {
    let ended = false
    await startApp({
      getSeasonById: async () => ({ id: 1, name: 'Active', is_active: true, start_date: '2026-05-01', end_date: null }),
      endSeason: async () => { ended = true },
    })
    const res = await post('/api/seasons/1/end', { endDate: '2026-04-01' })
    expect(res.status).toBe(400)
    expect(ended).toBe(false)
  })

  it('ends an active season inside its window', async () => {
    let args = null
    await startApp({
      getSeasonById: async () => ({ id: 1, name: 'Active', is_active: true, start_date: '2026-01-01', end_date: null }),
      endSeason: async (id, endDate) => { args = { id, endDate } },
    })
    const res = await post('/api/seasons/1/end', { endDate: '2026-11-30' })
    expect(res.status).toBe(200)
    expect(args).toEqual({ id: 1, endDate: '2026-11-30' })
  })
})

describe('season date window', () => {
  it('refuses a reversed window on create without writing', async () => {
    let created = false
    await startApp({ createSeason: async () => { created = true; return 7 } })
    const res = await post('/api/seasons', { name: 'Mùa 2026', startDate: '2026-06-01', endDate: '2026-05-01' })
    expect(res.status).toBe(400)
    expect(created).toBe(false)
  })

  it('refuses a patch that reverses the stored window', async () => {
    let saved = false
    await startApp({
      getSeasonById: async () => ({
        id: 3, name: 'Mùa 2026', start_date: '2026-06-01', end_date: null,
        auto_end: false, description: '', lose_money_per_loss: 20000
      }),
      updateSeason: async () => { saved = true },
    })
    const res = await put('/api/seasons/3', { endDate: '2026-01-01' })
    expect(res.status).toBe(400)
    expect(saved).toBe(false)
  })
})

describe('season name charset', () => {
  // The season name becomes the exported workbook's sheet name, and Excel forbids
  // `: \ / ? * [ ]`. PUT used to skip the charset POST enforces, so a rename could
  // break the export while creating the same name could not.
  it('rejects a rename with an Excel-illegal character', async () => {
    let saved = false
    await startApp({
      getSeasonById: async () => ({
        id: 3, name: 'Mùa 2026', start_date: '2026-01-01', end_date: null,
        auto_end: false, description: '', lose_money_per_loss: 20000
      }),
      updateSeason: async () => { saved = true },
    })
    const res = await put('/api/seasons/3', { name: 'A[B]=cmd|calc!A0' })
    expect(res.status).toBe(400)
    expect(saved).toBe(false)
  })

  it('accepts a Vietnamese name on both create and rename', async () => {
    let created = false
    let saved = false
    await startApp({
      createSeason: async () => { created = true; return 7 },
      getSeasonById: async () => ({
        id: 3, name: 'Mùa cũ', start_date: '2026-01-01', end_date: null,
        auto_end: false, description: '', lose_money_per_loss: 20000
      }),
      updateSeason: async () => { saved = true },
    })
    expect((await post('/api/seasons', { name: 'Mùa giải 2026', startDate: '2026-01-01' })).status).toBe(200)
    expect(created).toBe(true)
    expect((await put('/api/seasons/3', { name: 'Mùa giải 2027' })).status).toBe(200)
    expect(saved).toBe(true)
  })
})
