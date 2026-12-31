import { DatabaseCore } from './core.js'
import { spawn } from 'node:child_process'
import crypto from 'crypto'
import { createWriteStream, createReadStream } from 'fs'
import { mkdir, chmod, unlink } from 'fs/promises'
import { join } from 'path'
import config from '../../config/env.js'

// Session-scoped advisory-lock key guarding a restore. hashtext() maps this label
// onto the bigint pg_try_advisory_lock expects, so the lock is namespaced by name
// rather than by an arbitrary magic number that could collide with another lock in
// the cluster.
const RESTORE_ADVISORY_KEY = 'tennis-file-restore'
const MAX_TOOL_OUTPUT_BYTES = 64 * 1024
const SAFE_ROLE_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/

const appendBounded = (current: string, chunk: Buffer | string): string => {
  if (current.length >= MAX_TOOL_OUTPUT_BYTES) return current
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  const remaining = MAX_TOOL_OUTPUT_BYTES - current.length
  return current + (text.length > remaining ? text.slice(0, remaining) : text)
}

// Role used for pg_dump/pg_restore. DB_USER is the schema owner and in this
// deployment may be a Postgres superuser, and an uploaded .dump is replayed
// with that role's rights — superuser reaches COPY ... PROGRAM, lo_export and
// ALTER SYSTEM. DB_RESTORE_USER points these tools at a non-superuser role
// that has NO direct or indirect membership in any superuser role (see
// migrations/18-harden-restore-role.sql).
export const resolveToolRole = (restoreUser: string | undefined, ownerUser: string): string =>
  String(restoreUser || '').trim() || ownerUser

export interface RestoreRoleCheck {
  rolsuper: boolean
  hasSuperuserMembership: boolean
}

export const isRestoreRoleSafe = (roleInfo: RestoreRoleCheck | null | undefined): boolean => {
  if (!roleInfo) return false
  return roleInfo.rolsuper !== true && roleInfo.hasSuperuserMembership !== true
}

// pg_restore flags shared by the scratch-database validation and the real
// restore. --disable-triggers is deliberately absent: it requires superuser
// rights, and it is not needed — pg_dump orders the TOC so every TABLE DATA
// entry is restored before the TRIGGER entries are created, so no stats trigger
// can fire while rows are loaded. Verified against this schema: a scratch
// restore with these flags reproduces the source row counts and the
// player_*_stats sums exactly.
export const pgRestoreArgv = (role: string, database: string): string[] => [
  'pg_restore', '-U', role, '-d', database,
  '--no-owner', '--no-privileges', '--clean', '--if-exists', '--single-transaction'
]

export class BackupMethods extends DatabaseCore {
  // pg_dump/pg_restore connect as the (optionally reduced) tool role; the
  // scratch-database CREATE/DROP below stays on the owner account because it
  // needs CREATEDB.
  _toolRole(): string {
    return resolveToolRole(config.dbRestoreUser, this.config.user)
  }

  /**
   * Fail-closed guard before replaying any untrusted uploaded archive.
   * Verifies that the configured restore role exists, is NOT a superuser,
   * and is NOT a direct or indirect member of any superuser role (which in
   * Postgres 15 would allow `SET ROLE <superuser>` inside a malicious dump).
   */
  async assertSafeRestoreRole(role = this._toolRole()): Promise<void> {
    if (!config.isProduction && process.env.ALLOW_SUPERUSER_RESTORE === 'true') {
      return
    }
    if (config.isProduction && !config.dbRestoreUser) {
      const err: Error & { code?: string } = new Error(
        'DB_RESTORE_USER must be set in production before running pg_restore'
      )
      err.code = 'UNSAFE_RESTORE_ROLE'
      throw err
    }
    if (!SAFE_ROLE_RE.test(role)) {
      const err: Error & { code?: string } = new Error('Invalid PostgreSQL restore role name')
      err.code = 'UNSAFE_RESTORE_ROLE'
      throw err
    }
    const res = await this.pool.query(
      `SELECT r.rolsuper,
              EXISTS (
                SELECT 1
                FROM pg_roles s
                WHERE s.rolsuper
                  AND s.oid <> r.oid
                  AND pg_has_role(r.oid, s.oid, 'MEMBER')
              ) AS has_superuser_membership
       FROM pg_roles r
       WHERE r.rolname = $1`,
      [role]
    )
    const row = res.rows?.[0]
    const safe = isRestoreRoleSafe(
      row
        ? {
            rolsuper: row.rolsuper === true,
            hasSuperuserMembership: row.has_superuser_membership === true
          }
        : null
    )
    if (!safe) {
      const err: Error & { code?: string } = new Error(
        `Refusing pg_restore as role "${role}": role is missing, is a superuser, or has superuser role membership (run migration 18-harden-restore-role.sql)`
      )
      err.code = 'UNSAFE_RESTORE_ROLE'
      throw err
    }
  }

