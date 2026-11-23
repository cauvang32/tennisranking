import { afterAll, describe, expect, it } from 'vitest'
import express from 'express'
import cookieParser from 'cookie-parser'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { validationResult } from 'express-validator'

// Set required env vars before importing modules (config/env.ts exits if absent).
process.env.ADMIN_USERNAME = 'test_admin'
process.env.ADMIN_PASSWORD = 'test_password'
process.env.EDITOR_USERNAME = 'test_editor'
process.env.EDITOR_PASSWORD = 'test_password'
process.env.JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long_xyz'
process.env.CSRF_SECRET = 'test_csrf_secret_at_least_32_characters_long_xyz'

// Isolated upload root so the router never touches the real data/uploads tree.
const uploadRoot = await mkdtemp(join(tmpdir(), 'tennis-upload-gating-'))
process.env.UPLOAD_ROOT = uploadRoot

const { createImageRouter } = await import('../../routes/images.js')
const { createCupRouter } = await import('../../routes/cups.js')
const { buildAuthMiddleware } = await import('../../middleware/auth.js')
const { createSecurityHelpers } = await import('../../lib/security-helpers.js')
const { generateToken } = await import('../../lib/jwt-encryption.js')

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)
await mkdir(join(uploadRoot, 'site'), { recursive: true })
await mkdir(join(uploadRoot, 'seasons', '3'), { recursive: true })
await mkdir(join(uploadRoot, 'cups', '7'), { recursive: true })
await writeFile(join(uploadRoot, 'site', 'hero.png'), PNG_1PX)
await writeFile(join(uploadRoot, 'seasons', '3', 'conclusion.png'), PNG_1PX)
await writeFile(join(uploadRoot, 'cups', '7', 'conclusion.png'), PNG_1PX)

const security = createSecurityHelpers({
  jwtSecret: process.env.JWT_SECRET!,
  csrfSecret: process.env.CSRF_SECRET!,
  cookieDefaults: {},
  cookiePaths: ['/']
})
const auth = buildAuthMiddleware({ security, db: {} })

// id: null mirrors the env-based system users, which have no DB row to check
// against for token revocation.
const adminToken = generateToken({ username: 'admin', role: 'admin' })
const editorToken = generateToken({ username: 'editor', role: 'editor' })

const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg, validationError: true })
  }
  return next()
}
const noopLimiter = (_req, _res, next) => next()
const makeCache = () => ({
  getOrSet: async (_key, fn) => ({ data: await fn(), hit: false }),
  invalidateByPrefix: async () => {},
  incrementVersion: async () => {},
  invalidateOnImageChange: async () => {},
  invalidateOnSeasonChange: async () => {},
})

// Which DB readers were reached — proves the gate runs BEFORE any data access.
const touched = { siteImages: 0, siteImage: 0, season: 0, cup: 0 }
const db = {
  getSiteImages: async () => { touched.siteImages++; return [{ key: 'hero_banner', is_active: true, storage_path: 'site/hero.png' }] },
  getSiteImageByKey: async (key) => {
    touched.siteImage++
    return { key, storage_path: 'site/hero.png', content_type: 'image/png', filename: 'hero.png', updated_at: '2026-01-01T00:00:00.000Z' }
  },
  getSeasonById: async (id) => {
    touched.season++
    return { id, conclusion_image_path: 'seasons/3/conclusion.png', conclusion_image_content_type: 'image/png' }
  },
  getCupById: async (id) => {
    touched.cup++
    return { id, conclusion_image_path: 'cups/7/conclusion.png', conclusion_image_content_type: 'image/png' }
  },
}

const routeCtx = {
  db,
  checkAuth: auth.checkAuth,
  authenticateToken: auth.authenticateToken,
  requireAdmin: auth.requireAdmin,
  requireEditor: auth.requireEditor,
  conditionalRateLimit: () => noopLimiter,
  createLimiter: () => noopLimiter,
  deleteLimiter: () => noopLimiter,
  handleValidationErrors,
  rankingsCache: makeCache(),
  sanitizeResponse: (data) => data,
}

const app = express()
app.use(cookieParser())
app.use('/api/images', createImageRouter(routeCtx))
app.use('/api/cups', createCupRouter(routeCtx))

let server
let base
await new Promise<void>(resolve => {
  server = app.listen(0, () => {
    base = `http://127.0.0.1:${server.address().port}`
    resolve()
  })
})
afterAll(async () => {
  await new Promise(resolve => server.close(resolve))
  await rm(uploadRoot, { recursive: true, force: true })
})

const get = (path: string, token?: string) =>
  fetch(`${base}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })

const resetCounts = () => { touched.siteImages = touched.siteImage = touched.season = touched.cup = 0 }

describe('site image reads are admin-only', () => {
  it('rejects anonymous callers before touching the database', async () => {
    resetCounts()
    const res = await get('/api/images/')
    expect(res.status).toBe(401)
    expect(touched.siteImages).toBe(0)
  })

  it('rejects an editor (authenticated but not admin)', async () => {
    resetCounts()
    const res = await get('/api/images/', editorToken)
    expect(res.status).toBe(403)
    expect(touched.siteImages).toBe(0)
  })

  it('serves the list to an admin', async () => {
    const res = await get('/api/images/', adminToken)
    expect(res.status).toBe(200)
    expect(touched.siteImages).toBe(1)
  })

  it('rejects anonymous downloads of the image bytes', async () => {
    resetCounts()
    const res = await get('/api/images/hero_banner/file')
    expect(res.status).toBe(401)
    expect(touched.siteImage).toBe(0)
  })

  it('rejects an editor downloading the image bytes', async () => {
    resetCounts()
    const res = await get('/api/images/hero_banner/file', editorToken)
    expect(res.status).toBe(403)
    expect(touched.siteImage).toBe(0)
  })

  it('marks admin-fetched image bytes private so shared caches cannot hold them', async () => {
    const res = await get('/api/images/hero_banner/file', adminToken)
    expect(res.status).toBe(200)
    const cacheControl = res.headers.get('cache-control') || ''
    expect(cacheControl).toContain('private')
    expect(cacheControl).not.toContain('public')
  })
})

describe('season conclusion image reads are admin-only', () => {
  it('rejects anonymous callers before touching the database', async () => {
    resetCounts()
    const res = await get('/api/images/season/3/conclusion/file')
    expect(res.status).toBe(401)
    expect(touched.season).toBe(0)
  })

  it('rejects an editor', async () => {
    resetCounts()
    const res = await get('/api/images/season/3/conclusion/file', editorToken)
    expect(res.status).toBe(403)
    expect(touched.season).toBe(0)
  })

  it('serves the image to an admin', async () => {
    const res = await get('/api/images/season/3/conclusion/file', adminToken)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toContain('private')
  })
})

describe('cup conclusion image reads are admin-only', () => {
  it('rejects anonymous callers before touching the database', async () => {
    resetCounts()
    const res = await get('/api/cups/7/conclusion-image/file')
    expect(res.status).toBe(401)
    expect(touched.cup).toBe(0)
  })

  it('rejects an editor', async () => {
    resetCounts()
    const res = await get('/api/cups/7/conclusion-image/file', editorToken)
    expect(res.status).toBe(403)
    expect(touched.cup).toBe(0)
  })

  it('serves the image to an admin', async () => {
    const res = await get('/api/cups/7/conclusion-image/file', adminToken)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toContain('private')
  })
})
