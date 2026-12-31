import type { MatchInput, MatchType, Player } from '../../../shared/domain'

export interface IndexedPlayer {
  id: number
  name: string
  norm: string
}

export interface ParsedMatch {
  player1Name: string
  player2Name?: string | null
  player3Name: string
  player4Name?: string | null
  team1Score: number
  team2Score: number
  winningTeam: 1 | 2
  matchType: MatchType
  rawLine?: string
}

export type ParsedDraft = MatchInput & { rawLine?: string }

export interface TextParseResult {
  matches: ParsedMatch[]
  skippedLines: string[]
}

export function localToday(now = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

// Vietnamese accent-stripping: map đ/Đ before NFD decomposition drops combining marks,
// then lowercase and strip anything that is not a-z0-9 or spaces.
export function normalizeName(value: string): string {
  return value
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function buildPlayerIndex(players: Player[]): IndexedPlayer[] {
  return players.map(player => ({ id: player.id, name: player.name, norm: normalizeName(player.name) }))
}

function scoreWordAgainstPlayer(word: string, playerNorm: string): number {
  if (word === playerNorm) return 10
  const playerWords = playerNorm.split(/\s+/).filter(Boolean)
  const last = playerWords[playerWords.length - 1]
  if (last && word === last) return 10
  if (playerWords[0] && word === playerWords[0]) return 7
  if (playerNorm.includes(word)) return 7
  if (last && last.startsWith(word)) return 5
  if (last && word.startsWith(last)) return 5
  return 0
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (!m) return n
  if (!n) return m
  let prev: number[] = Array.from({ length: n + 1 }, (_, i) => i)
  for (let i = 1; i <= m; i++) {
    const cur: number[] = new Array<number>(n + 1)
    cur[0] = i
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[n] ?? 0
}

export function fuzzyMatchPlayer(
  name: string | null | undefined,
  playerIndex: IndexedPlayer[],
  excludeIds?: Set<number>
): number {
  const target = normalizeName(name || '')
  if (!target) return 0
  const pool = excludeIds?.size ? playerIndex.filter(entry => !excludeIds.has(entry.id)) : playerIndex
  const exact = pool.find(entry => entry.norm === target)
  if (exact) return exact.id
  const substring = pool.find(entry => entry.norm.includes(target) || target.includes(entry.norm))
  if (substring) return substring.id
  const words = target.split(/\s+/).filter(Boolean)
  const wordMatch = (pred: (word: string) => boolean) => pool.find(entry => entry.norm.split(/\s+/).some(pred))
  if (words.length >= 2) {
    const last = words[words.length - 1]!
    const nick = wordMatch(w => w === last || last.startsWith(w) || w.startsWith(last))
    if (nick) return nick.id
  }
  const first = words[0]
  if (first) {
    const firstHit = wordMatch(w => w === first || first.startsWith(w) || w.startsWith(first))
    if (firstHit) return firstHit.id
  }
  if (words.length > 3 || target.length <= 20) {
    let best = Infinity
    let bestId = 0
    for (const entry of pool) {
      const d = levenshtein(target, entry.norm)
      if (d < best && d <= 3) {
        best = d
        bestId = entry.id
      }
    }
    if (bestId) return bestId
  }
  return 0
}

export function mapTeamNameToPair(
  teamName: string | null | undefined,
  playerIndex: IndexedPlayer[]
): { p1: number | null; p2: number | null; isExactSingle: boolean } {
  const normalized = normalizeName(teamName || '')
  if (!normalized) return { p1: null, p2: null, isExactSingle: false }

  const exactSingle = playerIndex.find(entry => entry.norm === normalized)
  if (exactSingle) return { p1: exactSingle.id, p2: null, isExactSingle: true }

  const words = normalized.split(/\s+/).filter(Boolean)
  if (!words.length) return { p1: null, p2: null, isExactSingle: false }

  const candidates = playerIndex
    .map(entry => ({ id: entry.id, score: words.reduce((sum, w) => sum + scoreWordAgainstPlayer(w, entry.norm), 0) }))
    .filter(entry => entry.score > 0)
  if (!candidates.length) return { p1: null, p2: null, isExactSingle: false }
  candidates.sort((a, b) => b.score - a.score)

  const top = candidates[0]!
  const countCovered = (norm: string) => words.reduce((count, w) => count + (scoreWordAgainstPlayer(w, norm) > 0 ? 1 : 0), 0)
  if (words.length === 1 && candidates.length <= 2) {
    return { p1: top.id, p2: null, isExactSingle: false }
  }

  const firstWordPos = (norm: string) => {
    const idx = words.findIndex(w => scoreWordAgainstPlayer(w, norm) > 0)
    return idx === -1 ? words.length : idx
  }

  let bestPair: { p1: number | null; p2: number | null } | null = null
  let bestTotal = -1
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]!
      const b = candidates[j]!
      const normA = playerIndex.find(entry => entry.id === a.id)!.norm
      const normB = playerIndex.find(entry => entry.id === b.id)!.norm
      let covered = 0
      for (const w of words) if (scoreWordAgainstPlayer(w, normA) > 0 || scoreWordAgainstPlayer(w, normB) > 0) covered++
      const coveredA = countCovered(normA)
      const coveredB = countCovered(normB)
      // Require both players to contribute distinct word coverage so a single matched
      // word does not falsely pair two similarly named players.
      if (covered <= Math.max(coveredA, coveredB)) continue
      const total = a.score + b.score + (covered === words.length ? 20 : 0)
      if (total > bestTotal) {
        bestTotal = total
        const orderAB = firstWordPos(normA) <= firstWordPos(normB)
        bestPair = orderAB ? { p1: a.id, p2: b.id } : { p1: b.id, p2: a.id }
      }
    }
  }
  if (bestPair && bestTotal >= words.length * 3) return { ...bestPair, isExactSingle: false }
  return { p1: top.id, p2: null, isExactSingle: false }
}

