import { Router } from 'express'
import multer from 'multer'
import { body, param } from 'express-validator'
import { join } from 'path'
import fs from 'fs'
import fsPromises from 'fs/promises'
import config from '../config/env.js'
import { asyncHandler } from '../utils/async-handler.js'
import { ID_RANGE } from '../utils/param-validators.js'
import {
  createUploadFilename,
  ensureUploadDirectory,
  resolveAbsoluteUploadPath,
  resolveUploadPath,
  toStoredUploadPath,
  validateUploadedImage
} from '../lib/upload-storage.js'

const defaultHeroImage = join(process.cwd(), 'public', 'image.png')

// Upload directory
const UPLOAD_DIR = await ensureUploadDirectory('images')
await ensureUploadDirectory('seasons')

// Multer config for image uploads
const imageStorage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (_req, file, cb) => cb(null, createUploadFilename(file.mimetype))
})

const imageUploadOptions = {
  storage: imageStorage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
  fileFilter: (_req, file, cb) => {
    // SECURITY (S1): SVG removed — SVG files can contain embedded <script> tags
    // or event handlers (onload/onerror) that execute in the browser context of
    // the serving domain. This is a stored XSS vector. OWASP 2026 Top 10 A05.
    // Only allow raster image formats that cannot contain executable content.
    const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
    if (allowed.includes(file.mimetype)) {
      cb(null, true)
    } else {
      cb(new Error('Invalid image type. Only PNG, JPEG, WebP, GIF allowed.'))
    }
  }
}
const imageUpload = multer(imageUploadOptions)
const seasonImageUpload = multer({
  ...imageUploadOptions,
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      ensureUploadDirectory('seasons', String(req.params.seasonId)).then(
        directory => cb(null, directory),
        error => cb(error as Error, '')
      )
    },
    filename: (_req, file, cb) => cb(null, createUploadFilename(file.mimetype))
  })
})

// Allowed image keys for site_images
const IMAGE_KEYS = ['hero_banner', 'logo', 'favicon', 'background']
const safeImageContentType = value =>
  ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(value)
    ? value
    : 'application/octet-stream'

// Image metadata is readable by anyone, but a row also names the file on disk
// and the account that uploaded it. Those are administration details, so they
// stay out of responses to non-admin callers.
const withheldImageFields = (image) => {
  if (!image) return image
  const { storage_path: _storage_path, uploaded_by: _uploaded_by, ...rest } = image
  return rest
}

const isAdminRequest = (req) => req.user?.role === 'admin'