  /**
   * Hold the session-scoped Postgres advisory lock for the full duration of a
   * restore or full-database wipe so concurrent operators / PM2 workers cannot
   * interleave destructive operations.
   */
  async withRestoreLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockClient = await this.pool.connect()
    let locked = false
    try {
      const lockRow = await lockClient.query(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        [RESTORE_ADVISORY_KEY]
      )
      locked = lockRow.rows?.[0]?.locked === true
      if (!locked) {
        const busy: Error & { code?: string } = new Error('Another restore is already running')
        busy.code = 'RESTORE_IN_PROGRESS'
        throw busy
      }
      return await fn()
    } finally {
      if (locked) {
        await lockClient
          .query('SELECT pg_advisory_unlock(hashtext($1))', [RESTORE_ADVISORY_KEY])
          .catch(() => {})
      }
      lockClient.release()
    }
  }

  // ── Database file backup/restore (pg_dump / pg_restore) ─────────────────
  // pg_dump and pg_restore live in the Postgres container, not on the host, so
  // we shell out via 'docker exec' (no --privileged, no docker-socket mount —
  // we only run tools that already exist inside the image). The backup file is
  // a self-describing custom-format (.dump) archive: restoring it into a blank
  // database recreates schema (tables, indexes, triggers, sequences) AND data,
  // so a brand-new host needs no manual migration step.
  _runDockerDbTool(args: string[], onStdout?: (chunk: Buffer) => void, timeoutMs = 120000): Promise<void> {
    return new Promise<void>((resolvePromise, rejectPromise) => {
      // spawn, NOT execFile: execFile buffers stdout internally, and with
      // maxBuffer: 0 it silently drops bytes as soon as the child writes —
      // that truncated pg_dump output (and the resulting corrupt archive
      // made pg_restore segfault). spawn's 'pipe' is unbuffered.
      const child = spawn('docker', ['exec', '-i', config.postgresContainer, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false
      })
      const timer = setTimeout(() => { child.kill() }, timeoutMs)
      let stderr = ''
      child.stdout.on('data', chunk => { if (onStdout) onStdout(chunk) })
      child.stderr.on('data', chunk => { stderr = appendBounded(stderr, chunk) })
      child.on('error', err => { clearTimeout(timer); rejectPromise(new Error('Failed to run docker exec: ' + err.message)) })
      child.on('close', code => {
        clearTimeout(timer)
        if (code === 0) resolvePromise()
        else rejectPromise(new Error('docker exec ' + (args[0] || 'db-tool') + ' exited with code ' + code + ': ' + stderr.trim().slice(0, 500)))
      })
    })
  }


  // Full database dump to a file on the host (custom format, self-describing).
  // pg_dump must stream to STDOUT: with '-f' the archive lands in the container
  // filesystem and stdout is empty, producing a 0-byte host file. The custom
  // format is self-contained, so the byte stream can be written straight to disk.
  async dumpDatabase(filePath: string): Promise<void> {
    await mkdir(join(filePath, '..'), { recursive: true, mode: 0o700 })
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        // Full-table dump including password hashes: restrict to the app user
        // instead of inheriting the process umask (0644).
        const out = createWriteStream(filePath, { mode: 0o600 })
        out.on('error', err => rejectPromise(new Error('Failed to write dump file: ' + err.message)))
        this._runDockerDbTool(['pg_dump', '-U', this._toolRole(), '-d', this.config.database, '-Fc'], chunk => {
          out.write(chunk)
        }).then(() => out.end(err => err ? rejectPromise(err) : resolvePromise())).catch(err => {
          out.destroy()
          rejectPromise(err)
        })
      })
      // createWriteStream ignores `mode` when the file already exists.
      await chmod(filePath, 0o600)
    } catch (error) {
      await unlink(filePath).catch(() => {})
      throw error
    }
  }


  // Run a one-off psql command inside the Postgres container. Defaults to the
  // 'postgres' maintenance database — CREATE/DROP DATABASE cannot run against a
  // connected database.
  _runPsql(args: string[], database?: string, timeoutMs = 120000): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn('docker', ['exec', '-i', config.postgresContainer, 'psql', '-U', this.config.user, '-v', 'ON_ERROR_STOP=1', '-d', database || 'postgres', '-t', '-A', '-c', args.join(' ')], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false
      })
      const timer = setTimeout(() => { child.kill() }, timeoutMs)
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout = appendBounded(stdout, chunk) })
      child.stderr.on('data', chunk => { stderr = appendBounded(stderr, chunk) })
      child.on('error', err => { clearTimeout(timer); rejectPromise(new Error('Failed to run docker exec: ' + err.message)) })
      child.on('close', code => {
        clearTimeout(timer)
        resolvePromise({ code: code ?? -1, stdout: stdout.trim(), stderr: stderr.trim() })
      })
    })
  }


  // Verify a backup archive BEFORE any destructive step: restore it into a
  // throwaway scratch database with the SAME flags the real restore uses,
  // require at least one table to come back, then drop the scratch DB.
  // pg_restore SEGFAULTS (exit 139) on truncated custom-format archives
  // instead of reporting an error, so a corrupt upload must be caught before
  // we touch the real database. Using PostgreSQL itself as the validator
  // avoids hand-parsing the binary archive format.
  async testDumpArchive(filePath: string): Promise<string | null> {
    const role = this._toolRole()
    await this.assertSafeRestoreRole(role)
    const scratch = 'tennis_restore_test_' + crypto.randomUUID().replace(/-/g, '')
    const ownerClause = SAFE_ROLE_RE.test(role) ? ` OWNER "${role}"` : ''
    try {
      const created = await this._runPsql([`CREATE DATABASE "${scratch}"${ownerClause}`])
      if (created.code !== 0) return 'could not create scratch test database: ' + created.stderr.slice(0, 300)

      const restoreResult = await new Promise<number>(resolvePromise => {
        const child = spawn('docker', ['exec', '-i', config.postgresContainer, ...pgRestoreArgv(role, scratch)], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false
        })
        const timer = setTimeout(() => { child.kill() }, 300000)
        const input = createReadStream(filePath)
        input.on('error', () => { clearTimeout(timer); child.kill(); resolvePromise(-1) })
        input.pipe(child.stdin)
        child.on('error', () => { clearTimeout(timer); resolvePromise(-1) })
        child.on('close', code => { clearTimeout(timer); resolvePromise(code ?? -1) })
      })
      if (restoreResult !== 0) {
        return 'pg_restore failed on the test database (exit ' + restoreResult + '). The archive is corrupt or incomplete.'
      }

      // Require at least one table actually landed — a truncated archive can
      // surface as a non-fatal pg_restore error while restoring nothing.
      const tables = await this._runPsql(['SELECT count(*) FROM pg_tables WHERE schemaname = \'public\''], scratch)
      if (tables.code !== 0) return 'scratch table check failed: ' + tables.stderr.slice(0, 300)
      const tableCount = Number(String(tables.stdout).trim() || 0)
      if (tableCount < 1) return 'pg_restore finished but restored no tables; the archive appears empty or corrupt'
      return null
    } finally {
      await this._runPsql([`DROP DATABASE IF EXISTS "${scratch}"`]).catch(() => { })
    }
  }


  // Validate and restore a custom-format dump under a single advisory lock
  // so two concurrent restores never collide during scratch validation or live replay.
  async validateAndRestoreDatabase(filePath: string): Promise<string | null> {
    return this.withRestoreLock(async () => {
      await this.assertSafeRestoreRole()
      const problem = await this.testDumpArchive(filePath)
      if (problem) {
        const err: Error & { code?: string; problem?: string } = new Error(problem)
        err.code = 'ARCHIVE_INVALID'
        err.problem = problem
        throw err
      }
      return await this._restoreDump(filePath)
    })
  }

  // Restore a custom-format dump into the database (single transaction,
  // advisory-locked, non-superuser role verified).
  async restoreDatabase(filePath: string): Promise<string | null> {
    return this.withRestoreLock(async () => {
      await this.assertSafeRestoreRole()
      return await this._restoreDump(filePath)
    })
  }

  async _restoreDump(filePath: string): Promise<string | null> {
    return new Promise<string | null>((resolvePromise, rejectPromise) => {
      const child = spawn('docker', ['exec', '-i', config.postgresContainer, ...pgRestoreArgv(this._toolRole(), this.config.database)], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false
      })
      const timer = setTimeout(() => { child.kill() }, 300000)
      const input = createReadStream(filePath)
      input.on('error', err => { clearTimeout(timer); child.kill(); rejectPromise(new Error('Failed to read dump file: ' + err.message)) })
      input.pipe(child.stdin)
      let stderr = ''
      child.stdout.on('data', () => {})
      child.stderr.on('data', chunk => { stderr = appendBounded(stderr, chunk) })
      child.on('error', err => { clearTimeout(timer); rejectPromise(new Error('Failed to run docker exec: ' + err.message)) })
      child.on('close', code => {
        clearTimeout(timer)
        // With --single-transaction the restore is all-or-nothing: any error
        // aborts the whole transaction and rolls back. So exit code 1 (which
        // pg_restore also uses for "completed with errors") must be treated
        // as FAILURE, never silently accepted — otherwise a partial restore
        // is reported as success and data is quietly missing.
        if (code === 0) resolvePromise(stderr.trim().slice(0, 1000) || null)
        else rejectPromise(new Error('pg_restore exited with code ' + code + ' (rolled back): ' + stderr.trim().slice(0, 500)))
      })
    })
  }


}
