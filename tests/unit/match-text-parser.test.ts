import { describe, expect, it } from 'vitest'
import type { Player } from '../../shared/domain'
import {
  buildPlayerIndex,
  localToday,
  normalizeName,
  parseMatchText,
  resolveParsedMatch
} from '../../src/features/matches/match-text-parser'

const roster: Player[] = [
  { id: 1, name: 'Hưng' },
  { id: 2, name: 'Tâm' },
  { id: 3, name: 'Quân' },
  { id: 4, name: 'Tiến' },
  { id: 5, name: 'Đức' },
  { id: 6, name: 'Dũng' },
  { id: 7, name: 'Tú' },
  { id: 8, name: 'Ngọc Hải' },
  { id: 9, name: 'Mạnh Tiến' },
  { id: 10, name: 'Anh Tú' }
]

const playerIndex = buildPlayerIndex(roster)

describe('match-text-parser', () => {
  it('normalizes Vietnamese đ/Đ and diacritics', () => {
    expect(normalizeName('Đức Tâm')).toBe('duc tam')
    expect(normalizeName('đoàn')).toBe('doan')
  })

  it('formats localToday using local calendar date', () => {
    const sample = new Date(2026, 11, 12, 0, 30, 0)
    expect(localToday(sample)).toBe('2026-12-12')
  })

  it('parses space-separated duo lines and spaced/colon scores', () => {
    const input = [
      'Hưng Tâm 4-2 Quân Tiến',
      'Đức Tâm 4 : 0 Dũng Tú',
      'Hưng Quân 2 - 4 Tâm Tiến'
    ].join('\n')

    const result = parseMatchText(input, playerIndex)
    expect(result.skippedLines).toEqual([])
    expect(result.matches).toHaveLength(3)

    const resolved0 = resolveParsedMatch(result.matches[0]!, playerIndex, 1, '2026-12-12')
    expect(resolved0).toMatchObject({
      seasonId: 1,
      playDate: '2026-12-12',
      matchType: 'duo',
      player1Id: 1,
      player2Id: 2,
      player3Id: 3,
      player4Id: 4,
      team1Score: 4,
      team2Score: 2,
      winningTeam: 1
    })

    const resolved1 = resolveParsedMatch(result.matches[1]!, playerIndex, 1, '2026-12-12')
    expect(resolved1).toMatchObject({
      matchType: 'duo',
      player1Id: 5,
      player2Id: 2,
      player3Id: 6,
      player4Id: 7,
      team1Score: 4,
      team2Score: 0,
      winningTeam: 1
    })

    const resolved2 = resolveParsedMatch(result.matches[2]!, playerIndex, 1, '2026-12-12')
    expect(resolved2.winningTeam).toBe(2)
  })

  it('parses explicit duo delimiters (+, &, /, comma, và)', () => {
    const input = [
      'Hưng + Tâm 4-2 Quân & Tiến',
      'Đức / Tâm 6 - 3 Dũng, Tú',
      'Hưng và Tâm 5-1 Quân + Tiến'
    ].join('\n')

    const result = parseMatchText(input, playerIndex)
    expect(result.skippedLines).toEqual([])
    expect(result.matches).toHaveLength(3)

    for (const item of result.matches) {
      expect(item.matchType).toBe('duo')
      expect(item.player2Name).toBeTruthy()
      expect(item.player4Name).toBeTruthy()
    }

    const r0 = resolveParsedMatch(result.matches[0]!, playerIndex, 1, '2026-12-12')
    expect([r0.player1Id, r0.player2Id, r0.player3Id, r0.player4Id]).toEqual([1, 2, 3, 4])

    const r1 = resolveParsedMatch(result.matches[1]!, playerIndex, 1, '2026-12-12')
    expect([r1.player1Id, r1.player2Id, r1.player3Id, r1.player4Id]).toEqual([5, 2, 6, 7])
  })

  it('classifies exact 1-word and 2-word single players as solo', () => {
    const input = [
      'Ngọc Hải 6-4 Mạnh Tiến',
      'Hưng 3-6 Quân'
    ].join('\n')

    const result = parseMatchText(input, playerIndex)
    expect(result.matches).toHaveLength(2)

    const solo2Words = resolveParsedMatch(result.matches[0]!, playerIndex, 1, '2026-12-12')
    expect(solo2Words).toMatchObject({
      matchType: 'solo',
      player1Id: 8,
      player2Id: null,
      player3Id: 9,
      player4Id: null,
      team1Score: 6,
      team2Score: 4,
      winningTeam: 1
    })

    const solo1Word = resolveParsedMatch(result.matches[1]!, playerIndex, 1, '2026-12-12')
    expect(solo1Word).toMatchObject({
      matchType: 'solo',
      player1Id: 1,
      player2Id: null,
      player3Id: 3,
      player4Id: null,
      winningTeam: 2
    })
  })

  it('parses 4-word duo teams and score-at-end separators (vs, v., gặp, -)', () => {
    const input = [
      'Ngọc Hải Mạnh Tiến 6-4 Đức Anh Tú',
      'Hưng Tâm vs Quân Tiến 4-2',
      'Hưng + Tâm v. Quân + Tiến: 6-4',
      'Ngọc Hải gặp Mạnh Tiến 3-6',
      'Hưng - Quân 6-2'
    ].join('\n')

    const result = parseMatchText(input, playerIndex)
    expect(result.skippedLines).toEqual([])
    expect(result.matches).toHaveLength(5)

    const fourWordDuo = resolveParsedMatch(result.matches[0]!, playerIndex, 1, '2026-12-12')
    expect(fourWordDuo).toMatchObject({
      matchType: 'duo',
      player1Id: 8,
      player2Id: 9,
      player3Id: 5,
      player4Id: 10
    })

    const vsDuo = resolveParsedMatch(result.matches[1]!, playerIndex, 1, '2026-12-12')
    expect(vsDuo).toMatchObject({ matchType: 'duo', player1Id: 1, player2Id: 2, player3Id: 3, player4Id: 4 })

    const vsSolo = resolveParsedMatch(result.matches[3]!, playerIndex, 1, '2026-12-12')
    expect(vsSolo).toMatchObject({ matchType: 'solo', player1Id: 8, player3Id: 9, winningTeam: 2 })

    const dashSolo = resolveParsedMatch(result.matches[4]!, playerIndex, 1, '2026-12-12')
    expect(dashSolo).toMatchObject({ matchType: 'solo', player1Id: 1, player3Id: 3, team1Score: 6, team2Score: 2 })
  })

  it('strips numbering, bullets, timestamps, and collects invalid lines in skippedLines', () => {
    const input = [
      '',
      '1. Hưng Tâm 4-2 Quân Tiến.',
      '- Trận 2: Đức + Tâm 4-0 Dũng + Tú;',
      '[20:15] Hưng 6-3 Quân',
      'Hôm nay đánh vui quá',
      'Ngày 12-12'
    ].join('\n')

    const result = parseMatchText(input, playerIndex)
    expect(result.matches).toHaveLength(3)
    expect(result.skippedLines).toEqual(['Hôm nay đánh vui quá', 'Ngày 12-12'])
  })

  it('leaves unmatched players editable and handles ties cleanly', () => {
    const input = 'Hưng KhôngTên 4-4 Quân Khác'
    const result = parseMatchText(input, playerIndex)
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]!.winningTeam).toBe(1)

    const resolved = resolveParsedMatch(result.matches[0]!, playerIndex, 1, '2026-12-12')
    expect(resolved.player1Id).toBe(1)
    expect(resolved.player2Id).toBeNull()
    expect(resolved.player3Id).toBe(3)
    expect(resolved.player4Id).toBeNull()
  })
})
