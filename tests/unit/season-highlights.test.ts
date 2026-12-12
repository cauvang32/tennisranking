import { afterAll, describe, expect, it } from 'vitest'
import express from 'express'
import cookieParser from 'cookie-parser'
import { validationResult } from 'express-validator'

process.env.ADMIN_USERNAME = 'test_admin'
process.env.ADMIN_PASSWORD = 'test_password'
process.env.EDITOR_USERNAME = 'test_editor'
process.env.EDITOR_PASSWORD = 'test_password'
process.env.JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long_xyz'
process.env.CSRF_SECRET = 'test_csrf_secret_at_least_32_characters_long_xyz'

const { createSeasonRouter } = await import('../../routes/seasons.js')
const { buildAuthMiddleware } = await import('../../middleware/auth.js')
const { createSecurityHelpers } = await import('../../lib/security-helpers.js')
const { generateToken } = await import('../../lib/jwt-encryption.js')

const security = createSecurityHelpers({
  jwtSecret: process.env.JWT_SECRET!,
  csrfSecret: process.env.CSRF_SECRET!,
  cookieDefaults: {},
  cookiePaths: ['/']
})
const auth = buildAuthMiddleware({ security, db: {} })

const adminToken = generateToken({ username: 'admin', role: 'admin' })
const editorToken = generateToken({ username: 'editor', role: 'editor' })
const viewerToken = generateToken({ username: 'viewer', role: 'viewer' })

const handleValidationErrors = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0]!.msg, validationError: true })
  }
  return next()
}
const noopLimiter = (_req: express.Request, _res: express.Response, next: express.NextFunction) => next()

const state = {
  invalidations: 0,
  saved: [] as Array<{ seasonId: number; highlights: unknown }>
}

const db = {
  getSeasonById: async (id: number) => {
    if (id === 1) return { id: 1, name: 'Active', is_active: true }
    if (id === 2) return { id: 2, name: 'Ended', is_active: false }
    return null
  },
  getExistingPlayerIds: async (ids: number[]) => ids.filter(id => [10, 20, 30].includes(id)),
  updateSeasonHighlights: async (seasonId: number, highlights: unknown) => {
    state.saved.push({ seasonId, highlights })
  }
}

const app = express()
app.use(cookieParser())
app.use(express.json())
app.use('/api/seasons', createSeasonRouter({
  db,
  checkAuth: auth.checkAuth,
  authenticateToken: auth.authenticateToken,
  requireAdmin: auth.requireAdmin,
  requireEditor: auth.requireEditor,
  conditionalRateLimit: () => noopLimiter,
  createLimiter: noopLimiter,
  deleteLimiter: noopLimiter,
  handleValidationErrors,
  rankingsCache: {
    getOrSet: async (_k: string, fn: () => unknown) => ({ data: await fn(), hit: false }),
    invalidateOnSeasonChange: async () => { state.invalidations++ }
  },
  sanitizeResponse: (data: unknown) => data,
  pushSender: null
}))

let server: ReturnType<typeof app.listen>
let base = ''
await new Promise<void>(resolve => {
  server = app.listen(0, () => {
    const addr = server.address() as { port: number }
    base = `http://127.0.0.1:${addr.port}`
    resolve()
  })
})
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
})

const putHighlights = (seasonId: number, body: unknown, token?: string) =>
  fetch(`${base}/api/seasons/${seasonId}/highlights`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  })

describe('PUT /api/seasons/:id/highlights', () => {
  it('enforces editor/admin auth and rejects anonymous or viewer callers', async () => {
    const anon = await putHighlights(2, { highlights: [] })
    expect(anon.status).toBe(401)

    const viewer = await putHighlights(2, { highlights: [] }, viewerToken)
    expect(viewer.status).toBe(403)
  })

  it('rejects highlights on active or missing seasons', async () => {
    const active = await putHighlights(1, { highlights: [] }, editorToken)
    expect(active.status).toBe(400)

    const missing = await putHighlights(99, { highlights: [] }, adminToken)
    expect(missing.status).toBe(404)
  })

  it('validates max 2 players, uniqueness, player existence, hex color, animation, and label', async () => {
    const tooMany = await putHighlights(2, {
      highlights: [
        { playerId: 10, color: '#f59e0b', animation: 'glow' },
        { playerId: 20, color: '#3b82f6', animation: 'neon' },
        { playerId: 30, color: '#10b981', animation: 'pulse' }
      ]
    }, editorToken)
    expect(tooMany.status).toBe(400)

    const duplicate = await putHighlights(2, {
      highlights: [
        { playerId: 10, color: '#f59e0b', animation: 'glow' },
        { playerId: 10, color: '#3b82f6', animation: 'neon' }
      ]
    }, editorToken)
    expect(duplicate.status).toBe(400)

    const unknownPlayer = await putHighlights(2, {
      highlights: [{ playerId: 999, color: '#f59e0b', animation: 'glow' }]
    }, editorToken)
    expect(unknownPlayer.status).toBe(400)

    const badColor = await putHighlights(2, {
      highlights: [{ playerId: 10, color: 'red', animation: 'glow' }]
    }, editorToken)
    expect(badColor.status).toBe(400)

    const badAnim = await putHighlights(2, {
      highlights: [{ playerId: 10, color: '#f59e0b', animation: 'spin' }]
    }, editorToken)
    expect(badAnim.status).toBe(400)

    const badLabel = await putHighlights(2, {
      highlights: [{ playerId: 10, color: '#f59e0b', animation: 'glow', label: '<b>MVP</b>' }]
    }, editorToken)
    expect(badLabel.status).toBe(400)
  })

  it('saves 2 independent highlights as editor/admin and invalidates season cache', async () => {
    state.saved = []
    state.invalidations = 0
    const res = await putHighlights(2, {
      highlights: [
        { playerId: 20, color: '#FF00AA', animation: 'rainbow', label: '  MVP  ' },
        { playerId: 30, color: '#10b981', animation: 'sparkle', label: '' }
      ]
    }, editorToken)
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.highlights).toEqual([
      { playerId: 20, color: '#ff00aa', animation: 'rainbow', label: 'MVP' },
      { playerId: 30, color: '#10b981', animation: 'sparkle', label: null }
    ])
    expect(state.saved).toHaveLength(1)
    expect(state.invalidations).toBe(1)

    const clearRes = await putHighlights(2, { highlights: [] }, adminToken)
    expect(clearRes.status).toBe(200)
    expect(await clearRes.json()).toEqual({ success: true, highlights: [] })
  })
})