function clampScore(raw: string): number {
  const num = Number.parseInt(raw, 10)
  if (!Number.isFinite(num)) return 0
  return Math.max(0, Math.min(100, num))
}

const MAX_PARSE_LINES = 500
const MAX_LINE_LENGTH = 500

function trimEdgeChars(value: string, chars: string): string {
  let start = 0
  let end = value.length
  while (start < end && chars.includes(value[start]!)) start++
  while (end > start && chars.includes(value[end - 1]!)) end--
  return value.slice(start, end)
}

function splitPartners(side: string): { p1: string; p2: string | null; explicitDuo: boolean } {
  // Collapse whitespace once upfront so splits run in linear time without backtracking.
  const collapsed = side.trim().replace(/\s+/g, ' ')
  const cleaned = trimEdgeChars(collapsed, ':;-–—').trim()
  const parts = cleaned
    .split(/ ?(?:\+|&|\/|,) ?| và /i)
    .map(part => part.trim())
    .filter(Boolean)
  if (parts.length >= 2) {
    return { p1: parts[0]!, p2: parts[1]!, explicitDuo: true }
  }
  return { p1: cleaned, p2: null, explicitDuo: false }
}

function stripLineDecorators(rawLine: string): string {
  // Collapse repeated whitespace once upfront to guarantee linear-time matching.
  let line = rawLine.trim().replace(/\s+/g, ' ')
  // Optional chat timestamp prefix like "[20:15] " or "20:15 " when followed by text
  line = line.replace(/^\[?\d{1,2}:\d{2}\]? (?=\S)/, '')
  // Optional match label or numbering prefix ("Trận 1:", "1.", "#2)", "- ")
  line = line.replace(/^(?:trận|match|set) ?\d{1,4} ?[:.)-] ?/i, '')
  line = line.replace(/^(?:#?\d{1,4} ?[.):-]|[-•*–—]) /, '')
  // Trailing sentence punctuation (linear scan)
  line = trimEdgeChars(line, '.,;').trim()
  return line
}

function extractSidesAndScore(line: string): { side1: string; side2: string; score1: number; score2: number } | null {
  // Input `line` already has whitespace collapsed to single spaces and bounded length.
  // Shape A: score in the middle, e.g. "Hưng Tâm 4-2 Quân Tiến" or "Hưng + Tâm 4 : 2 Quân + Tiến"
  const middleMatch = line.match(/^([^]+?) (\d{1,2}) ?[-:–—] ?(\d{1,2}) ([^]+)$/)
  if (middleMatch) {
    const side1 = middleMatch[1]!.trim()
    const score1 = clampScore(middleMatch[2]!)
    const score2 = clampScore(middleMatch[3]!)
    const side2 = middleMatch[4]!.trim()
    if (side1 && side2) return { side1, side2, score1, score2 }
  }

  // Shape B: score at the end, e.g. "Hưng Tâm vs Quân Tiến 4-2" or "Hưng Tâm - Quân Tiến: 4-2"
  const trailingMatch = line.match(/^([^]+?)(?: ?: ?| )(\d{1,2}) ?[-:–—] ?(\d{1,2})$/)
  if (trailingMatch) {
    const teamsPart = trailingMatch[1]!.trim()
    const score1 = clampScore(trailingMatch[2]!)
    const score2 = clampScore(trailingMatch[3]!)
    const vsSplit = teamsPart.split(/ (?:vs\.?|v\.?|gặp|đấu) /i)
    if (vsSplit.length === 2 && vsSplit[0]!.trim() && vsSplit[1]!.trim()) {
      return { side1: vsSplit[0]!.trim(), side2: vsSplit[1]!.trim(), score1, score2 }
    }
    const dashSplit = teamsPart.split(/ [-–—|] /)
    if (dashSplit.length === 2 && dashSplit[0]!.trim() && dashSplit[1]!.trim()) {
      return { side1: dashSplit[0]!.trim(), side2: dashSplit[1]!.trim(), score1, score2 }
    }
  }

  return null
}

function isExactPlayerName(name: string, playerIndex: IndexedPlayer[]): boolean {
  const norm = normalizeName(name)
  return Boolean(norm) && playerIndex.some(entry => entry.norm === norm)
}

export function parseMatchText(text: string, playerIndex?: IndexedPlayer[]): TextParseResult {
  const matches: ParsedMatch[] = []
  const skippedLines: string[] = []

  const rawLines = String(text || '').split(/\r?\n/).slice(0, MAX_PARSE_LINES)
  for (const raw of rawLines) {
    const trimmed = raw.trim().slice(0, MAX_LINE_LENGTH)
    if (!trimmed) continue

    const cleaned = stripLineDecorators(trimmed)
    const extracted = extractSidesAndScore(cleaned)
    if (!extracted) {
      skippedLines.push(trimmed)
      continue
    }

    const left = splitPartners(extracted.side1)
    const right = splitPartners(extracted.side2)
    if (!left.p1 || !right.p1) {
      skippedLines.push(trimmed)
      continue
    }

    const hasExplicitDuo = left.explicitDuo || right.explicitDuo
    let matchType: MatchType
    if (hasExplicitDuo) {
      matchType = 'duo'
    } else if (playerIndex) {
      const leftWords = normalizeName(left.p1).split(/\s+/).filter(Boolean).length
      const rightWords = normalizeName(right.p1).split(/\s+/).filter(Boolean).length
      const leftSingle = leftWords <= 1 || isExactPlayerName(left.p1, playerIndex)
      const rightSingle = rightWords <= 1 || isExactPlayerName(right.p1, playerIndex)
      matchType = leftSingle && rightSingle ? 'solo' : 'duo'
    } else {
      const leftWords = left.p1.split(/\s+/).filter(Boolean).length
      const rightWords = right.p1.split(/\s+/).filter(Boolean).length
      matchType = leftWords > 1 || rightWords > 1 ? 'duo' : 'solo'
    }

    matches.push({
      player1Name: left.p1,
      player2Name: left.p2,
      player3Name: right.p1,
      player4Name: right.p2,
      team1Score: extracted.score1,
      team2Score: extracted.score2,
      winningTeam: extracted.score2 > extracted.score1 ? 2 : 1,
      matchType,
      rawLine: trimmed
    })
  }

  return { matches, skippedLines }
}

export function resolveParsedMatch(
  item: ParsedMatch,
  playerIndex: IndexedPlayer[],
  seasonId: number,
  playDate: string
): ParsedDraft {
  const side1 = item.player2Name
    ? (() => {
        const p1 = fuzzyMatchPlayer(item.player1Name, playerIndex)
        const p2 = fuzzyMatchPlayer(item.player2Name, playerIndex, p1 ? new Set([p1]) : undefined)
        return { p1: p1 || null, p2: p2 || null, isExactSingle: false }
      })()
    : mapTeamNameToPair(item.player1Name, playerIndex)

  const side2 = item.player4Name
    ? (() => {
        const p1 = fuzzyMatchPlayer(item.player3Name, playerIndex)
        const p2 = fuzzyMatchPlayer(item.player4Name, playerIndex, p1 ? new Set([p1]) : undefined)
        return { p1: p1 || null, p2: p2 || null, isExactSingle: false }
      })()
    : mapTeamNameToPair(item.player3Name, playerIndex)

  let matchType: MatchType = item.matchType
  if (matchType === 'solo' && (side1.p2 || side2.p2)) {
    matchType = 'duo'
  } else if (matchType === 'duo' && !item.player2Name && !item.player4Name && side1.isExactSingle && side2.isExactSingle) {
    matchType = 'solo'
  }

  return {
    seasonId,
    playDate,
    matchType,
    player1Id: side1.p1 || 0,
    player2Id: matchType === 'duo' ? side1.p2 : null,
    player3Id: side2.p1 || 0,
    player4Id: matchType === 'duo' ? side2.p2 : null,
    team1Score: item.team1Score,
    team2Score: item.team2Score,
    winningTeam: item.winningTeam,
    rawLine: item.rawLine
  }
}
