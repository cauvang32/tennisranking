import { describe, it, expect } from 'vitest'
import { isCalendarDay, ID_RANGE, MAX_PG_INTEGER, reversedWindowError, toCalendarDay } from '../../utils/param-validators.js'

// These two shapes are not hypothetical: they were the payloads that returned
// HTTP 500 from anonymous GET routes on 2026-12-13, because isISO8601() accepted
// them and Postgres then failed the `::date` cast.
describe('isCalendarDay', () => {
  it('rejects a day that does not exist', () => {
    expect(isCalendarDay('2024-02-30')).toBe(false)
    expect(isCalendarDay('2025-02-29')).toBe(false) // 2025 is not a leap year
    expect(isCalendarDay('2024-04-31')).toBe(false)
    expect(isCalendarDay('2024-00-10')).toBe(false)
    expect(isCalendarDay('2024-13-01')).toBe(false)
  })

  it('rejects the datetime and offset forms a `date` column cannot hold', () => {
    expect(isCalendarDay('2024-01-01T00:00:00+23:59')).toBe(false)
    expect(isCalendarDay('2024-01-01T12:00:00Z')).toBe(false)
    expect(isCalendarDay('2024/01/01')).toBe(false)
    expect(isCalendarDay('2024-1-1')).toBe(false)
  })

  it('accepts real calendar days, including a leap day', () => {
    expect(isCalendarDay('2024-02-29')).toBe(true)
    expect(isCalendarDay('2024-01-01')).toBe(true)
    expect(isCalendarDay('2026-12-31')).toBe(true)
  })

  it('rejects non-strings without throwing', () => {
    for (const value of [undefined, null, 20240101, [], {}, '']) {
      expect(isCalendarDay(value)).toBe(false)
    }
  })
})

describe('ID_RANGE', () => {
  it('caps ids at the width of the integer column', () => {
    expect(MAX_PG_INTEGER).toBe(2147483647)
    expect(ID_RANGE).toEqual({ min: 1, max: 2147483647 })
    // The payload that produced the anonymous 500 is outside the accepted range.
    expect(999999999999999999999 > ID_RANGE.max).toBe(true)
  })
})

// start_date/end_date are separate columns with no CHECK, and the window they define
// decides whether a fixture belongs to a season or cup. Either value can arrive as the
// string a client sent or as the Date object node-postgres hands back for a date column.
describe('reversedWindowError', () => {
  it('accepts a normal window and an open-ended one', () => {
    expect(reversedWindowError('2026-01-01', '2026-12-31')).toBeNull()
    expect(reversedWindowError('2026-01-01', null)).toBeNull()
    expect(reversedWindowError('2026-01-01', '2026-01-01')).toBeNull()
  })

  it('rejects an end date before the start date', () => {
    const message = reversedWindowError('2026-05-01', '2026-04-01')
    expect(message).toContain('2026-04-01')
    expect(message).toContain('2026-05-01')
  })

  it('compares a Postgres date column against a client string correctly', () => {
    // A Date stringifies as "Fri Jan 01 2027 …", which sorts after every "2026-"
    // prefix, so comparing the raw values hid the reversal.
    const storedStart = new Date(2027, 0, 1)
    expect(toCalendarDay(storedStart)).toBe('2027-01-01')
    expect(reversedWindowError(storedStart, '2026-12-31')).toContain('is before')
  })

  it('tolerates the datetime form an older client may send', () => {
    expect(toCalendarDay('2026-12-31T18:00:00.000Z')).toBe('2026-12-31')
    expect(reversedWindowError('2026-12-31T18:00:00.000Z', '2026-12-01')).toContain('is before')
  })
})

