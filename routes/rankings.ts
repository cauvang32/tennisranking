import { Router } from 'express'
import { param } from 'express-validator'
import config from '../config/env.js'
import { asyncHandler } from '../utils/async-handler.js'
import { ID_RANGE, DATE_ONLY_MESSAGE, isCalendarDay } from '../utils/param-validators.js'

export const createRankingRouter = ({ db, checkAuth, rankingsCache, handleValidationErrors }) => {
  const router = Router()

  router.get('/lifetime', checkAuth, asyncHandler(async (req, res) => {
    const cacheKey = 'rankings:lifetime'

    // Stampede-protected cache: only one request rebuilds on miss
    const { data: rankings, hit: cacheHit } = await rankingsCache.getOrSet(
      cacheKey,
      // Use optimized batch method (2 queries instead of N+1)
      () => db.getPlayerStatsWithFormsLifetime(5)
    )

    if (!config.isProduction) res.set('Redis-Cache', cacheHit ? 'HIT' : 'MISS')
    res.json(rankings)
  }))

  router.get('/season/:seasonId', checkAuth, [
    param('seasonId').isInt(ID_RANGE).withMessage('Invalid season ID')
  ], handleValidationErrors, asyncHandler(async (req, res) => {
    const seasonId = parseInt(String(req.params.seasonId))
    const cacheKey = `rankings:season:${seasonId}`

    // Stampede-protected cache with optimized batch query
    const { data: rankings, hit: cacheHit } = await rankingsCache.getOrSet(
      cacheKey,
      // Use optimized batch method (2 queries instead of N+1)
      () => db.getPlayerStatsWithFormsBySeason(seasonId, 5)
    )

    if (!config.isProduction) res.set('Redis-Cache', cacheHit ? 'HIT' : 'MISS')
    res.json(rankings)
  }))

  router.get('/date/:date', checkAuth, [
    param('date').custom(isCalendarDay).withMessage(DATE_ONLY_MESSAGE)
  ], handleValidationErrors, asyncHandler(async (req, res) => {
    const { date } = req.params
    const cacheKey = `rankings:date:${date}`

    // Stampede-protected cache with optimized batch query (2 queries instead of N+1)
    const { data: rankings, hit: cacheHit } = await rankingsCache.getOrSet(
      cacheKey,
      () => db.getPlayerStatsWithFormsByDate(date, 5)
    )

    if (!config.isProduction) res.set('Redis-Cache', cacheHit ? 'HIT' : 'MISS')
    res.json(rankings)
  }))

  return router
}
