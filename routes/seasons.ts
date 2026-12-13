import fsPromises from 'fs/promises'
import { Router } from 'express'
import { body, param } from 'express-validator'
import config from '../config/env.js'
import { resolveUploadPath } from '../lib/upload-storage.js'
import { HIGHLIGHT_ANIMATIONS, type SeasonHighlight } from '../shared/domain.js'
import { asyncHandler } from '../utils/async-handler.js'
import { withUploadMetaHidden } from '../utils/season-visibility.js'
import { ID_RANGE, isCalendarDay, reversedWindowError } from '../utils/param-validators.js'

// The season name doubles as the exported workbook's sheet name, and Excel
// rejects the characters `: \ / ? * [ '` — so the allowed set is pinned here and
// shared by create and update. POST used to enforce it while PUT did not, which
// meant renaming a season could corrupt the export while creating it could not.
const SEASON_NAME_PATTERN = /^[a-zA-Z0-9\s\u0080-\uFFFF.,-]+$/

export const createSeasonRouter = ({
  db,
  checkAuth,
  authenticateToken,
  requireAdmin,
  requireEditor,
  conditionalRateLimit,
  createLimiter,
  deleteLimiter,
  handleValidationErrors,
  rankingsCache,
  sanitizeResponse,
  pushSender
}) => {
  const router = Router()

  router.get('/', checkAuth, asyncHandler(async (req, res) => {
    const { data: seasons, hit: cacheHit } = await rankingsCache.getOrSet(
      'seasons',
      () => db.getSeasons(50)
    )
    if (!config.isProduction) res.set('Redis-Cache', cacheHit ? 'HIT' : 'MISS')
    res.json(sanitizeResponse(withUploadMetaHidden(seasons, Boolean(req.user))))
  }))

  router.get('/active', checkAuth, asyncHandler(async (req, res) => {
    const { data: seasons, hit: cacheHit } = await rankingsCache.getOrSet(
      'seasons:active',
      () => db.getActiveSeasons()
    )
    if (!config.isProduction) res.set('Redis-Cache', cacheHit ? 'HIT' : 'MISS')
    res.json(sanitizeResponse(withUploadMetaHidden(seasons, Boolean(req.user))))
  }))

  router.get('/active-one', checkAuth, asyncHandler(async (req, res) => {
    const { data: activeSeason, hit: cacheHit } = await rankingsCache.getOrSet(
      'season:active',
      () => db.getActiveSeason()
    )
    if (!config.isProduction) res.set('Redis-Cache', cacheHit ? 'HIT' : 'MISS')
    res.json(sanitizeResponse(withUploadMetaHidden(activeSeason, Boolean(req.user))))
  }))

  // Get players assigned to a specific season
  router.get('/:id/players', checkAuth, [
    param('id').isInt(ID_RANGE).withMessage('Invalid season ID')
  ], handleValidationErrors, asyncHandler(async (req, res) => {
    const seasonId = parseInt(String(req.params.id))
    const cacheKey = `season:${seasonId}:players`
    const { data: players, hit: cacheHit } = await rankingsCache.getOrSet(
      cacheKey,
      () => db.getSeasonPlayers(seasonId)
    )
    if (!config.isProduction) res.set('Redis-Cache', cacheHit ? 'HIT' : 'MISS')
    res.json(sanitizeResponse(players))
  }))

  router.post(
    '/',
    authenticateToken,
    requireAdmin,
    conditionalRateLimit(createLimiter),
    [
      body('name')
        .trim()
        .isLength({ min: 1, max: 100 }).withMessage('Season name is required')
        .matches(SEASON_NAME_PATTERN).withMessage('Season name contains invalid characters'),
      body('startDate').custom(isCalendarDay).withMessage('Valid start date is required'),
      body('endDate').optional({ nullable: true, checkFalsy: true }).custom(isCalendarDay).withMessage('Valid end date is required'),
      body('autoEnd').optional().isBoolean().withMessage('autoEnd must be boolean'),
      body('description').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 10000 }).withMessage('Description too long (max 10000 chars)'),
      body('loseMoneyPerLoss').optional().isInt({ min: 0, max: 1000000000 }).withMessage('Lose money must be between 0 and 1000000000'),
      body('playerIds').optional().isArray({ max: 1000 }).withMessage('Player IDs must be an array (max 1000)'),
      body('playerIds.*').optional().isInt(ID_RANGE).withMessage('Player ID must be an integer')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const { name, startDate, autoEnd = false, loseMoneyPerLoss = 20000, playerIds = [] } = req.body
      let { endDate, description = '' } = req.body
      endDate = endDate || null
      description = description || ''

      if (autoEnd && !endDate) {
        res.status(400).json({ success: false, error: 'Auto-end requires an end date to be set' })
        return
      }
      const orderError = reversedWindowError(startDate, endDate)
      if (orderError) {
        res.status(400).json({ success: false, error: orderError })
        return
      }

      const seasonId = await db.createSeason(name, startDate, endDate, autoEnd, description, loseMoneyPerLoss, playerIds)
      await rankingsCache.invalidateOnSeasonChange()

      // Push to all subscribers (fire-and-forget; never blocks/fails the response).
      if (pushSender) {
        pushSender.sendSeason({ id: seasonId, name })
          .catch(err => console.warn('FCM sendSeason failed:', err.message))
      }

      res.json({ success: true, id: seasonId, name, startDate, endDate, autoEnd, description, loseMoneyPerLoss, playerIds })
    })
  )

  router.put(
    '/:id',
    authenticateToken,
    requireAdmin,
    [
      param('id').isInt(ID_RANGE).withMessage('Invalid season ID'),
      body('name').optional().trim().isLength({ min: 1, max: 100 }).withMessage('Season name is required')
        .matches(SEASON_NAME_PATTERN).withMessage('Season name contains invalid characters'),
      body('startDate').optional({ nullable: true, checkFalsy: true }).custom(isCalendarDay).withMessage('Valid start date is required'),
      body('endDate').optional({ nullable: true, checkFalsy: true }).custom(isCalendarDay).withMessage('Valid end date is required'),
      body('autoEnd').optional().isBoolean().withMessage('autoEnd must be boolean'),
      body('description').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 10000 }).withMessage('Description too long (max 10000 chars)'),
      body('loseMoneyPerLoss').optional().isInt({ min: 0, max: 1000000000 }).withMessage('Lose money must be between 0 and 1000000000')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.id))
      let { name, startDate, endDate, autoEnd, description, loseMoneyPerLoss } = req.body
      // Partial update: keep existing values for omitted fields
      const existing = await db.getSeasonById(seasonId)
      if (!existing) {
        res.status(404).json({ error: 'Season not found' })
        return
      }
      name = name ?? existing.name
      startDate = startDate ?? existing.start_date
      endDate = endDate !== undefined ? endDate : existing.end_date
      autoEnd = autoEnd !== undefined ? autoEnd : existing.auto_end
      description = description !== undefined ? description : existing.description || ''
      loseMoneyPerLoss = loseMoneyPerLoss !== undefined ? loseMoneyPerLoss : existing.lose_money_per_loss

      if (autoEnd && !endDate) {
        res.status(400).json({ success: false, error: 'Auto-end requires an end date to be set' })
        return
      }
      const orderError = reversedWindowError(startDate, endDate)
      if (orderError) {
        res.status(400).json({ success: false, error: orderError })
        return
      }

      await db.updateSeason(seasonId, name, startDate, endDate, autoEnd, description, loseMoneyPerLoss, null)
      await rankingsCache.invalidateOnSeasonChange()
      res.json({ success: true, message: 'Season updated successfully' })
    })
  )

  // Add players to a season
  router.post(
    '/:id/players',
    authenticateToken,
    requireEditor,
    [
      param('id').isInt(ID_RANGE).withMessage('Invalid season ID'),
      body('playerIds').isArray({ max: 1000 }).withMessage('Player IDs must be an array (max 1000)'),
      body('playerIds.*').isInt(ID_RANGE).withMessage('Player ID must be an integer')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.id))
      const { playerIds } = req.body
      const addedBy = req.user?.username || 'admin'

      const season = await db.getSeasonById(seasonId)
      if (!season) {
        res.status(404).json({ success: false, error: 'Season not found' })
        return
      }

      await db.setSeasonPlayers(seasonId, playerIds, addedBy)
      await rankingsCache.invalidateOnSeasonChange()
      res.json({ success: true, message: 'Season players updated successfully' })
    })
  )

  // Add single player to a season
  router.post(
    '/:id/players/:playerId',
    authenticateToken,
    requireEditor,
    [
      param('id').isInt(ID_RANGE).withMessage('Invalid season ID'),
      param('playerId').isInt(ID_RANGE).withMessage('Invalid player ID')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.id))
      const playerId = parseInt(String(req.params.playerId))
      const addedBy = req.user?.username || 'admin'

      const season = await db.getSeasonById(seasonId)
      if (!season) {
        res.status(404).json({ success: false, error: 'Season not found' })
        return
      }

      await db.addPlayerToSeason(seasonId, playerId, addedBy)
      await rankingsCache.invalidateOnSeasonChange()
      res.json({ success: true, message: 'Player added to season successfully' })
    })
  )

  // Remove player from a season
  router.delete(
    '/:id/players/:playerId',
    authenticateToken,
    requireEditor,
    [
      param('id').isInt(ID_RANGE).withMessage('Invalid season ID'),
      param('playerId').isInt(ID_RANGE).withMessage('Invalid player ID')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.id))
      const playerId = parseInt(String(req.params.playerId))

      await db.removePlayerFromSeason(seasonId, playerId)
      await rankingsCache.invalidateOnSeasonChange()
      res.json({ success: true, message: 'Player removed from season successfully' })
    })
  )

  router.post(
    '/:id/end',
    authenticateToken,
    requireEditor,
    [
      param('id').isInt(ID_RANGE).withMessage('Invalid season ID'),
      body('endDate').optional().custom(isCalendarDay).withMessage('Valid end date is required')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.id))
      const endDate = req.body.endDate || new Date().toISOString().split('T')[0]
      const endedBy = req.user.username

      // /:id/reactivate refuses to act on a season that is already in the
      // requested state; /:id/end did not check at all, so a second call
      // overwrote end_date/ended_at/ended_by. Those columns define the window the
      // date-scoped rankings publish, so re-ending a season retroactively moved
      // every published standing without leaving a trace of the first end date.
      const season = await db.getSeasonById(seasonId)
      if (!season) {
        res.status(404).json({ success: false, error: 'Season not found' })
        return
      }
      if (!season.is_active) {
        res.status(409).json({ success: false, error: 'Season is already ended — reactivate it first to change the end date' })
        return
      }
      if (season.start_date && endDate < season.start_date) {
        res.status(400).json({ success: false, error: `End date ${endDate} is before the season start ${season.start_date}` })
        return
      }

      await db.endSeason(seasonId, endDate, endedBy)
      await rankingsCache.invalidateOnSeasonChange()
      res.json({ success: true, message: 'Season ended successfully' })
    })
  )

  router.post(
    '/:id/reactivate',
    authenticateToken,
    requireEditor,
    [param('id').isInt(ID_RANGE).withMessage('Invalid season ID')],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.id))
      const username = req.user?.username || 'unknown'
      const season = await db.getSeasonById(seasonId)
      if (!season) {
        res.status(404).json({ success: false, error: 'Season not found' })
        return
      }
      if (season.is_active) {
        res.status(400).json({ success: false, error: 'Season is already active' })
        return
      }
      await db.reactivateSeason(seasonId)
      await rankingsCache.invalidateOnSeasonChange()
      console.log(`✅ Season ${seasonId} reactivated by ${username}`)
      res.json({ success: true, message: 'Season reactivated successfully' })
    })
  )

  router.delete(
    '/:id',
    authenticateToken,
    requireAdmin,
    conditionalRateLimit(deleteLimiter),
    [param('id').isInt(ID_RANGE).withMessage('Invalid season ID')],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.id))
      const season = await db.getSeasonById(seasonId)
      if (!season) {
        res.status(404).json({ error: 'Season not found' })
        return
      }
      if (season.is_active) {
        res.status(400).json({ error: 'Cannot delete active season. Please end the season first.' })
        return
      }
      const banner = typeof db.getSeasonBannerImage === 'function' ? await db.getSeasonBannerImage(seasonId) : null
      await db.deleteSeason(seasonId)
      for (const relPath of [season.conclusion_image_path, banner?.banner_image_path]) {
        if (relPath) {
          const absPath = resolveUploadPath(relPath)
          if (absPath) await fsPromises.unlink(absPath).catch(() => {})
        }
      }
      await rankingsCache.invalidateOnSeasonChange()
      res.json({ success: true, message: 'Season deleted successfully' })
    })
  )

  router.post(
    '/check-expired',
    authenticateToken,
    requireEditor,
    asyncHandler(async (req, res) => {
      const expiredSeasons = await db.checkAndEndExpiredSeasons()
      if (expiredSeasons.length > 0) {
        await rankingsCache.invalidateOnSeasonChange()
      }
      res.json({ success: true, ended: expiredSeasons.length, seasons: expiredSeasons })
    })
  )

  // ── Final Results text ─────────────────────────────────────────────────────
  router.put(
    '/:id/results',
    authenticateToken,
    requireAdmin,
    [
      param('id').isInt(ID_RANGE).withMessage('Invalid season ID'),
      body('finalResults').optional().isString().isLength({ max: 10000 }).withMessage('Results text too long (max 10000 chars)')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.id))
      const season = await db.getSeasonById(seasonId)
      if (!season) {
        res.status(404).json({ error: 'Season not found' })
        return
      }
      const { finalResults } = req.body
      await db.updateSeason(seasonId, season.name, season.start_date, season.end_date, season.auto_end, season.description || '', season.lose_money_per_loss ?? null, finalResults ?? null)
      await rankingsCache.invalidateOnSeasonChange()
      res.json({ success: true, message: 'Final results updated' })
    })
  )

  // ── Ended-season player highlights (up to 2 arbitrary players) ────────────
  router.put(
    '/:id/highlights',
    authenticateToken,
    requireEditor,
    [
      param('id').isInt(ID_RANGE).withMessage('Invalid season ID'),
      body('highlights').isArray({ max: 2 }).withMessage('Maximum 2 highlighted players allowed')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const seasonId = parseInt(String(req.params.id))
      const season = await db.getSeasonById(seasonId)
      if (!season) {
        res.status(404).json({ error: 'Season not found' })
        return
      }
      if (season.is_active) {
        res.status(400).json({ error: 'Highlights can only be configured after the season has ended' })
        return
      }

      const rawList = req.body.highlights as unknown[]
      const sanitized: SeasonHighlight[] = []
      const seenPlayerIds = new Set<number>()

      for (const item of rawList) {
        if (!item || typeof item !== 'object') {
          res.status(400).json({ error: 'Invalid highlight entry' })
          return
        }
        const entry = item as Record<string, unknown>
        const playerId = Number(entry.playerId)
        if (!Number.isInteger(playerId) || playerId < 1) {
          res.status(400).json({ error: 'Invalid highlighted player ID' })
          return
        }
        if (seenPlayerIds.has(playerId)) {
          res.status(400).json({ error: 'Duplicate highlighted player ID' })
          return
        }
        seenPlayerIds.add(playerId)

        if (typeof entry.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(entry.color)) {
          res.status(400).json({ error: 'Highlight color must be a #RRGGBB hex value' })
          return
        }

        const animation = entry.animation
        if (typeof animation !== 'string' || !(HIGHLIGHT_ANIMATIONS as readonly string[]).includes(animation)) {
          res.status(400).json({ error: 'Invalid highlight animation' })
          return
        }

        let label: string | null = null
        if (entry.label !== undefined && entry.label !== null) {
          if (typeof entry.label !== 'string') {
            res.status(400).json({ error: 'Highlight label must be a string' })
            return
          }
          const trimmed = entry.label.trim()
          if (trimmed.length > 24) {
            res.status(400).json({ error: 'Highlight label must be 24 characters or fewer' })
            return
          }
          if (/[<>]/.test(trimmed)) {
            res.status(400).json({ error: 'Highlight label contains invalid characters' })
            return
          }
          label = trimmed || null
        }

        sanitized.push({
          playerId,
          color: entry.color.toLowerCase(),
          animation: animation as SeasonHighlight['animation'],
          label
        })
      }

      if (sanitized.length > 0) {
        const existingIds = await db.getExistingPlayerIds(sanitized.map(item => item.playerId))
        if (existingIds.length !== sanitized.length) {
          res.status(400).json({ error: 'One or more highlighted players do not exist' })
          return
        }
      }

      await db.updateSeasonHighlights(seasonId, sanitized)
      await rankingsCache.invalidateOnSeasonChange()
      res.json({ success: true, highlights: sanitized })
    })
  )

  return router
}
