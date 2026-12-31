import { Router } from 'express'
import express from 'express'
import crypto from 'crypto'
import bcrypt from 'bcrypt'
import multer from 'multer'
import { body } from 'express-validator'
import { join, basename, extname, resolve, sep } from 'path'
import { createReadStream, mkdirSync } from 'fs'
import { chmod, readFile, unlink } from 'fs/promises'
import config from '../config/env.js'

import { asyncHandler } from '../utils/async-handler.js'
import { buildBulkInsert } from '../utils/bulk-insert.js'

/**
 * Backup and restore routes (admin-only).
 * Extracted from server.ts for modularity.
 */
export const createBackupRouter = ({
  db,
  authenticateToken,
  requireAdmin,
  conditionalRateLimit,
  criticalLimiter,
  exportLimiter,
  handleValidationErrors,
  rankingsCache,
  formatSecureTimestamp,
  sanitizeResponse
}) => {
  const router = Router()
  const largeBodyParser = express.json({ limit: '50mb' })

  const MAX_JSON_UPLOAD_BYTES = 50 * 1024 * 1024 // 50 MB ceiling for JSON backups

  const validateJsonBackupPayload = (backupData): string | null => {
    if (!backupData || typeof backupData !== 'object') {
      return 'Invalid backup file structure'
    }
    if (!Array.isArray(backupData.players) || !Array.isArray(backupData.seasons) || !Array.isArray(backupData.matches)) {
      return 'Invalid backup file structure (players, seasons, and matches must be arrays)'
    }
    if (backupData.users !== undefined && !Array.isArray(backupData.users)) {
      return 'Invalid backup file structure (users must be an array)'
    }
    if (backupData.cups !== undefined && !Array.isArray(backupData.cups)) {
      return 'Invalid backup file structure (cups must be an array)'
    }
    if (backupData.matches.length > 10000) return 'Too many matches in backup (max 10000)'
    if (backupData.players.length > 5000) return 'Too many players in backup (max 5000)'
    if (backupData.seasons.length > 500) return 'Too many seasons in backup (max 500)'
    if (Array.isArray(backupData.users) && backupData.users.length > 500) return 'Too many users in backup (max 500)'
    if (Array.isArray(backupData.cups) && backupData.cups.length > 500) return 'Too many cups in backup (max 500)'
    return null
  }

  const runWithRestoreLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (typeof db.withRestoreLock === 'function') {
      return db.withRestoreLock(fn)
    }
    return fn()
  }

  // ── Shared JSON restore transaction (used by /restore and /restore-file) ──
  // Clears cup/match/season/player rows, restores the backup payload with id
  // remapping, re-seeds the acting user, then fires one data-version bump.
  const executeJsonRestore = async (backupData, currentUserId, currentUsername) => {
    const hasUsers = backupData.users && backupData.users.length > 0
    const hasCups = backupData.cups && backupData.cups.length > 0
    // Wrap entire restore in a transaction for all-or-nothing semantics
    const client = await db.pool.connect()
    let matchesRestored = 0, matchesSkipped = 0
    let usersRestored = 0, usersSkipped = 0
    let cupsRestored = 0, cupsSkipped = 0
    try {
      await client.query('BEGIN')
      // Bulk mode (transaction-local): silences per-row cache-invalidation triggers
      // so this restore bumps the data version exactly once after commit and the
      // flag automatically resets on COMMIT/ROLLBACK before connection reuse.
      await client.query("SELECT set_config('tennis.cache_bulk_tx', '1', true)")

      // Clear existing data (within transaction) — cup tables first due to FK dependencies
      await client.query('DELETE FROM cup_advancements')
      await client.query('DELETE FROM cup_matches')
      await client.query('DELETE FROM cup_participants')
      await client.query('DELETE FROM cups')
      await client.query('DELETE FROM matches')
      await client.query('DELETE FROM season_players')
              // player_daily_stats has a NO-ACTION FK to players — must be deleted
      // before players or the transaction rolls back (23503)
      await client.query('DELETE FROM player_daily_stats')
      await client.query('DELETE FROM seasons')
      await client.query('DELETE FROM players')
      if (currentUserId) {
        await client.query('DELETE FROM users WHERE id != $1', [currentUserId])
      }
      await client.query('ALTER SEQUENCE players_id_seq RESTART WITH 1')
      await client.query('ALTER SEQUENCE seasons_id_seq RESTART WITH 1')
      await client.query('ALTER SEQUENCE matches_id_seq RESTART WITH 1')
      await client.query('ALTER SEQUENCE cups_id_seq RESTART WITH 1')
      await client.query('ALTER SEQUENCE cup_participants_id_seq RESTART WITH 1')
      await client.query('ALTER SEQUENCE cup_matches_id_seq RESTART WITH 1')
      await client.query('ALTER SEQUENCE cup_advancements_id_seq RESTART WITH 1')

      // Restore players
      const playerIdMap = new Map()
      for (const player of backupData.players) {
        const result = await client.query('INSERT INTO players (name) VALUES ($1) RETURNING id', [player.name])
        playerIdMap.set(Number(player.id), result.rows[0].id)
      }
      console.log(`✅ Restored ${backupData.players.length} players`)

      // Restore seasons
      const seasonIdMap = new Map()
      for (const season of backupData.seasons) {
        const result = await client.query(
          `INSERT INTO seasons (name, start_date, end_date, is_active, auto_end, description, lose_money_per_loss)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [season.name, season.start_date, season.end_date || null,
           season.is_active !== false, season.auto_end !== false,
           season.description || '', season.lose_money_per_loss ?? 20000]
        )
        const newId = result.rows[0].id
        seasonIdMap.set(Number(season.id), newId)

        if (season.players && season.players.length > 0) {
          const newPlayerIds = season.players.map(oldId => playerIdMap.get(Number(oldId))).filter(Boolean)
          for (const playerId of newPlayerIds) {
            await client.query(
              'INSERT INTO season_players (season_id, player_id, added_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
              [newId, playerId, 'restore']
            )
          }
        }
      }
      console.log(`✅ Restored ${backupData.seasons.length} seasons`)

      // Restore matches (PERF-1: batched multi-row inserts, 500 rows/chunk,
      // with a per-row fallback if a chunk fails so partial data still restores)
      const MATCH_COLUMNS = [
        { name: 'season_id' },
        { name: 'play_date' },
        { name: 'player1_id' },
        { name: 'player2_id' },
        { name: 'player3_id' },
        { name: 'player4_id' },
        { name: 'team1_score' },
        { name: 'team2_score' },
        { name: 'winning_team' },
        { name: 'match_type' },
        { name: 'created_at', expr: (p) => `COALESCE(${p}, now())` }
      ]
      const SINGLE_ROW_MATCH_INSERT =
        `INSERT INTO matches (season_id, play_date, player1_id, player2_id, player3_id, player4_id, team1_score, team2_score, winning_team, match_type, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11, now()))`
      const matchRows = []
      for (const match of backupData.matches) {
        const newSeasonId = seasonIdMap.get(Number(match.season_id))
        const newP1 = playerIdMap.get(Number(match.player1_id))
        const newP2 = match.player2_id ? playerIdMap.get(Number(match.player2_id)) : null
        const newP3 = playerIdMap.get(Number(match.player3_id))
        const newP4 = match.player4_id ? playerIdMap.get(Number(match.player4_id)) : null
        if (newSeasonId && newP1 && newP3) {
          // Validate match_type against whitelist to prevent SQL injection via backup files
          const matchType = (match.match_type === 'solo' || match.match_type === 'duo') ? match.match_type : 'duo'
          matchRows.push([
            newSeasonId, match.play_date, newP1, newP2, newP3, newP4,
            match.team1_score, match.team2_score, match.winning_team, matchType,
            match.created_at || null
          ])
        } else { matchesSkipped++ }
      }

      const BULK_INSERT_CHUNK = 500
      for (let i = 0; i < matchRows.length; i += BULK_INSERT_CHUNK) {
        const chunk = matchRows.slice(i, i + BULK_INSERT_CHUNK)
        const { text, params } = buildBulkInsert('matches', MATCH_COLUMNS, chunk)
        try {
          await client.query(text, params)
          matchesRestored += chunk.length
        } catch (e) {
          console.error('❌ Bulk match insert failed, falling back to row-by-row:', e.message)
          for (const row of chunk) {
            try {
              await client.query(SINGLE_ROW_MATCH_INSERT, row)
              matchesRestored++
            } catch (err) { console.error('❌ Error restoring match:', err.message); matchesSkipped++ }
          }
        }
      }
      console.log(`✅ Restored ${matchesRestored} matches (${matchesSkipped} skipped)`)

      // Restore cups with ID remapping
      if (hasCups) {
        const cupIdMap = new Map()
        for (const cup of backupData.cups) {
          const newSeasonId = cup.season_id ? seasonIdMap.get(Number(cup.season_id)) : null
          try {
            const cupFormat = (cup.format === 'single_elimination' || cup.format === 'double_elimination' || cup.format === 'round_robin') ? cup.format : 'single_elimination'
            const cupStatus = ['draft', 'scheduled', 'in_progress', 'completed', 'cancelled'].includes(cup.status) ? cup.status : 'draft'
            const result = await client.query(
              `INSERT INTO cups (name, season_id, format, num_teams, regulation_text, status, start_date, end_date, created_by, final_results, conclusion_image_path, conclusion_image_filename, conclusion_image_content_type, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
              [cup.name, newSeasonId, cupFormat, cup.num_teams, cup.regulation_text, cupStatus,
               cup.start_date, cup.end_date, cup.created_by, cup.final_results || '',
               cup.conclusion_image_path || '', cup.conclusion_image_filename || '',
               cup.conclusion_image_content_type || '', cup.created_at]
            )
            const newCupId = result.rows[0].id
            cupIdMap.set(Number(cup.id), newCupId)

            // Restore cup participants with player ID remapping
            const participantIdMap = new Map()
            if (cup.participants && cup.participants.length > 0) {
              for (const participant of cup.participants) {
                const newP1 = playerIdMap.get(Number(participant.player1_id))
                const newP2 = participant.player2_id ? playerIdMap.get(Number(participant.player2_id)) : null
                if (newP1) {
                  const pResult = await client.query(
                    `INSERT INTO cup_participants (cup_id, player1_id, player2_id, team_name, seed)
                     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                    [newCupId, newP1, newP2, participant.team_name, participant.seed]
                  )
                  participantIdMap.set(Number(participant.id), pResult.rows[0].id)
                }
              }
            }

            // Restore cup matches with participant ID remapping
            if (cup.matches && cup.matches.length > 0) {
              const newMatchIdMap = new Map()
              for (const match of cup.matches) {
                const newTeam1 = participantIdMap.get(Number(match.team1_participant_id))
                const newTeam2 = participantIdMap.get(Number(match.team2_participant_id))
                const newWinner = participantIdMap.get(Number(match.winner_participant_id))
                try {
                  const mResult = await client.query(
                    `INSERT INTO cup_matches (cup_id, round_number, match_number, bracket_position,
                                              team1_participant_id, team2_participant_id,
                                              team1_score, team2_score, winner_participant_id,
                                              play_date, status, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
                    [newCupId, match.round_number, match.match_number, match.bracket_position,
                     newTeam1, newTeam2, match.team1_score, match.team2_score, newWinner,
                     match.play_date, match.status, match.created_at]
                  )
                  newMatchIdMap.set(Number(match.id), mResult.rows[0].id)
                } catch (e) { console.error('❌ Error restoring cup match:', e.message) }
              }

              // Restore cup advancements with match ID remapping
              if (cup.advancements && cup.advancements.length > 0) {
                for (const adv of cup.advancements) {
                  const newFrom = newMatchIdMap.get(Number(adv.from_match_id))
                  const newTo = newMatchIdMap.get(Number(adv.to_match_id))
                  if (newFrom && newTo) {
                    try {
                      await client.query(
                        `INSERT INTO cup_advancements (from_match_id, to_match_id, winner_slot)
                         VALUES ($1, $2, $3)`,
                        [newFrom, newTo, adv.winner_slot]
                      )
                    } catch (e) { console.error('❌ Error restoring cup advancement:', e.message) }
                  }
                }
              }
            }

            cupsRestored++
          } catch (e) { console.error('❌ Error restoring cup:', e.message); cupsSkipped++ }
        }
        console.log(`✅ Restored ${cupsRestored} cups (${cupsSkipped} skipped)`)
      }

      // Restore users (within transaction)
      // C2: NEVER trust password_hash from backup — always regenerate with a random password.
      // A tampered backup could contain a bcrypt hash for a known password (e.g. "admin123"),
      // allowing the attacker to log in as any restored user.
      if (hasUsers) {
        const SALT_ROUNDS = config.bcryptRounds
        for (const user of backupData.users) {
          if (user.username === currentUsername) { usersSkipped++; continue }
          const existsUser = await client.query('SELECT COUNT(*) as count FROM users WHERE username = $1', [user.username])
          if (parseInt(existsUser.rows[0].count) > 0) { usersSkipped++; continue }
          if (user.email) {
            const existsEmail = await client.query('SELECT COUNT(*) as count FROM users WHERE email = $1', [user.email])
            if (parseInt(existsEmail.rows[0].count) > 0) { usersSkipped++; continue }
          }
          try {
            // Always generate a random password — never trust the backup's password_hash
            const randomPassword = crypto.randomBytes(32).toString('hex')
            const safeHash = await bcrypt.hash(randomPassword, SALT_ROUNDS)
            await client.query(
              `INSERT INTO users (username, email, password_hash, role, display_name, is_active, created_by, notes)
               VALUES ($1, $2, $3, $4, $5, $6, 'backup_restore', $7)`,
              [user.username, user.email, safeHash, user.role, user.display_name, user.is_active !== false, user.notes]
            )
            usersRestored++
            console.log(`⚠️ User "${user.username}" restored with random password. Use "Change Password" to set a new one.`)
          } catch (e) { console.error('Error restoring user:', e.message); usersSkipped++ }
        }
        console.log(`✅ Restored ${usersRestored} users (${usersSkipped} skipped)`)
      }

      await client.query('COMMIT')
      console.log('✅ Restore transaction committed successfully')
    } catch (error) {
      await client.query('ROLLBACK')
      console.error('❌ Restore failed, transaction rolled back:', error.message)
      throw error
    } finally {
      client.release()
    }

    // Exactly one data-version bump for the whole restore: row triggers were
    // silenced in bulk mode, so this single notification (plus the cache
    // clear) is all clients need to refresh.
    await db.notifyBulkTx()
    await rankingsCache.clear()
    return { players: backupData.players.length, seasons: backupData.seasons.length, matches: matchesRestored, cups: cupsRestored, users: usersRestored }
  }

  // ── Full Backup (JSON with users) ─────────────────────────────────────────
  router.get('/backup',
    authenticateToken, requireAdmin, conditionalRateLimit(criticalLimiter),
    asyncHandler(async (req, res) => {
      console.log(`📦 BACKUP requested by user: ${req.user.username}`)
      const maxMatches = Math.max(1, Number(process.env.BACKUP_MAX_MATCHES) || 25000)
      const countResult = await db.query('SELECT COUNT(*)::int AS count FROM matches')
      if (countResult.rows[0].count > maxMatches) {
        return res.status(413).json({
          error: `Backup exceeds ${maxMatches} matches; use the offline database backup procedure`
        })
      }
      const [players, seasons, matches, users, seasonPlayersMap, cups] = await Promise.all([
        db.getPlayers(), db.getSeasons(), db.getMatches(), db.getUsers(), db.getAllSeasonPlayers(), db.getCupsForBackup()
      ])
      const seasonsWithPlayers = seasons.map(s => ({
        ...s, players: seasonPlayersMap.get(s.id) || []
      }))
      // Strip password_hash from backup response to prevent offline brute-force attacks
      const safeUsers = users.map(({ password_hash: _ph, ...user }) => user)
      res.json(sanitizeResponse({
        version: '2.3', timestamp: new Date().toISOString(), exportedBy: req.user.username,
        players, seasons: seasonsWithPlayers, matches, users: safeUsers, cups
      }))
      console.log(`✅ Backup created successfully (${cups.length} cups, including users)`)
    })
  )

  // ── Full Restore (JSON) ───────────────────────────────────────────────────
  router.post('/restore',
    authenticateToken, requireAdmin, conditionalRateLimit(criticalLimiter), largeBodyParser,
    asyncHandler(async (req, res) => {
      const backupData = req.body
      const currentUsername = req.user.username
      const currentUserId = req.user.id
      console.log(`🔄 RESTORE requested by user: ${currentUsername}`)

      // H2: Require explicit confirmation to prevent accidental data destruction
      if (!backupData.confirmRestore) {
        return res.status(400).json({
          error: 'Xác nhận cần thiết để khôi phục dữ liệu',
          requiresConfirmation: true,
          message: 'Hành động này sẽ ghi đè toàn bộ dữ liệu hiện tại. Gửi lại với confirmRestore: true để xác nhận.'
        })
      }

      const payloadError = validateJsonBackupPayload(backupData)
      if (payloadError) {
        return res.status(400).json({ error: payloadError })
      }

      const hasUsers = backupData.users && backupData.users.length > 0
      const hasCups = backupData.cups && backupData.cups.length > 0
      console.log(`📊 Restoring: ${backupData.players.length} players, ${backupData.seasons.length} seasons, ${backupData.matches.length} matches${hasUsers ? `, ${backupData.users.length} users` : ''}${hasCups ? `, ${backupData.cups.length} cups` : ''}`)

      try {
        const restored = await runWithRestoreLock(() => executeJsonRestore(backupData, currentUserId, currentUsername))
        res.json({ success: true, message: 'Data restored successfully', restored, timestamp: formatSecureTimestamp() })
      } catch (error) {
        if (error?.code === 'RESTORE_IN_PROGRESS') {
          return res.status(409).json({
            error: 'Một lượt khôi phục khác đang chạy. Hãy chờ lượt đó kết thúc rồi thử lại.'
          })
        }
        throw error
      }
    })
  )

  // Legacy endpoint retained only to give older clients an explicit migration
  // response. The application supports one backup format: /backup + /restore.
  router.get('/backup-data',
    authenticateToken, requireAdmin,
    (_req, res) => res.status(410).json({ error: 'This backup format has been retired. Use /api/backup instead.' }),
    conditionalRateLimit(exportLimiter),
    asyncHandler(async (req, res) => {
      const [players, seasons, matches, cups] = await Promise.all([db.getPlayers(), db.getSeasons(), db.getMatches(), db.getCupsForBackup()])
      const fileName = `tennis-backup-${new Date().toISOString().split('T')[0]}-${Date.now()}.json`
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`)
      res.json({
        version: '1.1', timestamp: formatSecureTimestamp(), exportedBy: req.user.username,
        data: { players, seasons, matches, cups },
        metadata: { playersCount: players.length, seasonsCount: seasons.length, matchesCount: matches.length, cupsCount: cups.length }
      })
    })
  )

  // See the compatibility note above. This handler is unreachable after the
  // 410 response and will be removed in the next API-major cleanup.
  router.post('/restore-data',
    authenticateToken, requireAdmin,
    (_req, res) => res.status(410).json({ error: 'This restore format has been retired. Use /api/restore instead.' }),
    largeBodyParser,
    [
      body('backupData').isObject(), body('clearExisting').optional().isBoolean(),
      body('backupData.version').exists(), body('backupData.data').isObject()
    ],
    handleValidationErrors,
    asyncHandler(async (req, res) => {
      const { backupData, clearExisting = false } = req.body
      if (!backupData.data?.players || !backupData.data?.seasons || !backupData.data?.matches) {
        return res.status(400).json({ error: 'Invalid backup file structure' })
      }
      const { players, seasons, matches, cups: cupsData } = backupData.data
      const results = { playersImported: 0, seasonsImported: 0, matchesImported: 0, cupsImported: 0, errors: [] }

      // Wrap in a transaction for all-or-nothing semantics
      const client = await db.pool.connect()
      try {
        await client.query('BEGIN')
        // Bulk mode (transaction-local): silences per-row cache-invalidation triggers.
        await client.query("SELECT set_config('tennis.cache_bulk_tx', '1', true)")

        if (clearExisting) {
          await client.query('DELETE FROM cup_advancements')
          await client.query('DELETE FROM cup_matches')
          await client.query('DELETE FROM cup_participants')
          await client.query('DELETE FROM cups')
          await client.query('DELETE FROM matches')
          await client.query('DELETE FROM season_players')
          await client.query('DELETE FROM player_daily_stats')
          await client.query('DELETE FROM seasons')
          await client.query('DELETE FROM players')
        }

        for (const player of players) {
          try {
            await client.query('INSERT INTO players (name) VALUES ($1) ON CONFLICT DO NOTHING', [player.name])
            results.playersImported++
          } catch (e) {
            results.errors.push(`Player ${player.name}: ${e.message}`)
          }
        }

        const seasonMapping = new Map<string, number>()
        for (const season of seasons) {
          try {
            const result = await client.query(
              `INSERT INTO seasons (name, start_date, end_date, is_active, auto_end, description, lose_money_per_loss)
               VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
              [season.name, season.start_date, season.end_date || null,
               season.is_active !== false, season.auto_end || false,
               season.description || '', season.lose_money_per_loss ?? 20000]
            )
            seasonMapping.set(season.name, result.rows[0].id)
            results.seasonsImported++
          } catch (e) { results.errors.push(`Season ${season.name}: ${e.message}`) }
        }

        // Fetch players from DB (within transaction) and build a Map for O(1) lookups
        // instead of O(matches * players) linear search per match
        const playersResult = await client.query('SELECT id, name FROM players')
        const playerMap = new Map<string, any>(playersResult.rows.map(p => [p.name, p]))

        for (const match of matches) {
          try {
            const p1 = playerMap.get(match.player1_name)
            const p2 = match.player2_name ? playerMap.get(match.player2_name) : null
            const p3 = playerMap.get(match.player3_name)
            const p4 = match.player4_name ? playerMap.get(match.player4_name) : null
            const sid = seasonMapping.get(match.season_name)
            // Validate match_type against whitelist to prevent SQL injection via backup files
            const matchType = (match.match_type === 'solo' || match.match_type === 'duo') ? match.match_type : 'duo'

            if (p1 && p3 && sid) {
              await client.query(
                `INSERT INTO matches (season_id, play_date, player1_id, player2_id, player3_id, player4_id,
                   team1_score, team2_score, winning_team, match_type)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                [sid, match.play_date, p1.id, p2?.id || null, p3.id, p4?.id || null,
                 match.team1_score, match.team2_score, match.winning_team, matchType]
              )
              results.matchesImported++
            } else { results.errors.push(`Match ${match.id}: Missing players or season`) }
          } catch (e) { results.errors.push(`Match ${match.id}: ${e.message}`) }
        }

        // Restore cups (simple restore uses name-based lookups)
        if (cupsData && cupsData.length > 0) {
          // Build a name-to-ID map for existing players (already have playerMap above)
          // Build a name-to-ID map for seasons (already have seasonMapping above)
          for (const cup of cupsData) {
            try {
              // Find season by name if cup has a season reference
              const cupSeasonId = cup.season_id ? seasonMapping.get(cup.season_name || '') : null
              const cupFormat = (cup.format === 'single_elimination' || cup.format === 'double_elimination' || cup.format === 'round_robin') ? cup.format : 'single_elimination'
              const cupStatus = ['draft', 'scheduled', 'in_progress', 'completed', 'cancelled'].includes(cup.status) ? cup.status : 'draft'
              const result = await client.query(
                `INSERT INTO cups (name, season_id, format, num_teams, regulation_text, status, start_date, end_date, created_by)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
                [cup.name, cupSeasonId, cupFormat, cup.num_teams, cup.regulation_text, cupStatus,
                 cup.start_date, cup.end_date, cup.created_by]
              )
              const newCupId = result.rows[0].id

              // Restore participants using player name lookups
              const participantIdMap = new Map()
              if (cup.participants && cup.participants.length > 0) {
                for (const participant of cup.participants) {
                  const p1 = playerMap.get(participant.player1_name)
                  const p2 = participant.player2_name ? playerMap.get(participant.player2_name) : null
                  if (p1) {
                    const pResult = await client.query(
                      `INSERT INTO cup_participants (cup_id, player1_id, player2_id, team_name, seed)
                       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                      [newCupId, p1.id, p2?.id || null, participant.team_name, participant.seed]
                    )
                    participantIdMap.set(Number(participant.id), pResult.rows[0].id)
                  }
                }
              }

              // Restore matches using participant ID remapping
              const newMatchIdMap = new Map()
              if (cup.matches && cup.matches.length > 0) {
                for (const match of cup.matches) {
                  const newTeam1 = participantIdMap.get(Number(match.team1_participant_id))
                  const newTeam2 = participantIdMap.get(Number(match.team2_participant_id))
                  const newWinner = participantIdMap.get(Number(match.winner_participant_id))
                  try {
                    const mResult = await client.query(
                      `INSERT INTO cup_matches (cup_id, round_number, match_number, bracket_position,
                                                team1_participant_id, team2_participant_id,
                                                team1_score, team2_score, winner_participant_id, play_date, status)
                       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
                      [newCupId, match.round_number, match.match_number, match.bracket_position,
                       newTeam1, newTeam2, match.team1_score, match.team2_score, newWinner,
                       match.play_date, match.status]
                    )
                    newMatchIdMap.set(Number(match.id), mResult.rows[0].id)
                  } catch (e) { results.errors.push(`Cup match in ${cup.name}: ${e.message}`) }
                }

                // Restore advancements
                if (cup.advancements && cup.advancements.length > 0) {
                  for (const adv of cup.advancements) {
                    const newFrom = newMatchIdMap.get(Number(adv.from_match_id))
                    const newTo = newMatchIdMap.get(Number(adv.to_match_id))
                    if (newFrom && newTo) {
                      try {
                        await client.query(
                          `INSERT INTO cup_advancements (from_match_id, to_match_id, winner_slot)
                           VALUES ($1, $2, $3)`,
                          [newFrom, newTo, adv.winner_slot]
                        )
                      } catch (e) { results.errors.push(`Cup advancement in ${cup.name}: ${e.message}`) }
                    }
                  }
                }
              }

              results.cupsImported++
            } catch (e) { results.errors.push(`Cup ${cup.name}: ${e.message}`) }
          }
        }

        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        console.error('❌ Restore-data failed, transaction rolled back:', error.message)
        throw error
      } finally {
        // Session GUCs revert when the transaction ends; reset defensively
        // before the pooled client is reused.
        await client.query("SELECT set_config('tennis.cache_bulk_tx', '0', false)").catch(() => {})
        client.release()
      }

      // Exactly one data-version bump for the whole restore (see /restore).
      await db.notifyBulkTx()
      await rankingsCache.clear()
      res.json({ success: true, message: 'Data restored successfully', results, timestamp: formatSecureTimestamp() })
    }))


  // ── Clear all data ────────────────────────────────────────────────────────
  // H-CONFIRM: destructive operation requires explicit confirmation, same as
  // /restore (confirmRestore) — prevents accidental wipes from a stray request.
  router.delete('/clear-all-data',
    authenticateToken, requireAdmin, conditionalRateLimit(criticalLimiter),
    asyncHandler(async (req, res) => {
      if (req.body?.confirmClear !== true) {
        return res.status(400).json({
          error: 'Xác nhận cần thiết để xóa toàn bộ dữ liệu',
          requiresConfirmation: true,
          message: 'Hành động này sẽ xóa toàn bộ dữ liệu không thể khôi phục. Gửi lại với body { "confirmClear": true } để xác nhận.'
        })
      }
      console.log(`⚠️ CLEAR ALL DATA requested by user: ${req.user.username}`)
      try {
        await runWithRestoreLock(async () => {
          await db.clearAllData()
          // clearAllData runs in bulk mode (row triggers silenced) — publish the
          // single commit notification so clients refresh exactly once.
          await db.notifyBulkTx()
          await rankingsCache.clear()
        })
      } catch (error) {
        if (error?.code === 'RESTORE_IN_PROGRESS') {
          return res.status(409).json({
            error: 'Một lượt khôi phục khác đang chạy. Hãy chờ lượt đó kết thúc rồi thử lại.'
          })
        }
        throw error
      }
      console.log('✅ All data cleared successfully')
      res.json({ success: true, message: 'All data cleared successfully', timestamp: formatSecureTimestamp() })
    })
  )

  // ── Database file backup / restore (pg_dump custom format) ─────────────
  // Stream uploads straight to disk under config.backupRoot (mode 0700) using
  // UUID filenames instead of buffering up to 500 MB in Node.js heap RAM.
  const ALLOWED_BACKUP_EXTS = new Set(['.json', '.dump', '.sql'])
  const fileUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        try {
          mkdirSync(config.backupRoot, { recursive: true, mode: 0o700 })
          cb(null, config.backupRoot)
        } catch (err) {
          cb(err as Error, config.backupRoot)
        }
      },
      filename: (_req, file, cb) => {
        const ext = extname(basename(String(file.originalname || ''))).toLowerCase()
        const safeExt = ALLOWED_BACKUP_EXTS.has(ext) ? ext : '.bin'
        cb(null, `restore_${crypto.randomUUID()}${safeExt}`)
      }
    }),
    fileFilter: (_req, file, cb) => {
      const ext = extname(basename(String(file.originalname || ''))).toLowerCase()
      if (!ALLOWED_BACKUP_EXTS.has(ext)) {
        return cb(new Error('Unsupported backup file type (expected .json, .dump, or .sql)'))
      }
      cb(null, true)
    },
    limits: { fileSize: 500 * 1024 * 1024, files: 1 } // 500 MB
  })

  router.get('/backup-file',
    authenticateToken, requireAdmin, conditionalRateLimit(criticalLimiter),
    asyncHandler(async (req, res) => {
      const backupId = crypto.randomBytes(4).toString('hex')
      console.log(`💾 DUMP [${backupId}] requested by user: ${req.user.username}`)
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const tempName = `tennis_dump_${stamp}_${backupId}`
      const filePath = join(config.backupRoot, tempName + '.dump')
      try {
        await db.dumpDatabase(filePath)
        res.setHeader('Content-Type', 'application/octet-stream')
        res.setHeader('Content-Disposition', `attachment; filename="tennis_dump_${stamp}.dump"`)
        res.setHeader('Cache-Control', 'no-store')
        const stream = createReadStream(filePath)
        stream.on('error', err => {
          console.error(`❌ Dump stream failed [${backupId}]:`, err.message)
          unlink(filePath).catch(() => {})
          if (!res.headersSent) res.status(500).json({ error: 'Failed to stream database dump', backupId })
        })
        stream.pipe(res)
        stream.on('close', () => unlink(filePath).catch(() => {}))
      } catch (error) {
        await unlink(filePath).catch(() => {})
        console.error(`❌ Dump failed [${backupId}]:`, error.message)
        if (!res.headersSent) res.status(500).json({ error: 'Failed to create database dump', backupId })
      }
    })
  )

  // CWE-22 containment guard for Multer diskStorage paths inside config.backupRoot.
  const resolvedBackupRoot = resolve(config.backupRoot)
  const resolveBackupUploadPath = (rawPath: unknown): string | null => {
    if (!rawPath || typeof rawPath !== 'string') return null
    const candidate = resolve(rawPath)
    if (!candidate.startsWith(`${resolvedBackupRoot}${sep}`)) return null
    return candidate
  }

  router.post('/restore-file',
    authenticateToken, requireAdmin, conditionalRateLimit(criticalLimiter),
    fileUpload.single('file'),
    asyncHandler(async (req, res) => {
      const upload = req.file
      const filePath = resolveBackupUploadPath(upload?.path)
      if (!upload || !filePath || upload.size === 0) {
        if (filePath) await unlink(filePath).catch(() => {})
        return res.status(400).json({ error: 'No backup file uploaded' })
      }
      try {
        // Restrict uploaded dump permissions immediately (may contain hashes/data).
        await chmod(filePath, 0o600).catch(() => {})

        // `originalname` is whatever the uploader's browser sent: it may contain
        // path separators, control characters, or newlines, and it is interpolated
        // into the audit line below — an unsanitized value forges pm2 log entries.
        const uploadName = basename(String(upload.originalname || 'upload'))
          .replace(/[^\w.()\-,+ ]/g, '_')
          .slice(0, 120)
        const isJson = /\.json$/i.test(uploadName)
        const isBinary = /\.(dump|sql)$/i.test(uploadName)
        if (!isJson && !isBinary) {
          return res.status(400).json({ error: 'Unsupported backup file type (expected .json, .dump, or .sql)' })
        }
        // H2: explicit confirmation required (destructive operation)
        if (req.body?.confirmRestore !== 'true') {
          return res.status(400).json({
            error: 'Xác nhận cần thiết để khôi phục dữ liệu',
            requiresConfirmation: true,
            message: 'Hành động này sẽ ghi đè toàn bộ dữ liệu hiện tại. Gửi lại với confirmRestore=true để xác nhận.'
          })
        }
        const currentUserId = req.user.id
        const currentUsername = req.user.username
        // pg_restore / Postgres error text names container paths, the role it
        // connected as and the objects it touched, so it is a fingerprint of the
        // deployment. The operator gets the full text in the log under this id; the
        // caller only ever sees the id.
        const restoreId = crypto.randomBytes(4).toString('hex')
        console.log(`📥 FILE RESTORE [${restoreId}] (${isJson ? 'json' : 'file'}) requested by ${currentUsername}: ${uploadName} (${upload.size} bytes)`)

        // ── Legacy JSON backup (.json) → shared JSON restore transaction ──────
        if (isJson) {
          if (upload.size > MAX_JSON_UPLOAD_BYTES) {
            return res.status(413).json({ error: 'JSON backup file too large (max 50 MB)' })
          }
          let backupData
          try {
            const rawJson = await readFile(filePath, 'utf8')
            backupData = JSON.parse(rawJson)
          } catch {
            return res.status(400).json({ error: 'Backup file is not valid JSON. Current data left untouched.' })
          }
          const payloadError = validateJsonBackupPayload(backupData)
          if (payloadError) {
            return res.status(400).json({ error: payloadError })
          }
          try {
            const restored = await runWithRestoreLock(() => executeJsonRestore(backupData, currentUserId, currentUsername))
            console.log(`✅ JSON restore [${restoreId}] completed`)
            res.json({ success: true, message: 'Database restored from JSON backup', restored })
          } catch (error) {
            if (error?.code === 'RESTORE_IN_PROGRESS') {
              return res.status(409).json({
                error: 'Một lượt khôi phục khác đang chạy. Hãy chờ lượt đó kết thúc rồi thử lại.',
                restoreId
              })
            }
            console.error(`❌ JSON restore failed [${restoreId}] (rolled back):`, error.message)
            res.status(500).json({ error: 'JSON restore failed; the transaction was rolled back, current data is intact.', restoreId })
          }
          return
        }

        // ── Binary backup (.dump/.sql) → pg_restore into the database ─────────
        try {
          const warnings = typeof db.validateAndRestoreDatabase === 'function'
            ? await db.validateAndRestoreDatabase(filePath)
            : await (async () => {
                const problem = await db.testDumpArchive(filePath)
                if (problem) {
                  const err: Error & { code?: string; problem?: string } = new Error(problem)
                  err.code = 'ARCHIVE_INVALID'
                  err.problem = problem
                  throw err
                }
                return db.restoreDatabase(filePath)
              })()
          await db.notifyBulkTx()
          await rankingsCache.clear()
          if (warnings) console.warn(`⚠️ pg_restore warnings [${restoreId}]:`, warnings)
          console.log(`✅ File restore [${restoreId}] completed`)
          res.json({ success: true, message: 'Database restored from dump file', restoreId })
        } catch (error) {
          if (error?.code === 'RESTORE_IN_PROGRESS') {
            console.warn(`⚠️ File restore [${restoreId}] refused — another restore holds the lock`)
            return res.status(409).json({
              error: 'Một lượt khôi phục khác đang chạy. Hãy chờ lượt đó kết thúc rồi thử lại.',
              restoreId
            })
          }
          if (error?.code === 'UNSAFE_RESTORE_ROLE') {
            console.error(`❌ File restore [${restoreId}] blocked by restore-role safety check:`, error.message)
            return res.status(503).json({
              error: 'Database restore is temporarily disabled until a non-superuser restore role is configured.',
              restoreId
            })
          }
          if (error?.code === 'ARCHIVE_INVALID') {
            console.error(`❌ File restore [${restoreId}] rejected, corrupt archive:`, error.problem || error.message)
            return res.status(400).json({
              error: 'Backup file is corrupted or incomplete. Current data left untouched.',
              restoreId
            })
          }
          console.error(`❌ File restore failed [${restoreId}] (rolled back):`, error.message)
          res.status(500).json({
            error: 'Restore failed and was rolled back; your current data is intact.',
            restoreId
          })
        }
      } finally {
        await unlink(filePath).catch(() => {})
      }
    })
  )

  return router
}
