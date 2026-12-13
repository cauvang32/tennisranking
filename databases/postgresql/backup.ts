import { DatabaseCore } from './core.js'
import { spawn } from 'node:child_process'
import { createWriteStream, createReadStream } from 'fs'
import { mkdir, chmod } from 'fs/promises'
import { join } from 'path'
import config from '../../config/env.js'

// Session-scoped advisory-lock key guarding a restore. hashtext() maps this label
// onto the bigint pg_try_advisory_lock expects, so the lock is namespaced by name
// rather than by an arbitrary magic number that could collide with another lock in
// the cluster.
const RESTORE_ADVISORY_KEY = 'tennis-file-restore'

// Role used for pg_dump/pg_restore. DB_USER is the schema owner and in this
// deployment a Postgres superuser, and an uploaded .dump is replayed with that
// role's rights — superuser reaches COPY ... PROGRAM, lo_export and ALTER
// SYSTEM, i.e. the container filesystem and the whole cluster. DB_RESTORE_USER
// points these tools at an owner-level role instead: a member of the owner role
// can drop and recreate every app object (ownership checks accept role
// membership) but cannot escalate or escape to the host.
export const resolveToolRole = (restoreUser: string | undefined, ownerUser: string): string =>
  String(restoreUser || '').trim() || ownerUser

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
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', err => { clearTimeout(timer); rejectPromise(new Error('Failed to run docker exec: ' + err.message)) })
      child.on('close', code => {
        clearTimeout(timer)
        if (code === 0) resolvePromise()
        else rejectPromise(new Error('docker exec ' + args[2] + ' exited with code ' + code + ': ' + stderr.trim().slice(0, 500)))
      })
    })
  }


  // Full database dump to a file on the host (custom format, self-describing).
  // pg_dump must stream to STDOUT: with '-f' the archive lands in the container
  // filesystem and stdout is empty, producing a 0-byte host file. The custom
  // format is self-contained, so the byte stream can be written straight to disk.
  async dumpDatabase(filePath: string): Promise<void> {
    await mkdir(join(filePath, '..'), { recursive: true })
    await new Promise<void>((resolvePromise, rejectPromise) => {
      // Full-table dump including password hashes: restrict to the app user
      // instead of inheriting the process umask (0644).
      const out = createWriteStream(filePath, { mode: 0o600 })
      out.on('error', err => rejectPromise(new Error('Failed to write dump file: ' + err.message)))
      this._runDockerDbTool(['pg_dump', '-U', this._toolRole(), '-d', this.config.database, '-Fc'], chunk => {
        out.write(chunk)
      }).then(() => out.end(err => err ? rejectPromise(err) : resolvePromise())).catch(rejectPromise)
    })
    // createWriteStream ignores `mode` when the file already exists.
    await chmod(filePath, 0o600)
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
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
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
    const scratch = 'tennis_restore_test_' + Date.now()
    try {
      const created = await this._runPsql(['CREATE DATABASE ' + scratch])
      if (created.code !== 0) return 'could not create scratch test database: ' + created.stderr.slice(0, 300)

      const restoreResult = await new Promise<number>(resolvePromise => {
        const child = spawn('docker', ['exec', '-i', config.postgresContainer, ...pgRestoreArgv(this._toolRole(), scratch)], {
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
      await this._runPsql(['DROP DATABASE IF EXISTS ' + scratch]).catch(() => { })
    }
  }


  // Restore a custom-format dump into the database. The dump is
  // self-describing, so the restore REPLACES every table: pg_restore --clean
  // drops each object before recreating it, and the whole thing runs in a
  // SINGLE transaction — on any failure it rolls back and the pre-restore
  // data stays intact (no "cleared but half-restored" state). pg_restore reads
  // the archive from STDIN (no filename given) — the host dump file is piped
  // through 'docker exec -i'.
  // Because the archive is uploaded, it is replayed as an untrusted artifact:
  // see pgRestoreArgv/resolveToolRole for why it runs as a non-superuser role
  // and why --disable-triggers is not used. The cache triggers are silenced
  // separately by the caller's bulk-mode flag (db.notifyBulkTx()).
  // The handler must call testDumpArchive() first and refuse to proceed on failure.
  async restoreDatabase(filePath: string): Promise<string | null> {
    // Two restores must never overlap: pg_restore --clean drops and recreates every
    // table, so a second concurrent --clean sees objects vanish underneath it — and
    // an edge 504 (F-9) makes the first attempt look like it failed, which is exactly
    // how an operator starts the second. The lock is a Postgres advisory lock, taken
    // on its own pooled connection for the whole spawn, because advisory locks belong
    // to the session that took them and this guard must also hold across the two PM2
    // workers (a process-local flag would not).
    const lockClient = await this.pool.connect()
    let locked = false
    try {
      const lockRow = await lockClient.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [RESTORE_ADVISORY_KEY])
      locked = lockRow.rows?.[0]?.locked === true
      if (!locked) {
        const busy: Error & { code?: string } = new Error('Another restore is already running')
        busy.code = 'RESTORE_IN_PROGRESS'
        throw busy
      }
      return await this._restoreDump(filePath)
    } finally {
      if (locked) {
        await lockClient.query('SELECT pg_advisory_unlock(hashtext($1))', [RESTORE_ADVISORY_KEY]).catch(() => {})
      }
      lockClient.release()
    }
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
      child.stderr.on('data', chunk => { stderr += chunk })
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