export const createImageRouter = ({
  db,
  checkAuth,
  authenticateToken,
  requireAdmin,
  conditionalRateLimit,
  createLimiter,
  deleteLimiter,
  handleValidationErrors,
  rankingsCache,
  sanitizeResponse,
}) => {
  const router = Router()

  // ── GET /api/images — List all active site images ──
  // Image content is public; only the write routes are admin-gated. The row
  // also carries where the file sits on disk and which account uploaded it,
  // and those two fields are of no use to a visitor rendering the banner, so
  // they are only returned to the admins who could act on them.
  router.get('/', checkAuth, asyncHandler(async (req, res) => {
    const cacheKey = 'site-images'
    const { data: images, hit: cacheHit } = await rankingsCache.getOrSet(
      cacheKey,
      () => db.getSiteImages()
    )
    if (!config.isProduction) res.set('Redis-Cache', cacheHit ? 'HIT' : 'MISS')
    const payload = isAdminRequest(req) ? images : images.map(withheldImageFields)
    res.json(sanitizeResponse(payload))
  }))

  // ── GET /api/images/:key — Get single image metadata ──
  router.get('/:key', checkAuth, [
    param('key').isIn(IMAGE_KEYS).withMessage('Invalid image key')
  ], handleValidationErrors, asyncHandler(async (req, res) => {
    const { key } = req.params
    const image = await db.getSiteImageByKey(key)
    if (!image) {
      res.status(404).json({ error: `Image "${key}" not found` })
      return
    }
    res.json(sanitizeResponse(isAdminRequest(req) ? image : withheldImageFields(image)))
  }))

  // ── GET /api/images/:key/file — Serve the actual image file ──
  router.get('/:key/file', checkAuth, [
    param('key').isIn(IMAGE_KEYS).withMessage('Invalid image key')
  ], handleValidationErrors, asyncHandler(async (req, res) => {
    const { key } = req.params
    const image = await db.getSiteImageByKey(key)
    if (!image || !image.storage_path) {
      // Fallback: serve the default image.png for hero_banner
      if (key === 'hero_banner') {
        res.sendFile(defaultHeroImage)
      } else {
        res.status(404).json({ error: `Image "${key}" not available` })
      }
      return
    }
    // CWE-22: Validate that the storage path stays within the project root
    const filePath = resolveUploadPath(image.storage_path)
    if (!filePath || !fs.existsSync(filePath)) {
      // Fallback for hero_banner
      if (key === 'hero_banner') {
        res.sendFile(defaultHeroImage)
      } else {
        res.status(404).json({ error: `Image file not found on disk` })
      }
      return
    }
    res.set({
      'Content-Type': safeImageContentType(image.content_type),
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff'
    })
    res.sendFile(filePath)
  }))

  // ── POST /api/images/:key — Upload/replace image ──
  router.post(
    '/:key',
    authenticateToken,
    requireAdmin,
    conditionalRateLimit(createLimiter),
    [param('key').isIn(IMAGE_KEYS).withMessage('Invalid image key')],
    handleValidationErrors,
    imageUpload.single('image'),
    validateUploadedImage,
    asyncHandler(async (req, res) => {
      const { key } = req.params

      if (!req.file) {
        res.status(400).json({ error: 'No image file provided' })
        return
      }

      const rawAltText = req.body?.altText
      const altText = typeof rawAltText === 'string' ? rawAltText.trim().slice(0, 255) : ''

      // CWE-22: validate containment of uploaded file path before any DB/FS operation
      const uploadedPath = resolveAbsoluteUploadPath(req.file.path)
      if (!uploadedPath) {
        res.status(400).json({ error: 'Invalid upload path' })
        return
      }

      const existing = await db.getSiteImageByKey(key)
      const storagePath = toStoredUploadPath(uploadedPath)

      try {
        await db.upsertSiteImage({
          key,
          filename: req.file.originalname,
          storage_path: storagePath,
          content_type: req.file.mimetype,
          file_size: req.file.size,
          alt_text: altText,
          uploaded_by: req.user?.username || 'admin'
        })
      } catch (err) {
        await fsPromises.unlink(uploadedPath).catch(() => {})
        throw err
      }
      // Delete the previous file only after the database safely references the
      // replacement. A failed DB write must not destroy the working image.
      if (existing?.storage_path && existing.storage_path !== storagePath) {
        const oldPath = resolveUploadPath(existing.storage_path)
        if (oldPath) {
          try { await fsPromises.unlink(oldPath) } catch { /* file may already be gone */ }
        }
      }

      await rankingsCache.invalidateOnImageChange()
      res.json({
        success: true,
        message: `Image "${key}" updated successfully`,
        url: `/api/images/${key}/file`
      })
    })
  )

  // ── PUT /api/images/:key/meta — Update metadata (alt_text, is_active) ──
  router.put(
    '/:key/meta',
    authenticateToken,
    requireAdmin,
    [
      param('key').isIn(IMAGE_KEYS).withMessage('Invalid image key'),
      body('altText').optional().isString().isLength({ max: 255 }).withMessage('Alt text too long'),
      body('isActive').optional().isBoolean().withMessage('isActive must be boolean')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const { key } = req.params
      const { altText, isActive } = req.body

      const image = await db.getSiteImageByKey(key)
      if (!image) {
        res.status(404).json({ error: `Image "${key}" not found` })
        return
      }

      await db.updateSiteImageMeta(key, { altText, isActive })
      await rankingsCache.invalidateOnImageChange()
      res.json({ success: true, message: `Image "${key}" metadata updated` })
    })
  )

  // ── DELETE /api/images/:key — Remove site image ──
  router.delete(
    '/:key',
    authenticateToken,
    requireAdmin,
    conditionalRateLimit(deleteLimiter),
    [param('key').isIn(IMAGE_KEYS).withMessage('Invalid image key')],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const { key } = req.params
      const image = await db.getSiteImageByKey(key)
      if (!image) {
        res.status(404).json({ error: `Image "${key}" not found` })
        return
      }
      // Delete old file (P6: async to avoid blocking event loop)
      if (image.storage_path) {
        const oldPath = resolveUploadPath(image.storage_path)
        if (oldPath) {
          try { await fsPromises.unlink(oldPath) } catch { /* file may already be gone */ }
        }
      }
      // Set is_active to false AND clear storage_path so the placeholder is shown
      await db.query(`UPDATE site_images SET is_active = false, storage_path = NULL, updated_at = NOW() WHERE key = $1`, [key])
      // Invalidate cache — wrapped so SSE listener errors don't 500 the response
      try { await rankingsCache.invalidateOnImageChange() } catch (err) {
        console.error('Cache invalidation failed after image delete:', err.message)
      }
      res.json({ success: true, message: `Image "${key}" removed` })
    })
  )

  // ── POST /api/images/season/:seasonId/conclusion — Upload season conclusion image ──
  router.post(
    '/season/:seasonId/conclusion',
    authenticateToken,
    requireAdmin,
    [param('seasonId').isInt(ID_RANGE).withMessage('Invalid season ID')],
    handleValidationErrors,
    seasonImageUpload.single('image'),
    validateUploadedImage,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.seasonId))

      if (!req.file) {
        res.status(400).json({ error: 'No image file provided' })
        return
      }

      // CWE-22: validate the uploaded file's path before deleting it.
      const uploadedPath = resolveAbsoluteUploadPath(req.file.path)
      if (!uploadedPath) {
        return res.status(400).json({ error: 'Invalid upload path' })
      }

      const existingSeason = await db.getSeasonById(seasonId)
      if (!existingSeason) {
        await fsPromises.unlink(uploadedPath).catch(() => {})
        return res.status(404).json({ error: 'Season not found' })
      }

      const storagePath = toStoredUploadPath(uploadedPath)

      await db.uploadSeasonConclusionImage(seasonId, {
        filename: req.file.originalname,
        storage_path: storagePath,
        content_type: req.file.mimetype,
        file_size: req.file.size
      })
      if (existingSeason.conclusion_image_path &&
          existingSeason.conclusion_image_path !== storagePath) {
        const oldPath = resolveUploadPath(existingSeason.conclusion_image_path)
        if (oldPath) await fsPromises.unlink(oldPath).catch(() => {})
      }

      await rankingsCache.invalidateOnSeasonChange()
      res.json({
        success: true,
        message: 'Conclusion image uploaded successfully',
        url: `/api/images/season/${seasonId}/conclusion/file`
      })
    })
  )

  // ── GET /api/images/season/:seasonId/conclusion/file — Serve season conclusion image ──
  // Public read (the results modal shows it to visitors); upload/delete above
  // are admin-only.
  router.get(
    '/season/:seasonId/conclusion/file',
    checkAuth,
    [param('seasonId').isInt(ID_RANGE).withMessage('Invalid season ID')],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.seasonId))
      const season = await db.getSeasonById(seasonId)
      if (!season || !season.conclusion_image_path) {
        res.status(404).json({ error: 'Conclusion image not found' })
        return
      }

      // CWE-22: Validate that the conclusion image path stays within the project root
      const filePath = resolveUploadPath(season.conclusion_image_path)
      if (!filePath || !fs.existsSync(filePath)) {
        res.status(404).json({ error: 'Image file not found on disk' })
        return
      }

      res.set({
        'Content-Type': safeImageContentType(season.conclusion_image_content_type),
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff'
      })
      res.sendFile(filePath)
    })
  )

  // ── DELETE /api/images/season/:seasonId/conclusion — Remove season conclusion image ──
  router.delete(
    '/season/:seasonId/conclusion',
    authenticateToken,
    requireAdmin,
    conditionalRateLimit(deleteLimiter),
    [param('seasonId').isInt(ID_RANGE).withMessage('Invalid season ID')],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.seasonId))
      const season = await db.getSeasonById(seasonId)

      if (!season) {
        res.status(404).json({ error: 'Season not found' })
        return
      }

      // Delete old file (P6: async to avoid blocking event loop)
      if (season.conclusion_image_path) {
        const oldPath = resolveUploadPath(season.conclusion_image_path)
        if (oldPath) {
          try { await fsPromises.unlink(oldPath) } catch { /* file may already be gone */ }
        }
      }

      await db.deleteSeasonConclusionImage(seasonId)
      await rankingsCache.invalidateOnSeasonChange()
      res.json({ success: true, message: 'Conclusion image removed' })
    })
  )

  // ── POST /api/images/season/:seasonId/banner — Upload per-season page banner ──
  router.post(
    '/season/:seasonId/banner',
    authenticateToken,
    requireAdmin,
    [param('seasonId').isInt(ID_RANGE).withMessage('Invalid season ID')],
    handleValidationErrors,
    seasonImageUpload.single('image'),
    validateUploadedImage,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.seasonId))

      if (!req.file) {
        res.status(400).json({ error: 'No image file provided' })
        return
      }

      const uploadedPath = resolveAbsoluteUploadPath(req.file.path)
      if (!uploadedPath) {
        return res.status(400).json({ error: 'Invalid upload path' })
      }

      const existingBanner = await db.getSeasonBannerImage(seasonId)
      if (!existingBanner) {
        await fsPromises.unlink(uploadedPath).catch(() => {})
        return res.status(404).json({ error: 'Season not found' })
      }

      const storagePath = toStoredUploadPath(uploadedPath)

      await db.uploadSeasonBannerImage(seasonId, {
        filename: req.file.originalname,
        storage_path: storagePath,
        content_type: req.file.mimetype,
        file_size: req.file.size
      })
      if (existingBanner.banner_image_path &&
          existingBanner.banner_image_path !== storagePath) {
        const oldPath = resolveUploadPath(existingBanner.banner_image_path)
        if (oldPath) await fsPromises.unlink(oldPath).catch(() => {})
      }

      await rankingsCache.invalidateOnSeasonChange()
      res.json({
        success: true,
        message: 'Season banner uploaded successfully',
        url: `/api/images/season/${seasonId}/banner/file`
      })
    })
  )

  // ── GET /api/images/season/:seasonId/banner/file — Serve per-season page banner ──
  router.get(
    '/season/:seasonId/banner/file',
    checkAuth,
    [param('seasonId').isInt(ID_RANGE).withMessage('Invalid season ID')],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.seasonId))
      const season = await db.getSeasonBannerImage(seasonId)
      if (!season || !season.banner_image_path) {
        res.status(404).json({ error: 'Season banner not found' })
        return
      }

      const filePath = resolveUploadPath(season.banner_image_path)
      if (!filePath || !fs.existsSync(filePath)) {
        res.status(404).json({ error: 'Image file not found on disk' })
        return
      }

      res.set({
        'Content-Type': safeImageContentType(season.banner_image_content_type),
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff'
      })
      res.sendFile(filePath)
    })
  )

  // ── DELETE /api/images/season/:seasonId/banner — Remove per-season page banner ──
  router.delete(
    '/season/:seasonId/banner',
    authenticateToken,
    requireAdmin,
    conditionalRateLimit(deleteLimiter),
    [param('seasonId').isInt(ID_RANGE).withMessage('Invalid season ID')],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.seasonId))
      const season = await db.getSeasonBannerImage(seasonId)

      if (!season) {
        res.status(404).json({ error: 'Season not found' })
        return
      }

      if (season.banner_image_path) {
        const oldPath = resolveUploadPath(season.banner_image_path)
        if (oldPath) {
          try { await fsPromises.unlink(oldPath) } catch { /* file may already be gone */ }
        }
      }

      await db.deleteSeasonBannerImage(seasonId)
      await rankingsCache.invalidateOnSeasonChange()
      res.json({ success: true, message: 'Season banner removed' })
    })
  )

  // ── POST /api/images/migrate-hero — One-time migration: copy public/image.png ──
  router.post(
    '/migrate-hero',
    authenticateToken,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const srcPath = defaultHeroImage
      if (!fs.existsSync(srcPath)) {
        res.status(404).json({ error: 'Source image.png not found' })
        return
      }

      // Copy to uploads directory
      const destPath = join(UPLOAD_DIR, 'hero-banner-migrated.png')
      fs.copyFileSync(srcPath, destPath)

      const stat = fs.statSync(destPath)
      const storagePath = toStoredUploadPath(destPath)

      await db.upsertSiteImage({
        key: 'hero_banner',
        filename: 'image.png',
        storage_path: storagePath,
        content_type: 'image/png',
        file_size: stat.size,
        alt_text: 'Banner trang chủ',
        uploaded_by: req.user?.username || 'admin'
      })

      await rankingsCache.invalidateOnImageChange()
      res.json({
        success: true,
        message: 'Hero banner migrated from public/image.png'
      })
    })
  )

  return router
}
