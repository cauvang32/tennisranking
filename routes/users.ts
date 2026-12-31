import { Router } from 'express'
import { body, param } from 'express-validator'
import bcrypt from 'bcrypt'
import config from '../config/env.js'
import { asyncHandler } from '../utils/async-handler.js'
import { ID_RANGE } from '../utils/param-validators.js'

export const createAuthRouter = ({
  db,
  authenticateToken,
  requireAdmin,
  handleValidationErrors,
  conditionalRateLimit,
  createLimiter,
  updateLimiter = createLimiter,
  deleteLimiter = createLimiter,
  sanitizeResponse,
  invalidateTokenVersionCache
}) => {
  const router = Router()
  // Use centralized bcrypt rounds from config (OWASP recommended: 14 rounds)
  const SALT_ROUNDS = config.bcryptRounds

  // Get all users (admin only)
  router.get(
    '/users',
    authenticateToken,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const users = await db.getUsers()
      // Remove password_hash from response
      const safeUsers = users.map(({ password_hash: _ph, ...user }) => user)
      res.setHeader('Cache-Control', 'no-store')
      res.json(sanitizeResponse(safeUsers))
    })
  )

  // Get single user (admin only)
  router.get(
    '/users/:id',
    authenticateToken,
    requireAdmin,
    [param('id').isInt(ID_RANGE).withMessage('Invalid user ID')],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const userId = parseInt(String(req.params.id))
      const user = await db.getUserById(userId)
      if (!user) {
        return res.status(404).json({ error: 'User not found' })
      }
      // Remove password_hash from response
      const { password_hash: _ph, ...safeUser } = user
      res.json(sanitizeResponse(safeUser))
    })
  )

  // Create new user (admin only)
  router.post(
    '/users',
    authenticateToken,
    requireAdmin,
    conditionalRateLimit(createLimiter),
    [
      body('username')
        .trim()
        .isLength({ min: 3, max: 50 })
        .withMessage('Username must be 3-50 characters')
        .matches(/^[a-zA-Z0-9_]+$/)
        .withMessage('Username can only contain letters, numbers, and underscores'),
      body('password')
        .isLength({ min: 12, max: 100 })
        .withMessage('Password must be 12-100 characters'),
      body('email')
        .optional({ nullable: true, checkFalsy: true })
        .isEmail()
        .withMessage('Invalid email format'),
      body('role')
        .isIn(['admin', 'editor', 'viewer'])
        .withMessage('Role must be admin, editor, or viewer'),
      body('displayName')
        .optional()
        .trim()
        .isLength({ max: 100 })
        .withMessage('Display name must be under 100 characters'),
      body('notes')
        .optional()
        .trim()
        .isLength({ max: 2000 })
        .withMessage('Notes must be under 2000 characters'),
      body('receiveMatchNotifications')
        .optional()
        .isBoolean()
        .withMessage('receiveMatchNotifications must be a boolean'),
      body('receiveSeasonNotifications')
        .optional()
        .isBoolean()
        .withMessage('receiveSeasonNotifications must be a boolean')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const { username, password, email, role, displayName, notes } = req.body

      // Prevent username collisions with active env-based system accounts
      if (
        (!config.disableEnvAdmin && username === config.admin.username) ||
        (!config.disableEnvEditor && username === config.editor.username)
      ) {
        return res.status(400).json({ error: 'Username is reserved by a system account' })
      }
      
      // Check if username exists
      const usernameExists = await db.checkUsernameExists(username)
      if (usernameExists) {
        return res.status(400).json({ error: 'Username already exists' })
      }
      
      // Check if email exists (if provided)
      if (email) {
        const emailExists = await db.checkEmailExists(email)
        if (emailExists) {
          return res.status(400).json({ error: 'Email already exists' })
        }
      }
      
      // Hash password
      const passwordHash = await bcrypt.hash(password, SALT_ROUNDS)
      
      // Create user
      const createdBy = req.user?.username || 'system'
      const user = await db.createUser(
        username,
        email || null,
        passwordHash,
        role,
        displayName || username,
        createdBy,
        notes || null
      )
      
      res.status(201).json(sanitizeResponse({
        success: true,
        message: 'User created successfully',
        user
      }))
    })
  )

  // Update user (admin only)
  router.put(
    '/users/:id',
    authenticateToken,
    requireAdmin,
    conditionalRateLimit(updateLimiter),
    [
      param('id').isInt(ID_RANGE).withMessage('Invalid user ID'),
      body('email')
        .optional({ nullable: true, checkFalsy: true })
        .isEmail()
        .withMessage('Invalid email format'),
      body('role')
        .optional()
        .isIn(['admin', 'editor', 'viewer'])
        .withMessage('Role must be admin, editor, or viewer'),
      body('displayName')
        .optional()
        .trim()
        .isLength({ max: 100 }),
      body('isActive')
        .optional()
        .isBoolean(),
      body('notes')
        .optional()
        .trim()
        .isLength({ max: 2000 })
        .withMessage('Notes must be under 2000 characters'),
      body('receiveMatchNotifications')
        .optional()
        .isBoolean()
        .withMessage('receiveMatchNotifications must be a boolean'),
      body('receiveSeasonNotifications')
        .optional()
        .isBoolean()
        .withMessage('receiveSeasonNotifications must be a boolean')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const userId = parseInt(String(req.params.id))
      const { email, role, displayName, isActive, notes,
              receiveMatchNotifications, receiveSeasonNotifications } = req.body
      
      // Check if user exists
      const existingUser = await db.getUserById(userId)
      if (!existingUser) {
        return res.status(404).json({ error: 'User not found' })
      }
      
      // Check if email is taken by another user
      if (email) {
        const emailExists = await db.checkEmailExists(email, userId)
        if (emailExists) {
          return res.status(400).json({ error: 'Email already in use by another user' })
        }
      }

      // Only bump token version if role or active status actually changed
      const roleChanged = role !== undefined && role !== existingUser.role
      const activeChanged = isActive !== undefined && isActive !== existingUser.is_active
      const bumpTokenVersion = roleChanged || activeChanged
      
      const updatedUser = await db.updateUser(userId, {
        email,
        role,
        displayName,
        isActive,
        notes,
        bumpTokenVersion,
        receiveMatchNotifications,
        receiveSeasonNotifications
      })

      // S5: Invalidate token version cache so next auth check sees the new version
      if (invalidateTokenVersionCache) invalidateTokenVersionCache(userId)

      res.json(sanitizeResponse({
        success: true,
        message: 'User updated successfully',
        user: updatedUser
      }))
    })
  )

  // Change user password (admin only)
  router.put(
    '/users/:id/password',
    authenticateToken,
    requireAdmin,
    conditionalRateLimit(updateLimiter),
    [
      param('id').isInt(ID_RANGE).withMessage('Invalid user ID'),
      body('password')
        .isLength({ min: 12, max: 100 })
        .withMessage('Password must be 12-100 characters')
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const userId = parseInt(String(req.params.id))
      const { password } = req.body
      
      const existingUser = await db.getUserById(userId)
      if (!existingUser) {
        return res.status(404).json({ error: 'User not found' })
      }
      
      const passwordHash = await bcrypt.hash(password, SALT_ROUNDS)
      await db.updateUserPassword(userId, passwordHash)

      // S5: Invalidate token version cache (password change may trigger token revocation)
      if (invalidateTokenVersionCache) invalidateTokenVersionCache(userId)

      res.json({
        success: true,
        message: 'Password updated successfully'
      })
    })
  )

  // Delete user (admin only)
  router.delete(
    '/users/:id',
    authenticateToken,
    requireAdmin,
    conditionalRateLimit(deleteLimiter),
    [param('id').isInt(ID_RANGE).withMessage('Invalid user ID')],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const userId = parseInt(String(req.params.id))
      
      const existingUser = await db.getUserById(userId)
      if (!existingUser) {
        return res.status(404).json({ error: 'User not found' })
      }
      
      await db.deleteUser(userId)

      // S5: Invalidate token version cache so next auth check sees the deleted user
      if (invalidateTokenVersionCache) invalidateTokenVersionCache(userId)

      res.json({
        success: true,
        message: 'User deleted successfully'
      })
    })
  )

  return router
}
