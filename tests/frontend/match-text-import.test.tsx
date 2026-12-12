// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/app/App'
import { AppProvider } from '../../src/app/app-context'
import { localToday } from '../../src/features/matches/match-text-parser'

const initData = {
  lifetimeRankings: [],
  players: [
    { id: 1, name: 'Hưng' },
    { id: 2, name: 'Tâm' },
    { id: 3, name: 'Quân' },
    { id: 4, name: 'Tiến' },
    { id: 5, name: 'Đức' }
  ],
  seasons: [{ id: 1, name: 'Mùa 2026', start_date: '2026-01-01', end_date: null, is_active: true, auto_end: false, lose_money_per_loss: 20000 }],
  activeSeasons: [],
  playDates: [{ play_date: '2026-12-01' }],
  activeSeason: { id: 1, name: 'Mùa 2026', start_date: '2026-01-01', end_date: null, is_active: true, auto_end: false, lose_money_per_loss: 20000 },
  defaultDate: '2026-12-01',
  defaultDateRankings: [],
  defaultDateMatches: [],
  version: 1,
  isAuthenticated: true,
  user: { id: 2, username: 'editor', role: 'editor', displayName: 'Editor' },
  csrfToken: 'test-csrf'
}

class EventSourceStub {
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null
  close = vi.fn()
}

describe('direct text-to-matches import without AI', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    window.history.replaceState(null, '', '#matches')
    vi.stubGlobal('scrollTo', vi.fn())
    vi.stubGlobal('EventSource', EventSourceStub)
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/init')) return new Response(JSON.stringify(initData), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/matches/bulk-create')) return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('parses text locally defaulting to today, lets the user edit players and scores, and applies via bulk-create', async () => {
    render(<AppProvider><App /></AppProvider>)
    expect(await screen.findByRole('heading', { name: /Quản lý trận đấu/i })).toBeInTheDocument()

    fireEvent.click(screen.getByText(/Nhập nhanh từ văn bản \(không dùng AI\)/i))

    const textarea = screen.getByLabelText('Danh sách kết quả trận đấu')
    expect(textarea).toHaveAttribute('spellcheck', 'false')
    fireEvent.change(textarea, { target: { value: 'Hưng Tâm 4-2 Quân Tiến' } })
    fireEvent.click(screen.getByRole('button', { name: /Phân tích/i }))

    const applyButton = await screen.findByRole('button', { name: /Áp dụng tất cả \(1\)/i })
    expect(applyButton).toBeInTheDocument()
    expect(applyButton.parentElement).toHaveClass('parsed-review-actions')

    const reviewPanel = applyButton.closest('.parsed-review-panel') as HTMLElement
    expect(reviewPanel).not.toBeNull()

    const expectedToday = localToday()
    const batchDateInput = within(reviewPanel).getByLabelText(/Ngày thi đấu \(áp dụng cả lô\)/i)
    expect(batchDateInput).toHaveValue(expectedToday)

    const card = reviewPanel.querySelector('.parsed-match-card') as HTMLElement
    expect(card).not.toBeNull()
    expect(within(card).getByLabelText('Tỷ số đội 1')).toHaveAttribute('inputmode', 'numeric')
    expect(within(card).getByLabelText('Tỷ số đội 2')).toHaveAttribute('inputmode', 'numeric')

    // Edit player 1 from Hưng (1) to Đức (5) and score from 4:2 to 2:6
    fireEvent.change(within(card).getByLabelText('Đội 1 - Người chơi 1'), { target: { value: '5' } })
    fireEvent.change(within(card).getByLabelText('Tỷ số đội 1'), { target: { value: '2' } })
    fireEvent.change(within(card).getByLabelText('Tỷ số đội 2'), { target: { value: '6' } })

    fireEvent.click(applyButton)

    await waitFor(() => {
      const bulkCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/matches/bulk-create'))
      expect(bulkCall).toBeDefined()
      const [, init] = bulkCall!
      const payload = JSON.parse(String(init?.body))
      expect(payload).toEqual({
        matches: [
          {
            seasonId: 1,
            playDate: expectedToday,
            matchType: 'duo',
            player1Id: 5,
            player2Id: 2,
            player3Id: 3,
            player4Id: 4,
            team1Score: 2,
            team2Score: 6,
            winningTeam: 2
          }
        ]
      })
    })

    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/matches/parse-image'))).toBe(false)
  })
})
