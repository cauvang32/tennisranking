// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppProvider } from '../../src/app/app-context'
import { HeroBanner } from '../../src/components/HeroBanner'

const baseInit = {
  lifetimeRankings: [],
  players: [],
  seasons: [],
  activeSeasons: [],
  playDates: [],
  activeSeason: null,
  defaultDate: null,
  defaultDateRankings: [],
  defaultDateMatches: [],
  version: 1,
  csrfToken: 'test-csrf'
}

const adminInit = { ...baseInit, isAuthenticated: true, user: { id: 1, username: 'admin', role: 'admin' } }
const anonInit = { ...baseInit, isAuthenticated: false, user: null }

function mockFetchWithImages(images: unknown, init: Record<string, unknown>) {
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
    vi.stubGlobal('fetch', mockFetchWithImages([], adminInit))
    render(<AppProvider><HeroBanner /></AppProvider>)
    await waitFor(() => expect(screen.queryByRole('img')).not.toBeInTheDocument())
    expect(document.querySelector('.hero-banner')).toBeNull()
  })

  it('renders the uploaded cover image at the top with a cache-busted URL', async () => {
    vi.stubGlobal('fetch', mockFetchWithImages(heroRow, adminInit))
    render(<AppProvider><HeroBanner /></AppProvider>)
    const img = await screen.findByRole('img', { name: /Bìa CLB/i })
    expect(img).toHaveClass('hero-banner-image')
    expect(img.getAttribute('src')).toContain('/images/hero_banner/file?v=2026-09-02T10')
    expect(document.querySelector('.hero-banner')).not.toBeNull()
  })

  it('hides an inactive hero banner row', async () => {
    vi.stubGlobal('fetch', mockFetchWithImages([
      { key: 'hero_banner', is_active: false, alt_text: 'Bìa CLB', updated_at: '2026-09-02T10:00:00.000Z' }
    ], adminInit))
    render(<AppProvider><HeroBanner /></AppProvider>)
    await waitFor(() => expect(screen.queryByRole('img')).not.toBeInTheDocument())
  })

  it('does not request images for a visitor who is not an admin', async () => {
    const fetchMock = mockFetchWithImages(heroRow, anonInit)
    vi.stubGlobal('fetch', fetchMock)
    render(<AppProvider><HeroBanner /></AppProvider>)
    await waitFor(() => expect(screen.queryByRole('img')).not.toBeInTheDocument())
    const imageCalls = fetchMock.mock.calls.filter(call => String(call[0]).includes('/images'))
    expect(imageCalls).toHaveLength(0)
  })
})
