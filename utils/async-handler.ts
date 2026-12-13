import type { NextFunction, Request, RequestHandler, Response } from 'express'

// Wrap async route handlers to catch errors
export const asyncHandler = (fn: (req: Request, res: Response, next: NextFunction) => unknown | Promise<unknown>): RequestHandler => {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next)
  }
}

// Standardized error response codes
export const ErrorCodes = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  CONFLICT: 'CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  BAD_REQUEST: 'BAD_REQUEST',
  CSRF_INVALID: 'CSRF_INVALID',
  DATABASE_ERROR: 'DATABASE_ERROR',
  TIMEOUT: 'TIMEOUT'
}

// Standardized error response format
export const sendError = (res: Response, statusCode: number, message: string, code: string | null = null, details: unknown = null) => {
  const response: Record<string, unknown> = {
    success: false,
    error: message,
    code: code || (statusCode === 400 ? ErrorCodes.BAD_REQUEST :
                   statusCode === 401 ? ErrorCodes.UNAUTHORIZED :
                   statusCode === 403 ? ErrorCodes.FORBIDDEN :
                   statusCode === 404 ? ErrorCodes.NOT_FOUND :
                   statusCode === 409 ? ErrorCodes.CONFLICT :
                   statusCode === 429 ? ErrorCodes.RATE_LIMITED :
                   ErrorCodes.INTERNAL_ERROR)
  }

  if (details) {
    response.details = details
  }

  return res.status(statusCode).json(response)
}

// Standardized success response format
export const sendSuccess = (res: Response, data: unknown = null, message: string | null = null, statusCode = 200) => {
  const response: Record<string, unknown> = { success: true }

  if (message) {
    response.message = message
  }

  if (data !== null) {
    response.data = data
  }

  return res.status(statusCode).json(response)
}

// Map a Postgres driver error onto the status the client should see, or null
// when it is a genuine server fault.
//
// Without this, every database error fell through to the global handler and
// became `500 Internal server error`, including requests that caused it:
//   · /api/rankings/season/999999999999999999999 → 22003 (value overflows the
//     `integer` column)      · /api/rankings/date/2024-02-30 → 22007 (the
//     `::date` cast rejects a day that does not exist)
// Both are client mistakes, both were reachable unauthenticated, and each one
// logged a full stack trace — a free log-flood primitive.
//
// The Postgres message is deliberately never returned to the client: it can
// name tables, columns and container paths, and on the restore endpoint it
// would reflect an attacker-supplied archive.
const DATA_EXCEPTIONS = new Set(['22003', '22P02', '22007', '22001', '22008', '22011', '22023'])

export const mapDatabaseError = (
  err: unknown
): { status: number; message: string; code: string } | null => {
  const code = typeof (err as { code?: unknown })?.code === 'string'
    ? ((err as { code: string }).code as string)
    : null
  if (!code) return null
  if (DATA_EXCEPTIONS.has(code)) {
    return { status: 400, code: ErrorCodes.VALIDATION_ERROR, message: 'Dữ liệu không hợp lệ (ngày tháng hoặc định dạng số)' }
  }
  if (code === '23505') return { status: 409, code: ErrorCodes.CONFLICT, message: 'Dữ liệu đã tồn tại' }
  if (code === '23503') return { status: 409, code: ErrorCodes.CONFLICT, message: 'Bản ghi liên quan không tồn tại' }
  if (code === '23514') return { status: 400, code: ErrorCodes.VALIDATION_ERROR, message: 'Dữ liệu không đáp ứng ràng buộc' }
  return null
}

// Request timeout middleware factory (Express 5 compatible)
// Replaces deprecated req.setTimeout()/res.setTimeout() with
// socket-level timeout handling. Express 5 removed the deprecated
// methods and this approach works across Express 4 and 5.
export const createTimeoutMiddleware = (timeoutMs = 30000): RequestHandler => {
  return (req, res, next) => {
    const socket = req.socket
    socket.setTimeout(timeoutMs)
    socket.once('timeout', () => {
      if (!res.headersSent) {
        sendError(res, 408, 'Request timeout', ErrorCodes.TIMEOUT)
        socket.destroy()
      }
    })

    next()
  }
}
