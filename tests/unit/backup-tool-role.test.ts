import { describe, expect, it } from 'vitest'

// config/env.ts exits the process when its required secrets are missing, so the
// environment has to be complete before the module is imported.
process.env.ADMIN_USERNAME = 'test_admin'
process.env.ADMIN_PASSWORD = 'test_password'
process.env.EDITOR_USERNAME = 'test_editor'
process.env.EDITOR_PASSWORD = 'test_password'
process.env.JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long_xyz'
process.env.CSRF_SECRET = 'test_csrf_secret_at_least_32_characters_long_xyz'
process.env.DB_USER = 'test_owner'
process.env.DB_NAME = 'test_db'
process.env.DB_PASSWORD = 'test_password'

const { resolveToolRole, pgRestoreArgv } = await import('../../databases/postgresql/backup.js')

describe('resolveToolRole', () => {
  it('uses the configured restore role when one is set', () => {
    expect(resolveToolRole('tennis_restore', 'owner')).toBe('tennis_restore')
  })

  it('falls back to the owner account when unset or blank', () => {
    expect(resolveToolRole('', 'owner')).toBe('owner')
    expect(resolveToolRole(undefined, 'owner')).toBe('owner')
    expect(resolveToolRole('   ', 'owner')).toBe('owner')
  })

  it('trims surrounding whitespace so a stray space cannot break the command', () => {
    expect(resolveToolRole(' tennis_restore ', 'owner')).toBe('tennis_restore')
  })
})

describe('pgRestoreArgv', () => {
  const args = pgRestoreArgv('tennis_restore', 'tennis_ranking')

  it('connects as the requested role and database', () => {
    expect(args.slice(0, 5)).toEqual(['pg_restore', '-U', 'tennis_restore', '-d', 'tennis_ranking'])
  })

  it('never uses --disable-triggers, which requires superuser rights', () => {
    expect(args).not.toContain('--disable-triggers')
  })

  it('keeps the restore atomic and owner-agnostic', () => {
    expect(args).toContain('--single-transaction')
    expect(args).toContain('--clean')
    expect(args).toContain('--if-exists')
    expect(args).toContain('--no-owner')
    expect(args).toContain('--no-privileges')
  })
})
