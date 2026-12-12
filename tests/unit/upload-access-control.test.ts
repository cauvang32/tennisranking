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
const uploadRoot = await mkdtemp(join(tmpdir(), 'tennis-upload-access-'))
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
await writeFile(join(uploadRoot, 'seasons', '3', 'banner.png'), PNG_1PX)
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
  invalidateOnMatchChange: async () => {},
  invalidateOnPlayerChange: async () => {},
})

// Which write handlers were reached — proves the gate runs BEFORE any write.
const touched = { writes: 0 }
const db = {
  getSiteImages: async () => [{ key: 'hero_banner', is_active: true, alt_text: 'Bìa', storage_path: 'site/hero.png', uploaded_by: 'hungsanity' }],
  getSiteImageByKey: async (key) => ({
    key,
    alt_text: 'Bìa',
    storage_path: 'site/hero.png',
    uploaded_by: 'hungsanity',
    content_type: 'image/png',
    filename: 'hero.png',
    updated_at: '2026-01-01T00:00:00.000Z'
  }),
  getSeasonById: async (id) => {
    if (id === 3) touched.writes++
    return { id, conclusion_image_path: 'seasons/3/conclusion.png', conclusion_image_content_type: 'image/png' }
  },
  getSeasonBannerImage: async (id) => {
    if (id === 3) touched.writes++
    return { id, banner_image_path: 'seasons/3/banner.png', banner_image_content_type: 'image/png' }
  },
  getCupById: async (id) => {
    if (id === 7) touched.writes++
    return { id, conclusion_image_path: 'cups/7/conclusion.png', conclusion_image_content_type: 'image/png' }
  },
  upsertSiteImage: async () => { touched.writes++ },
  deleteSeasonConclusionImage: async () => { touched.writes++ },
  uploadSeasonBannerImage: async () => { touched.writes++ },
  deleteSeasonBannerImage: async () => { touched.writes++ },
  uploadCupConclusionImage: async () => { touched.writes++ }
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
app.use(express.json())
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
  await new Promise<void>(resolve => server.close(resolve))
  await rm(uploadRoot, { recursive: true, force: true })
})

const call = (path: string, options: { token?: string; method?: string } = {}) =>
  fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.method && options.method !== 'GET' ? { 'content-type': 'application/json' } : {})
    },
    ...(options.method && options.method !== 'GET' ? { body: '{}' } : {})
  })

describe('image reads are public', () => {
  it('serves the image list to an anonymous visitor', async () => {
    const res = await call('/api/images/')
    expect(res.status).toBe(200)
    const rows = await res.json()
    expect(rows[0].key).toBe('hero_banner')
    expect(rows[0].is_active).toBe(true)
  })

  it('serves the image bytes to an anonymous visitor, cacheable in public caches', async () => {
    const res = await call('/api/images/hero_banner/file')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    const cacheControl = res.headers.get('cache-control') || ''
    expect(cacheControl).toContain('public')
    expect(cacheControl).toContain('immutable')
  })

  it('serves season banner and conclusion images anonymously', async () => {
    const season = await call('/api/images/season/3/conclusion/file')
    const seasonBanner = await call('/api/images/season/3/banner/file')
    const cup = await call('/api/cups/7/conclusion-image/file')
    expect(season.status).toBe(200)
    expect((season.headers.get('cache-control') || '')).toContain('public')
    expect(seasonBanner.status).toBe(200)
    expect((seasonBanner.headers.get('cache-control') || '')).toContain('public')
    expect(cup.status).toBe(200)
    expect((cup.headers.get('cache-control') || '')).toContain('public')
  })

  it('serves the same routes to an editor', async () => {
    const res = await call('/api/images/hero_banner/file', { token: editorToken })
    expect(res.status).toBe(200)
  })
})

describe('image metadata details are admin-only', () => {
  it('withholds the on-disk path and uploader from anonymous callers', async () => {
    const rows = await (await call('/api/images/')).json()
    expect(rows[0]).not.toHaveProperty('storage_path')
    expect(rows[0]).not.toHaveProperty('uploaded_by')
  })

  it('withholds them from an editor too', async () => {
    const rows = await (await call('/api/images/', { token: editorToken })).json()
    expect(rows[0]).not.toHaveProperty('storage_path')
  })

  it('returns them to an admin, who is the only one who can act on them', async () => {
    const rows = await (await call('/api/images/', { token: adminToken })).json()
    expect(rows[0].storage_path).toBe('site/hero.png')
    expect(rows[0].uploaded_by).toBe('hungsanity')
  })
})

describe('image writes are admin-only', () => {
  it('rejects an anonymous upload before reaching storage', async () => {
    touched.writes = 0
    const res = await call('/api/images/hero_banner', { method: 'POST' })
    expect(res.status).toBe(401)
    expect(touched.writes).toBe(0)
  })

  it('rejects an editor upload', async () => {
    touched.writes = 0
    const res = await call('/api/images/hero_banner', { method: 'POST', token: editorToken })
    expect(res.status).toBe(403)
    expect(touched.writes).toBe(0)
  })

  it('rejects an editor deleting a season conclusion image', async () => {
    touched.writes = 0
    const res = await call('/api/images/season/3/conclusion', { method: 'DELETE', token: editorToken })
    expect(res.status).toBe(403)
    expect(touched.writes).toBe(0)
  })

  it('rejects an editor writing or deleting a season banner image', async () => {
    touched.writes = 0
    const postRes = await call('/api/images/season/3/banner', { method: 'POST', token: editorToken })
    expect(postRes.status).toBe(403)
    const delRes = await call('/api/images/season/3/banner', { method: 'DELETE', token: editorToken })
    expect(delRes.status).toBe(403)
    const anonRes = await call('/api/images/season/3/banner', { method: 'POST' })
    expect(anonRes.status).toBe(401)
    expect(touched.writes).toBe(0)
  })

  it('rejects an editor writing a cup conclusion image', async () => {
    touched.writes = 0
    const res = await call('/api/cups/7/conclusion-image', { method: 'POST', token: editorToken })
    expect(res.status).toBe(403)
    expect(touched.writes).toBe(0)
  })
})
