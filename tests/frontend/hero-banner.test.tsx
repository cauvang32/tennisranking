// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/app/App'
import { AppProvider } from '../../src/app/app-context'
import { HeroBanner } from '../../src/components/HeroBanner'
import type { Season } from '../../shared/domain'

function mockFetchWithImages(
  images: unknown,
  options: {
    seasons?: Season[]
    playDates?: Array<{ play_date: string; season_id?: number }>
    activeSeason?: Season | null
    defaultDate?: string | null
  } = {}
) {
  const init = {
    lifetimeRankings: [],
    players: [],
    seasons: options.seasons || [],
    activeSeasons: [],
    playDates: options.playDates || [],
    activeSeason: options.activeSeason ?? null,
    defaultDate: options.defaultDate ?? null,
    defaultDateRankings: [],
    defaultDateMatches: [],
    version: 1,
    csrfToken: 'test-csrf',
    isAuthenticated: false,
    user: null
  }
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/init')) return new Response(JSON.stringify(init), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/images')) return new Response(JSON.stringify(images), { status: 200, headers: { 'Content-Type': 'application/json' } })
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
}

const heroRow = [{ key: 'hero_banner', is_active: true, alt_text: 'Bìa CLB', updated_at: '2026-09-02T10:00:00.000Z' }]

describe('HeroBanner', () => {
  beforeEach(() => { vi.stubGlobal('EventSource', class { close = vi.fn() }) })
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('renders nothing when no active hero banner is set', async () => {
    vi.stubGlobal('fetch', mockFetchWithImages([]))
    render(<AppProvider><HeroBanner /></AppProvider>)
    await waitFor(() => expect(screen.queryByRole('img')).not.toBeInTheDocument())
    expect(document.querySelector('.hero-banner')).toBeNull()
  })

  it('renders the uploaded cover image at the top with a cache-busted URL', async () => {
    vi.stubGlobal('fetch', mockFetchWithImages(heroRow))
    render(<AppProvider><HeroBanner /></AppProvider>)
    const img = await screen.findByRole('img', { name: /Bìa CLB/i })
    expect(img).toHaveClass('hero-banner-image')
    expect(img.getAttribute('src')).toContain('/images/hero_banner/file?v=2026-09-02T10')
    expect(document.querySelector('.hero-banner')).not.toBeNull()
  })

  it('shows the cover image to a visitor who is not signed in', async () => {
    // Image reads are public; only the upload/delete routes require admin.
    const fetchMock = mockFetchWithImages(heroRow)
    vi.stubGlobal('fetch', fetchMock)
    render(<AppProvider><HeroBanner /></AppProvider>)
    await screen.findByRole('img', { name: /Bìa CLB/i })
    const imageCalls = fetchMock.mock.calls.filter(call => String(call[0]).includes('/images'))
    expect(imageCalls.length).toBeGreaterThan(0)
  })

  it('hides an inactive hero banner row', async () => {
    vi.stubGlobal('fetch', mockFetchWithImages([
      { key: 'hero_banner', is_active: false, alt_text: 'Bìa CLB', updated_at: '2026-09-02T10:00:00.000Z' }
    ]))
    render(<AppProvider><HeroBanner /></AppProvider>)
    await waitFor(() => expect(screen.queryByRole('img')).not.toBeInTheDocument())
  })

  it('switches the page banner by season, daily season, newest season on lifetime, and falls back to hero_banner', async () => {
    window.history.replaceState(null, '', '#rankings')
    vi.stubGlobal('scrollTo', vi.fn())
    const seasons: Season[] = [
      {
        id: 2,
        name: 'Mùa Mới Nhất',
        start_date: '2026-09-01',
        end_date: null,
        is_active: true,
        auto_end: false,
        lose_money_per_loss: 20000,
        has_banner_image: true,
        banner_image_updated_at: '2026-09-05T00:00:00.000Z'
      },
      {
        id: 1,
        name: 'Mùa Hè',
        start_date: '2026-05-01',
        end_date: '2026-08-31',
        is_active: false,
        auto_end: false,
        lose_money_per_loss: 20000,
        has_banner_image: true,
        banner_image_updated_at: '2026-05-10T00:00:00.000Z'
      },
      {
        id: 3,
        name: 'Mùa Không Có Ảnh',
        start_date: '2026-01-01',
        end_date: '2026-04-30',
        is_active: false,
        auto_end: false,
        lose_money_per_loss: 20000,
        has_banner_image: false
      }
    ]
    vi.stubGlobal('fetch', mockFetchWithImages(heroRow, {
      seasons,
      activeSeason: seasons[0],
      defaultDate: '2026-06-15',
      playDates: [
        { play_date: '2026-06-15', season_id: 1 },
        { play_date: '2026-10-10', season_id: 2 }
      ]
    }))

    render(<AppProvider><App /></AppProvider>)
    // Default is daily view on 2026-06-15 -> belongs to season 1 ("Mùa Hè")
    const summerImg = await screen.findByRole('img', { name: 'Mùa Hè' })
    expect(summerImg.getAttribute('src')).toContain('/images/season/1/banner/file')

    // Change daily date to 2026-10-10 -> belongs to season 2 ("Mùa Mới Nhất")
    fireEvent.change(screen.getByLabelText('Ngày thi đấu'), { target: { value: '2026-10-10' } })
    const newestImg = await screen.findByRole('img', { name: 'Mùa Mới Nhất' })
    expect(newestImg.getAttribute('src')).toContain('/images/season/2/banner/file')

    // Switch to season view and pick season 3 (no custom banner) -> falls back to global hero_banner
    fireEvent.click(screen.getByRole('button', { name: 'Theo mùa' }))
    fireEvent.change(screen.getByLabelText('Mùa giải'), { target: { value: '3' } })
    const fallbackImg = await screen.findByRole('img', { name: 'Bìa CLB' })
    expect(fallbackImg.getAttribute('src')).toContain('/images/hero_banner/file')

    // Switch to lifetime ("Toàn thời gian") -> uses newest season (season 2)
    fireEvent.click(screen.getByRole('button', { name: 'Toàn thời gian' }))
    const lifetimeImg = await screen.findByRole('img', { name: 'Mùa Mới Nhất' })
    expect(lifetimeImg.getAttribute('src')).toContain('/images/season/2/banner/file')
  })
})
