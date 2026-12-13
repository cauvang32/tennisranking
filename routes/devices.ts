import { Router } from 'express'
import { body } from 'express-validator'
import { asyncHandler } from '../utils/async-handler.js'
import config from '../config/env.js'

/**
 * Device registration router for FCM push notifications.
 *
 * POST /api/devices/register — upsert an FCM token for the signed-in user.
 * README documents this endpoint as "Editor+", so the route now enforces
 * exactly that. It used to run on `checkAuth` (auth optional), which let any
 * anonymous caller insert rows into `devices` and consume the per-IP guest
 * bucket, bounded only by 60 requests/hour/IP. `user_id` is still null for the
 * env-based admin/editor accounts, so the per-IP cap below stays meaningful.
 * CSRF is enforced by globalCSRFProtection (this route is no longer exempted).
 */
export const createDeviceRouter = ({
  db,
  authenticateToken,
  requireEditor,
  conditionalRateLimit,
  deviceRegisterLimiter,
  handleValidationErrors
}) => {
  const router = Router()

  router.post(
    '/register',
    authenticateToken,
    requireEditor,
    conditionalRateLimit(deviceRegisterLimiter),
    [
      body('token').isString().trim().isLength({ min: 10, max: 4096 })
        .withMessage('Token is required'),
      body('platform').isString().customSanitizer(v => String(v).toLowerCase())
        .isIn(['android', 'ios']).withMessage('Invalid platform'),
      body('appVersion').optional({ nullable: true }).isString().isLength({ max: 32 })
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const { token, platform, appVersion = null } = req.body
      const userId = req.user?.id ?? null
      const registeredIp = req.ip

      // Bloat prevention (FCM manage-tokens guidance + a per-IP cap as well).
      // DB-backed users are capped at maxDevicesPerUser. Callers whose token
      // carries no numeric id — the env-based admin/editor accounts — are
      // capped at maxGuestDevicesPerIp because there is no user_id to scope the
      // limit to. The FCM_TOKEN_RETENTION_DAYS sweep is the long-term backstop.
      if (userId !== null) {
        const count = await db.countDevicesByUserId(userId)
        if (count >= config.fcm.maxDevicesPerUser) {
          return res.status(429).json({
            success: false,
            error: `Device limit reached (${count}/${config.fcm.maxDevicesPerUser}). Remove an old device or wait for stale tokens to be reaped.`
          })
        }
      } else if (registeredIp) {
        const count = await db.countGuestDevicesByIp(registeredIp)
        if (count >= config.fcm.maxGuestDevicesPerIp) {
          return res.status(429).json({
            success: false,
            error: `Guest device limit reached for this IP (${count}/${config.fcm.maxGuestDevicesPerIp}). Please sign in or wait for stale tokens to be reaped.`
          })
        }
      }

      await db.upsertDevice(userId, token, platform, appVersion, registeredIp)
      res.json({ success: true, message: 'Device registered' })
    })
  )

  return router
}
