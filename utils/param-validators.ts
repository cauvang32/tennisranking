/**
 * Shared express-validator bounds.
 *
 * The database columns are `integer`, so any accepted id above 2147483647 used
 * to reach Postgres and fail there as an unhandled 500 (proven live on 2026-12-13
 * via /api/rankings/season/999999999999999999999). 72 of the 80 `isInt()` calls
 * in routes/ declared a `min` but no `max`, so repeating the literal every time
 * is what let the omission spread.
 *
 * Dates have the same shape of problem: `isISO8601()` accepts `2024-02-30` and
 * `2024-01-01T00:00:00+23:59`, and both then die on the `::date` cast. Every
 * date this API stores is a calendar day (the UI uses `<input type="date">`), so
 * the accepted shape is pinned to `YYYY-MM-DD` and validated against the calendar.
 */
import type { RequestHandler } from 'express'
import { validationResult } from 'express-validator'

export const MAX_PG_INTEGER = 2147483647

/** Bounds for any primary/foreign key stored in an `integer` column. */
export const ID_RANGE = { min: 1, max: MAX_PG_INTEGER }

/** A calendar day as Postgres `date` and the React date inputs both expect. */
export const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
export const DATE_ONLY_MESSAGE = 'Valid date required (YYYY-MM-DD)'

/**
 * True only for a real calendar day written as YYYY-MM-DD.
 *
 * `isISO8601()` is not sufficient on its own, and this was measured against the
 * installed validator (13.15.35) rather than assumed:
 *   · `2024-02-30` → accepted, even with `strictMode`/`strict`, because that flag
 *     only range-checks the month — Postgres then fails the `::date` cast with
 *     SQLSTATE 22007 (a 500 on an anonymous GET).
 *   · `2024-01-01T00:00:00+23:59` → accepted as valid ISO 8601, and Postgres
 *     rejects the offset for the same cast (also a 500).
 * Round-tripping through UTC pins the day that actually exists, and the pattern
 * rejects the datetime/offset forms the `date` column cannot hold.
 */
export const isCalendarDay = (value: unknown): boolean => {
  if (typeof value !== 'string' || !DATE_ONLY.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  if (month < 1 || month > 12 || day < 1) return false
  const parsed = new Date(Date.UTC(year, month - 1, day))
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
}

/**
 * Chain helper: attach the calendar-day rule to a `body()`/`param()`/`query()`
 * chain. `isISO8601()` is kept in front of it so a syntactically broken value is
 * reported by the standard validator, while this catches the two shapes above.
 */
export const asCalendarDay = <Chain extends {
  isISO8601: (options?: unknown) => { custom: (fn: (value: unknown) => boolean) => unknown }
}>(chain: Chain) =>
  chain.isISO8601({ strict: true }).custom(isCalendarDay)

/**
 * Response gate for routers that are not handed `handleValidationErrors` through
 * `routeCtx` (export). Same payload shape as the server-wide helper so the API
 * client never has to distinguish between the two.
 */
export const rejectInvalidParams: RequestHandler = (req, res, next) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    res.status(400).json({ error: 'Validation failed', details: errors.array() })
    return
  }
  next()
}

/**
 * Normalize the two shapes a calendar day arrives in: the `YYYY-MM-DD` (or
 * `YYYY-MM-DDTHH:mm:ss`) string a client sends, and the local-midnight `Date`
 * object node-postgres hands back for a `date` column. Comparing the raw values
 * mixes a string with `Date.toString()`, which orders them wrongly.
 */
export const toCalendarDay = (value: unknown): string | null => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getFullYear()
    const month = String(value.getMonth() + 1).padStart(2, '0')
    const day = String(value.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }
  if (typeof value === 'string' && value.trim()) return value.trim().split('T')[0].split(' ')[0]
  return null
}

/**
 * Message when a window ends before it starts, or null when it is usable.
 *
 * `start_date` and `end_date` are independent columns with no CHECK, and the
 * window they define is what decides whether a fixture belongs to the season or
 * cup — so a reversed window silently rejects every match instead of failing
 * where the mistake was actually made.
 */
export const reversedWindowError = (startDate: unknown, endDate: unknown): string | null => {
  const start = toCalendarDay(startDate)
  const end = toCalendarDay(endDate)
  return start && end && end < start ? `End date ${end} is before the start date ${start}` : null
}

