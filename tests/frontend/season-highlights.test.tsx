// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/app/App'
import { AppProvider } from '../../src/app/app-context'

const players = [
  { id: 1, name: 'An' },
  { id: 2, name: 'Bình' },
  { id: 3, name: 'Cường' },
  { id: 4, name: 'Dũng' },
  { id: 5, name: 'Hải' }
]

const seasonRankings = [
  { player_id: 1, player_name: 'An', wins: 10, losses: 1, points: 31, win_rate: 90.9, total_money: 20000, form: [] },
  { player_id: 2, player_name: 'Bình', wins: 8, losses: 3, points: 25, win_rate: 72.7, total_money: 60000, form: [] },
  { player_id: 3, player_name: 'Cường', wins: 6, losses: 5, points: 19, win_rate: 54.5, total_money: 100000, form: [] },
  { player_id: 4, player_name: 'Dũng', wins: 4, losses: 7, points: 13, win_rate: 36.4, total_money: 140000, form: [] },
  { player_id: 5, player_name: 'Hải', wins: 2, losses: 9, points: 7, win_rate: 18.2, total_money: 180000, form: [] }
]

const makeInitData = (role: 'editor' | 'viewer' | null = 'editor') => ({
  lifetimeRankings: [],
  players,
  seasons: [
    {
      id: 10,
      name: 'Mùa Đang Đấu',
      start_date: '2026-10-01',
      end_date: null,
      is_active: true,
      auto_end: false,
      lose_money_per_loss: 20000,
      highlighted_players: []
    },
    {
      id: 5,
      name: 'Mùa Đã Kết Thúc',
      start_date: '2026-01-01',
      end_date: '2026-06-30',
      is_active: false,
      auto_end: false,
      lose_money_per_loss: 20000,
      highlighted_players: [
        { playerId: 3, color: '#10b981', animation: 'neon', label: 'MVP' },
        { playerId: 5, color: '#ec4899', animation: 'sparkle', label: 'Nỗ lực' }
      ]
    }
  ],
  activeSeasons: [],
  playDates: [{ play_date: '2026-12-01', season_id: 10 }],
  activeSeason: {
    id: 10,
    name: 'Mùa Đang Đấu',
    start_date: '2026-10-01',
    end_date: null,
    is_active: true,
    auto_end: false,
    lose_money_per_loss: 20000,
    highlighted_players: []
  },
  defaultDate: '2026-12-01',
  defaultDateRankings: [],
  defaultDateMatches: [],
  version: 1,
  isAuthenticated: Boolean(role),
  user: role ? { id: 2, username: role, role, displayName: role } : null,
  csrfToken: 'test-csrf'
})

class EventSourceStub {
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null
  close = vi.fn()
}

describe('ended-season player highlights', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    window.history.replaceState(null, '', '#rankings')
    vi.stubGlobal('scrollTo', vi.fn())
    vi.stubGlobal('EventSource', EventSourceStub)
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/init')) return new Response(JSON.stringify(makeInitData('editor')), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/rankings/season/')) return new Response(JSON.stringify(seasonRankings), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (url.includes('/highlights')) return new Response(JSON.stringify({ success: true, highlights: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('highlights arbitrary non-top-ranked players on ended seasons and allows editor customization', async () => {
    render(<AppProvider><App /></AppProvider>)
    await screen.findByRole('heading', { name: /Bảng xếp hạng/i })

    fireEvent.click(screen.getByRole('button', { name: 'Theo mùa' }))
    await screen.findByText('Cường')

    // Active season must not show the highlight config button
    expect(screen.queryByRole('button', { name: /Đánh dấu nổi bật/i })).not.toBeInTheDocument()

    // Switch to the ended season
    fireEvent.change(screen.getByLabelText('Mùa giải'), { target: { value: '5' } })

    const highlightBtn = await screen.findByRole('button', { name: /Đánh dấu nổi bật/i })
    expect(highlightBtn).toBeInTheDocument()

    const cuongRow = screen.getByText('Cường').closest('tr')!
    expect(cuongRow).toHaveClass('highlighted-row', 'hl-anim-neon')
    expect(cuongRow.style.getPropertyValue('--hl-color')).toBe('#10b981')
    expect(within(cuongRow).getByText('★ MVP')).toBeInTheDocument()

    const haiRow = screen.getByText('Hải').closest('tr')!
    expect(haiRow).toHaveClass('highlighted-row', 'hl-anim-sparkle')
    expect(haiRow.style.getPropertyValue('--hl-color')).toBe('#ec4899')
    expect(within(haiRow).getByText('★ Nỗ lực')).toBeInTheDocument()

    // Rank #1 (An) is NOT highlighted
    const anRow = screen.getByText('An').closest('tr')!
    expect(anRow).not.toHaveClass('highlighted-row')

    // Open highlight editor modal and update slot 1
    fireEvent.click(highlightBtn)
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Người chơi nổi bật 1'), { target: { value: '4' } })
    fireEvent.change(within(dialog).getByLabelText('Mã màu 1'), { target: { value: '#ff5500' } })
    fireEvent.change(within(dialog).getByLabelText('Hiệu ứng 1'), { target: { value: 'rainbow' } })
    fireEvent.change(within(dialog).getByLabelText('Nhãn 1'), { target: { value: 'Ngôi sao' } })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu nổi bật' }))

    await waitFor(() => {
      const putCall = fetchMock.mock.calls.find(([url, init]) =>
        String(url).includes('/api/seasons/5/highlights') && init?.method === 'PUT'
      )
      expect(putCall).toBeDefined()
      const payload = JSON.parse(String(putCall![1]?.body))
      expect(payload).toEqual({
        highlights: [
          { playerId: 4, color: '#ff5500', animation: 'rainbow', label: 'Ngôi sao' },
          { playerId: 5, color: '#ec4899', animation: 'sparkle', label: 'Nỗ lực' }
        ]
      })
    })
  })
})
