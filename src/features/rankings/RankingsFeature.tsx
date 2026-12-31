import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { HIGHLIGHT_ANIMATIONS, type HighlightAnimation, type Player, type Ranking, type SeasonHighlight, type ViewMode } from '../../../shared/domain'
import { api } from '../../api/client'
import { Empty, Loading, PageHeader, errorMessage, formatMoney } from '../../components/common'
import { useApp } from '../../app/app-context'
import { Icon } from '../../components/icons'
import { SeasonHighlightsModal } from './SeasonHighlightsModal'

const labels: Record<ViewMode, string> = { daily: 'Theo ngày', season: 'Theo mùa', lifetime: 'Toàn thời gian' }

export function RankingsFeature() {
  const app = useApp()
  const [mode, setMode] = useState<ViewMode>('daily')
  const [date, setDate] = useState(app.data?.defaultDate || new Date().toISOString().slice(0, 10))
  const [seasonId, setSeasonId] = useState<number>(app.data?.activeSeason?.id || app.seasons[0]?.id || 0)
  const [rankings, setRankings] = useState<Ranking[]>(app.data?.defaultDateRankings || [])
  const [loading, setLoading] = useState(false)
  const [editingHighlights, setEditingHighlights] = useState(false)
  const { setBannerSeasonId } = app

  useEffect(() => {
    if (mode === 'season') {
      setBannerSeasonId(seasonId || null)
      return
    }
    if (mode === 'daily') {
      const mapped = date ? app.data?.playDateSeasons?.[date] : undefined
      if (mapped) {
        setBannerSeasonId(mapped)
        return
      }
      if (date) {
        const byRange = [...app.seasons]
          .sort((a, b) => b.start_date.localeCompare(a.start_date) || b.id - a.id)
          .find(season => season.start_date <= date && (!season.end_date || date <= season.end_date))
        setBannerSeasonId(byRange?.id ?? null)
        return
      }
    }
    setBannerSeasonId(null)
  }, [app.data?.playDateSeasons, app.seasons, date, mode, seasonId, setBannerSeasonId])

  const selectedSeason = useMemo(
    () => (mode === 'season' ? app.seasons.find(season => season.id === seasonId) || null : null),
    [app.seasons, mode, seasonId]
  )
  const canManageHighlights = Boolean(app.canEdit && selectedSeason && !selectedSeason.is_active)

  const highlightMap = useMemo(() => {
    const map = new Map<number, SeasonHighlight>()
    if (mode === 'season' && selectedSeason && !selectedSeason.is_active) {
      for (const entry of selectedSeason.highlighted_players || []) {
        map.set(entry.playerId, entry)
      }
    }
    return map
  }, [mode, selectedSeason])

  const modalPlayers = useMemo(() => {
    const byId = new Map<number, Player>()
    for (const row of rankings) {
      const id = row.player_id ?? row.id
      const name = row.player_name || row.name
      if (typeof id === 'number' && name && !byId.has(id)) {
        byId.set(id, { id, name })
      }
    }
    for (const player of app.players) {
      if (!byId.has(player.id)) byId.set(player.id, player)
    }
    return Array.from(byId.values())
  }, [app.players, rankings])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    const value = mode === 'daily' ? date : seasonId
    api.rankings(mode, value).then(rows => { if (!cancelled) setRankings(rows) }).catch(error => app.notify(errorMessage(error), 'error')).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [app, app.revision, date, mode, seasonId])

  const exportPath = mode === 'daily' ? `/export-excel/date/${date}` : mode === 'season' ? `/export-excel/season/${seasonId}` : '/export-excel/lifetime'

  return <section className="tab-content active">
    <PageHeader icon="chart" title="Bảng xếp hạng" subtitle="Cập nhật tự động khi dữ liệu thay đổi" actions={(app.canEdit || canManageHighlights) && <>
      {canManageHighlights && <button type="button" className="btn btn-secondary" onClick={() => setEditingHighlights(true)}><Icon name="trophy" /> Đánh dấu nổi bật</button>}
      {app.canEdit && <button className="btn btn-secondary" onClick={() => void api.download(exportPath, `tennis-${mode}.xlsx`).catch(error => app.notify(errorMessage(error), 'error'))}><Icon name="download" /> Xuất Excel</button>}
    </>} />
    <div className="ranking-toolbar">
      <div className="view-mode-selector">
      {(['daily', 'season', 'lifetime'] as ViewMode[]).map(item => <button key={item} className={`view-mode-btn ${mode === item ? 'active' : ''}`} onClick={() => setMode(item)}>{labels[item]}</button>)}
      </div>
      <div className="filters-section compact-filter">
        {mode === 'daily' && <label>Ngày thi đấu<select value={date} onChange={e => setDate(e.target.value)}>{app.data?.playDates.map(value => <option key={value} value={value}>{value}</option>)}</select></label>}
        {mode === 'season' && <label>Mùa giải<select value={seasonId} onChange={e => setSeasonId(Number(e.target.value))}>{app.seasons.map(season => <option key={season.id} value={season.id}>{season.name}</option>)}</select></label>}
      </div>
    </div>
    {loading ? <Loading /> : rankings.length === 0 ? <Empty>Chưa có dữ liệu xếp hạng</Empty> : <>
      <p className="rankings-scroll-hint">Vuốt ngang để xem thêm chỉ số →</p>
      <div className="table-container rankings-table-container"><table className="rankings-table">
      <thead><tr><th>Hạng</th><th>Người chơi</th><th>Trận</th><th>Thắng</th><th>Thua</th><th>Điểm</th><th>Chênh lệch</th><th>Tỷ lệ thắng</th><th>Phong độ</th><th>Tiền</th></tr></thead>
      <tbody>{rankings.map((row, index) => {
        const played = row.total_matches ?? row.matches_played ?? row.wins + row.losses
        const rate = row.win_rate ?? row.win_percentage ?? (played ? row.wins / played * 100 : 0)
        const playerId = row.player_id ?? row.id
        const rawHighlight = typeof playerId === 'number' ? highlightMap.get(playerId) : undefined
        const safeColor = rawHighlight && /^#[0-9a-fA-F]{6}$/.test(rawHighlight.color) ? rawHighlight.color : null
        const safeAnim: HighlightAnimation = rawHighlight && (HIGHLIGHT_ANIMATIONS as readonly string[]).includes(rawHighlight.animation)
          ? rawHighlight.animation
          : 'none'
        const highlight = rawHighlight && safeColor ? { ...rawHighlight, color: safeColor, animation: safeAnim } : undefined
        const rowClass = [
          index < 3 ? `rank-${index + 1}` : '',
          highlight ? `highlighted-row hl-anim-${highlight.animation}` : ''
        ].filter(Boolean).join(' ')
        const rowStyle = highlight ? ({ '--hl-color': highlight.color } as CSSProperties) : undefined
        return <tr key={row.player_id ?? row.id ?? index} className={rowClass} style={rowStyle}>
          <td data-label="Hạng"><span className="rank-badge">{index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : index + 1}</span></td>
          <td data-label="Người chơi">{highlight ? <span className="player-name-cell"><strong>{row.player_name || row.name}</strong><span className="highlight-badge">{highlight.label ? `★ ${highlight.label}` : '★'}</span></span> : <strong>{row.player_name || row.name}</strong>}</td><td data-label="Trận">{played}</td><td data-label="Thắng">{row.wins}</td><td data-label="Thua">{row.losses}</td><td data-label="Điểm"><strong>{row.points}</strong></td>
          <td data-label="Chênh lệch" className={'col-difference' + ((row.score_difference ?? 0) > 0 ? ' positive' : (row.score_difference ?? 0) < 0 ? ' negative' : '')}>{(row.score_difference ?? 0) > 0 ? '+' : ''}{row.score_difference ?? 0}</td>
          <td data-label="Tỷ lệ thắng">{Number(rate).toFixed(1)}%</td><td data-label="Phong độ"><div className="form-indicator">{row.form?.map((entry, i) => {
            const result = typeof entry === 'string' ? entry : entry.result
            return <span key={i} className={`form-dot ${result.toLowerCase().startsWith('w') ? 'win' : 'loss'}`}>{result.slice(0, 1).toUpperCase()}</span>
          })}</div></td>
          <td data-label="Tiền">{formatMoney(row.total_money ?? row.money ?? row.money_lost)}</td>
        </tr>
      })}</tbody>
    </table></div>
    </>}
    {editingHighlights && selectedSeason && (
      <SeasonHighlightsModal
        season={selectedSeason}
        players={modalPlayers}
        onClose={() => setEditingHighlights(false)}
        onSaved={() => app.reload()}
      />
    )}
  </section>
}
