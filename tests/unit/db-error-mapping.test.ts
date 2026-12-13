import { describe, it, expect } from 'vitest'
import { mapDatabaseError } from '../../utils/async-handler.js'

// A pg driver error carries the SQLSTATE in `code`; these are the shapes the
// driver actually produces for the two anonymous 500s found on 2026-12-13.
const pgError = (code, message) =>
  Object.assign(new Error(message), { name: 'database_error', severity: 'ERROR', code })

describe('mapDatabaseError', () => {
  it('maps an integer overflow from an oversized id to 400', () => {
    const result = mapDatabaseError(pgError('22003', 'invalid input syntax for type integer: "999999999999999999999"'))
    expect(result).toMatchObject({ status: 400 })
    expect(result.message).not.toContain('999999999999999999999')
  })

  it('maps a non-existent calendar date to 400', () => {
    const result = mapDatabaseError(pgError('22007', 'date/time field value out of range: "2024-02-30"'))
    expect(result).toMatchObject({ status: 400 })
    expect(result.message).not.toContain('2024-02-30')
  })

  it('maps the other text-representation and length SQLSTATEs to 400', () => {
    for (const code of ['22P02', '22001', '22008', '22011', '22023']) {
      expect(mapDatabaseError(pgError(code, 'boom'))?.status).toBe(400)
    }
  })

  it('maps integrity violations to 409 without leaking constraint names', () => {
    const unique = mapDatabaseError(pgError('23505', 'duplicate key value violates unique constraint "players_name_key"'))
    expect(unique).toMatchObject({ status: 409 })
    expect(unique.message).not.toContain('players_name_key')

    const foreign = mapDatabaseError(pgError('23503', 'violates foreign key constraint "matches_season_id_fkey"'))
    expect(foreign).toMatchObject({ status: 409 })
    expect(foreign.message).not.toContain('matches_season_id_fkey')

    expect(mapDatabaseError(pgError('23514', 'violates check constraint'))?.status).toBe(400)
  })

  it('leaves genuine server faults to the caller', () => {
    expect(mapDatabaseError(new Error('connection terminated'))).toBeNull()
    expect(mapDatabaseError(pgError('57014', 'canceling statement due to statement timeout'))).toBeNull()
    expect(mapDatabaseError(pgError('53300', 'too many connections'))).toBeNull()
    expect(mapDatabaseError(undefined)).toBeNull()
    expect(mapDatabaseError({})).toBeNull()
    expect(mapDatabaseError({ code: 22003 })).toBeNull() // numeric code is not a string
  })
})
