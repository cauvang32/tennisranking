import { useEffect, useMemo, useState } from 'react'
import type { Season, SiteImage } from '../../shared/domain'
import { api } from '../api/client'
import { useApp } from '../app/app-context'

// The image is served with `Cache-Control: immutable` (1y), so the URL must
// change on every upload or existing visitors keep the stale image. The file
// endpoint resolves the current storage_path from the DB, so appending the
// row's updated_at busts the browser cache exactly like the editor preview does.
const heroFileUrl = (image: SiteImage) =>
  `${api.baseUrl}/images/hero_banner/file?v=${encodeURIComponent(image.updated_at || image.filename || 'latest')}`

const seasonBannerUrl = (season: Season) =>
  `${api.baseUrl}/images/season/${season.id}/banner/file?v=${encodeURIComponent(season.banner_image_updated_at || season.banner_image_filename || 'latest')}`

/**
 * Full-width cover image ("Ảnh bìa") shown at the very top of the page, above
 * the sticky header. Resolves the active ranking context's season banner when
 * available (selected season, day's season, or newest season for lifetime),
 * falling back to the global `hero_banner` site image.
 */
export function HeroBanner() {
  const { revision, seasons, bannerSeasonId } = useApp()
  const [hero, setHero] = useState<SiteImage | null>(null)

  useEffect(() => {
    let cancelled = false
    api.images()
      .then(rows => {
        if (cancelled) return
        const active = rows.find(image => image.key === 'hero_banner' && image.is_active)
        setHero(active || null)
      })
      .catch(() => { if (!cancelled) setHero(null) })
    return () => { cancelled = true }
  }, [revision])

  const targetSeason = useMemo(() => {
    if (bannerSeasonId !== null) {
      return seasons.find(season => season.id === bannerSeasonId) || null
    }
    return [...seasons].sort((a, b) => b.start_date.localeCompare(a.start_date) || b.id - a.id)[0] || null
  }, [bannerSeasonId, seasons])

  if (targetSeason?.has_banner_image) {
    return (
      <div className="hero-banner">
        <div className="hero-banner-inner">
          <img className="hero-banner-image" src={seasonBannerUrl(targetSeason)} alt={targetSeason.name} />
        </div>
      </div>
    )
  }

  if (!hero) return null

  return (
    <div className="hero-banner">
      <div className="hero-banner-inner">
        <img className="hero-banner-image" src={heroFileUrl(hero)} alt={hero.alt_text || 'Ảnh bìa'} />
      </div>
    </div>
  )
}
