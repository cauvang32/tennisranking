import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import type { Match, MatchInput, MatchType, Player } from '../../../shared/domain'
import { api } from '../../api/client'
import { ConfirmButton, Empty, Loading, PageHeader, Panel, errorMessage, formatDate } from '../../components/common'
import { useApp } from '../../app/app-context'
import { Icon } from '../../components/icons'
import { buildPlayerIndex, localToday, parseMatchText, resolveParsedMatch, type ParsedDraft, type ParsedMatch } from './match-text-parser'

const today = () => localToday()

function blankMatch(seasonId = 0, playDate = today(), matchType: MatchType = 'duo'): MatchInput {
  return { seasonId, playDate, player1Id: 0, player2Id: null, player3Id: 0, player4Id: null, team1Score: 0, team2Score: 0, winningTeam: 1, matchType }
}

function PlayerSelect({ value, players, onChange, label }: { value: number | null; players: Player[]; onChange: (id: number | null) => void; label: string }) {
  return <label className="form-group">{label}<select required value={value || ''} onChange={e => onChange(e.target.value ? Number(e.target.value) : null)}><option value="">-- Chọn --</option>{players.map(player => <option key={player.id} value={player.id}>{player.name}</option>)}</select></label>
}

function winnerFromScores(team1Score: number, team2Score: number, fallback: 1 | 2): 1 | 2 {
  return team1Score === team2Score ? fallback : team1Score > team2Score ? 1 : 2
}

function validate(input: MatchInput): string | null {
  const ids = input.matchType === 'solo' ? [input.player1Id, input.player3Id] : [input.player1Id, input.player2Id, input.player3Id, input.player4Id]
  if (!input.seasonId || !input.playDate || ids.some(id => !id)) return 'Vui lòng nhập đầy đủ mùa giải, ngày và người chơi'
  if (new Set(ids).size !== ids.length) return 'Mỗi vị trí phải là một người chơi khác nhau'
  if (input.team1Score < 0 || input.team2Score < 0) return 'Tỷ số không hợp lệ'
  return null
}

// Editable parsed match card (shared by text import and AI image import).
function ParsedMatchCard({ match, players, seasonId, playDate, onPatch, onRemove }: {
  match: ParsedDraft; players: Player[]; seasonId: number; playDate: string;
  onPatch: (patch: Partial<ParsedDraft>) => void; onRemove: () => void
}) {
  const name = (id: number | null) => players.find(p => p.id === id)?.name || ''
  const selectClass = 'select-field'
  const cardIssue = validate({ ...match, seasonId, playDate })
  return (
    <div className="match-card parsed-match-card">
      <div className="match-card-header">
        <select
          className="select-field match-type-select"
          aria-label="Loại trận"
          value={match.matchType}
          onChange={e => {
            const nextType = e.target.value as MatchType
            onPatch(nextType === 'solo' ? { matchType: 'solo', player2Id: null, player4Id: null } : { matchType: 'duo' })
          }}
        >
          <option value="duo">2v2</option>
          <option value="solo">1v1</option>
        </select>
        <button type="button" className="btn btn-sm btn-danger" onClick={onRemove} title="Xóa trận đấu này"><Icon name="close" size={14} /> Xóa</button>
      </div>
      {match.rawLine && <p className="parsed-raw-line">{match.rawLine}</p>}
      <div className="match-teams">
        <div className="match-team match-team-1">
          <span className="match-team-label">Đội 1 · {name(match.player1Id)}{match.matchType === 'duo' ? ` + ${name(match.player2Id)}` : ''}</span>
          <div className="match-player-selects">
            <select aria-label="Đội 1 - Người chơi 1" className={selectClass} value={match.player1Id || ''} onChange={e => onPatch({ player1Id: Number(e.target.value) || 0 })}><option value="">-- Chọn --</option>{players.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
            {match.matchType === 'duo' && <select aria-label="Đội 1 - Người chơi 2" className={selectClass} value={match.player2Id || ''} onChange={e => onPatch({ player2Id: Number(e.target.value) || null })}><option value="">-- Chọn --</option>{players.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}
          </div>
        </div>
        <div className="match-score">
          <input className="input-field score-field" type="number" inputMode="numeric" min={0} aria-label="Tỷ số đội 1" value={match.team1Score} onChange={e => onPatch({ team1Score: Number(e.target.value), winningTeam: winnerFromScores(Number(e.target.value), match.team2Score, match.winningTeam) })} />
          <span className="score-separator">:</span>
          <input className="input-field score-field" type="number" inputMode="numeric" min={0} aria-label="Tỷ số đội 2" value={match.team2Score} onChange={e => onPatch({ team2Score: Number(e.target.value), winningTeam: winnerFromScores(match.team1Score, Number(e.target.value), match.winningTeam) })} />
        </div>
        <div className="match-team match-team-2">
          <span className="match-team-label">Đội 2 · {name(match.player3Id)}{match.matchType === 'duo' ? ` + ${name(match.player4Id)}` : ''}</span>
          <div className="match-player-selects">
            <select aria-label="Đội 2 - Người chơi 1" className={selectClass} value={match.player3Id || ''} onChange={e => onPatch({ player3Id: Number(e.target.value) || 0 })}><option value="">-- Chọn --</option>{players.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
            {match.matchType === 'duo' && <select aria-label="Đội 2 - Người chơi 2" className={selectClass} value={match.player4Id || ''} onChange={e => onPatch({ player4Id: Number(e.target.value) || null })}><option value="">-- Chọn --</option>{players.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}
          </div>
        </div>
      </div>
      {cardIssue && <p className="parsed-card-warning">{cardIssue}</p>}
      <div className="match-footer">
        <select aria-label="Đội thắng" className="select-field match-winner-select" value={match.winningTeam} onChange={e => onPatch({ winningTeam: Number(e.target.value) as 1 | 2 })}><option value={1}>Đội 1 thắng</option><option value={2}>Đội 2 thắng</option></select>
      </div>
    </div>
  )
}

export function MatchesFeature() {
  const app = useApp()
  const activeSeason = app.seasons.find(season => season.is_active) || app.seasons[0]
  const defaultDate = app.data?.defaultDate || today()
  const [form, setForm] = useState<MatchInput>(() => blankMatch(activeSeason?.id, defaultDate))
  const [editingId, setEditingId] = useState<number | undefined>()
  const [eligiblePlayers, setEligiblePlayers] = useState<Player[]>(app.players)
  const [historyDate, setHistoryDate] = useState(defaultDate)
  const [history, setHistory] = useState<Match[]>(app.data?.defaultDateMatches || [])
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [busy, setBusy] = useState(false)
  const [batch, setBatch] = useState<MatchInput[]>([])
  const [parsed, setParsed] = useState<ParsedDraft[]>([])
  const [parsing, setParsing] = useState(false)
  // Shared season/date for the whole parsed batch — one change syncs every card.
  const [parsedSeasonId, setParsedSeasonId] = useState(0)
  const [parsedDate, setParsedDate] = useState('')
  const [parsedSource, setParsedSource] = useState<'text' | 'image' | null>(null)
  const [rawText, setRawText] = useState('')
  const [skippedLines, setSkippedLines] = useState<string[]>([])
  const reviewPanelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!form.seasonId) { setEligiblePlayers(app.players); return }
    let cancelled = false
    api.seasonPlayers(form.seasonId).then(players => { if (!cancelled) setEligiblePlayers(players.length ? players : app.players) }).catch(() => setEligiblePlayers(app.players))
    return () => { cancelled = true }
  }, [app.players, form.seasonId])

  useEffect(() => {
    if (!historyDate) return
    let cancelled = false
    setLoadingHistory(true)
    api.matchesByDate(historyDate).then(rows => { if (!cancelled) setHistory(rows) }).catch(error => app.notify(errorMessage(error), 'error')).finally(() => { if (!cancelled) setLoadingHistory(false) })
    return () => { cancelled = true }
  }, [app, app.revision, historyDate])

  const selectedIds = useMemo(() => [form.player1Id, form.player2Id, form.player3Id, form.player4Id].filter(Boolean), [form])
  const available = (current: number | null) => eligiblePlayers.filter(player => player.id === current || !selectedIds.includes(player.id))

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const issue = validate(form)
    if (issue) { app.notify(issue, 'error'); return }
    setBusy(true)
    try {
      await api.saveMatch(form, editingId)
      app.notify(editingId ? 'Đã cập nhật trận đấu' : 'Đã ghi nhận trận đấu', 'success')
      setEditingId(undefined)
      setForm(blankMatch(form.seasonId, form.playDate, form.matchType))
      await app.reload()
      setHistory(await api.matchesByDate(form.playDate))
      setHistoryDate(form.playDate)
    } catch (error) { app.notify(errorMessage(error), 'error') } finally { setBusy(false) }
  }

  const startEdit = (match: Match) => {
    setEditingId(match.id)
    setForm({
      seasonId: match.season_id, playDate: match.play_date.slice(0, 10), matchType: match.match_type,
      player1Id: match.player1_id, player2Id: match.player2_id, player3Id: match.player3_id, player4Id: match.player4_id,
      team1Score: match.team1_score, team2Score: match.team2_score, winningTeam: match.winning_team
    })
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const addBatch = () => {
    const issue = validate(form)
    if (issue) { app.notify(issue, 'error'); return }
    setBatch(items => [...items, { ...form }])
    setForm(blankMatch(form.seasonId, form.playDate, form.matchType))
  }

  const submitBatch = async () => {
    if (!batch.length) return
    setBusy(true)
    try {
      await api.mutate('/matches/bulk-create', 'POST', { matches: batch })
      setBatch([]); await app.reload(); app.notify('Đã ghi nhận danh sách trận đấu', 'success')
    } catch (error) { app.notify(errorMessage(error), 'error') } finally { setBusy(false) }
  }

  const playerIndex = useMemo(() => buildPlayerIndex(app.players), [app.players])

  const handleParseText = () => {
    const result = parseMatchText(rawText, playerIndex)
    setSkippedLines(result.skippedLines)
    if (!result.matches.length) {
      app.notify('Không nhận diện được trận nào — hãy kiểm tra lại định dạng văn bản.', 'error')
      return
    }
    const nextSeasonId = activeSeason?.id || 0
    const nextDate = today()
    setParsedSeasonId(nextSeasonId)
    setParsedDate(nextDate)
    setParsedSource('text')
    setParsed(result.matches.map(item => resolveParsedMatch(item, playerIndex, nextSeasonId, nextDate)))
    requestAnimationFrame(() => reviewPanelRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' }))
    app.notify(
      result.skippedLines.length > 0
        ? `Đã phân tích ${result.matches.length} trận (bỏ qua ${result.skippedLines.length} dòng chưa khớp)`
        : `Đã phân tích ${result.matches.length} trận`,
      'success'
    )
  }

  const handleScreenshot = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    setParsing(true)
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsDataURL(file) })
      const result = await api.mutate<{ matches: ParsedMatch[] }>('/matches/parse-image', 'POST', { imageBase64: dataUrl.split(',')[1], mimeType: file.type })
      const nextSeasonId = activeSeason?.id || 0
      setSkippedLines([])
      setParsedSeasonId(nextSeasonId)
      setParsedDate(defaultDate)
      setParsedSource('image')
      setParsed((result.matches || []).map(item => resolveParsedMatch(item, playerIndex, nextSeasonId, defaultDate)))
      app.notify(`Đã trích xuất ${result.matches?.length || 0} trận`, 'success')
    } catch (error) { app.notify(errorMessage(error), 'error') } finally { setParsing(false); event.target.value = '' }
  }

  // `parsed` holds editable matches from text or image import.
  const updateParsed = (index: number, patch: Partial<ParsedDraft>) => setParsed(items => items.map((item, i) => i === index ? { ...item, ...patch } : item))
  const removeParsed = (index: number) => setParsed(items => items.filter((_, i) => i !== index))
  const confirmParsed = async () => {
    if (!parsed.length) return
    // The shared season/date are the single source of truth for the batch —
    // they apply to every match so the whole batch stays in sync.
    const filled = parsed.map(({ rawLine: _raw, ...match }) => ({ ...match, seasonId: parsedSeasonId, playDate: parsedDate }))
    const valid = filled.filter(match => !validate(match))
    const skipped = parsed.length - valid.length
    if (!valid.length) { app.notify('Không có trận nào hợp lệ — hãy kiểm tra mùa giải, ngày và người chơi trong từng thẻ.', 'error'); return }
    setBusy(true)
    try {
      await api.mutate('/matches/bulk-create', 'POST', { matches: valid })
      const savedFromText = parsedSource === 'text'
      setParsed([])
      if (savedFromText) setRawText('')
      setSkippedLines([])
      setParsedSource(null)
      await app.reload()
      setHistoryDate(parsedDate)
      setHistory(await api.matchesByDate(parsedDate))
      app.notify(
        skipped > 0
          ? `Đã áp dụng ${valid.length} trận, bỏ qua ${skipped} trận chưa hợp lệ`
          : `Đã áp dụng ${valid.length} trận đấu`,
        skipped ? 'info' : 'success'
      )
    } catch (error) { app.notify(errorMessage(error), 'error') } finally { setBusy(false) }
  }

  return <section className="tab-content active">
    <PageHeader icon="tennis" title="Quản lý trận đấu" subtitle="Ghi nhận 1v1, 2v2, từ văn bản hoặc từ ảnh" />
    {app.canEdit && <Panel className="match-entry-panel" title={editingId ? `Chỉnh sửa trận #${editingId}` : 'Ghi nhận trận đấu'}>
      <form onSubmit={submit} className="match-entry-form">
        <div className="match-meta-grid">
          <label className="form-group">Loại trận<select value={form.matchType} onChange={e => setForm(blankMatch(form.seasonId, form.playDate, e.target.value as MatchType))}><option value="duo">Đôi (2v2)</option><option value="solo">Đơn (1v1)</option></select></label>
          <label className="form-group">Mùa giải<select required value={form.seasonId || ''} onChange={e => setForm({ ...form, seasonId: Number(e.target.value), player1Id: 0, player2Id: null, player3Id: 0, player4Id: null })}><option value="">-- Chọn --</option>{app.seasons.filter(s => s.is_active || s.id === form.seasonId).map(season => <option value={season.id} key={season.id}>{season.name}</option>)}</select></label>
          <label className="form-group">Ngày thi đấu<input required type="date" value={form.playDate} onChange={e => setForm({ ...form, playDate: e.target.value })} /></label>
        </div>
        <div className="match-teams-editor">
          <fieldset className="team-editor team-one"><legend>Đội 1</legend><PlayerSelect label="Người chơi 1" players={available(form.player1Id)} value={form.player1Id} onChange={id => setForm({ ...form, player1Id: id || 0 })} />{form.matchType === 'duo' && <PlayerSelect label="Người chơi 2" players={available(form.player2Id)} value={form.player2Id} onChange={id => setForm({ ...form, player2Id: id })} />}</fieldset>
          <fieldset className="score-editor"><legend>Kết quả</legend><div className="score-inputs"><label className="form-group">Đội 1<input aria-label="Tỷ số đội 1" min={0} max={100} type="number" value={form.team1Score} onChange={e => setForm({ ...form, team1Score: Number(e.target.value), winningTeam: winnerFromScores(Number(e.target.value), form.team2Score, form.winningTeam) })} /></label><span>:</span><label className="form-group">Đội 2<input aria-label="Tỷ số đội 2" min={0} max={100} type="number" value={form.team2Score} onChange={e => setForm({ ...form, team2Score: Number(e.target.value), winningTeam: winnerFromScores(form.team1Score, Number(e.target.value), form.winningTeam) })} /></label></div><label className="form-group">Đội thắng<select value={form.winningTeam} onChange={e => setForm({ ...form, winningTeam: Number(e.target.value) as 1 | 2 })}><option value={1}>Đội 1</option><option value={2}>Đội 2</option></select></label></fieldset>
          <fieldset className="team-editor team-two"><legend>Đội 2</legend><PlayerSelect label="Người chơi 1" players={available(form.player3Id)} value={form.player3Id} onChange={id => setForm({ ...form, player3Id: id || 0 })} />{form.matchType === 'duo' && <PlayerSelect label="Người chơi 2" players={available(form.player4Id)} value={form.player4Id} onChange={id => setForm({ ...form, player4Id: id })} />}</fieldset>
        </div>
        <div className="react-form-actions"><button className="btn btn-primary" disabled={busy}>{editingId ? 'Lưu thay đổi' : 'Ghi nhận'}</button>{!editingId && <button type="button" className="btn btn-secondary" onClick={addBatch}><Icon name="plus" /> Thêm vào lô</button>}{editingId && <button type="button" className="btn btn-secondary" onClick={() => { setEditingId(undefined); setForm(blankMatch(activeSeason?.id, defaultDate)) }}>Hủy sửa</button>}</div>
      </form>
      {batch.length > 0 && <div className="batch-panel"><div className="subsection-heading"><h4>Lô chờ gửi</h4><span className="count-badge">{batch.length}</span></div>{batch.map((item, index) => <div className="batch-row" key={index}><span>{item.playDate} · {item.matchType === 'solo' ? '1v1' : '2v2'} · {item.team1Score}-{item.team2Score}</span><button type="button" className="btn btn-sm btn-danger" onClick={() => setBatch(rows => rows.filter((_, i) => i !== index))}><Icon name="trash" size={14} /> Xóa</button></div>)}<button type="button" className="btn btn-primary" disabled={busy} onClick={() => void submitBatch()}>Gửi toàn bộ</button></div>}
      <details className="text-import">
        <summary><Icon name="edit" /> Nhập nhanh từ văn bản (không dùng AI)</summary>
        <div className="text-import-body">
          <p>Dán kết quả từng dòng theo mẫu như ảnh (ví dụ: <code>Hưng Tâm 4-2 Quân Tiến</code>, <code>Hưng + Tâm 4-2 Quân + Tiến</code>, hoặc <code>Ngọc Hải vs Mạnh Tiến 6-4</code>). Mặc định lưu theo ngày hôm nay.</p>
          <textarea
            aria-label="Danh sách kết quả trận đấu"
            rows={5}
            autoCorrect="off"
            autoCapitalize="sentences"
            spellCheck={false}
            placeholder={'Hưng Tâm 4-2 Quân Tiến\nĐức + Tâm 4-0 Dũng + Tú\nNgọc Hải vs Mạnh Tiến 6-4'}
            value={rawText}
            onChange={e => setRawText(e.target.value)}
          />
          <div className="react-form-actions">
            <button type="button" className="btn btn-secondary" disabled={!rawText.trim() || busy} onClick={handleParseText}>
              <Icon name="check" size={16} /> Phân tích
            </button>
            {rawText && (
              <button type="button" className="btn btn-ghost" onClick={() => { setRawText(''); setSkippedLines([]) }}>
                Xóa chữ
              </button>
            )}
          </div>
          {skippedLines.length > 0 && (
            <div className="parsed-skipped-warning" role="status">
              <strong>Không đọc được {skippedLines.length} dòng:</strong>
              <ul>{skippedLines.map((line, i) => <li key={i}>{line}</li>)}</ul>
            </div>
          )}
        </div>
      </details>
      <details className="image-import"><summary><Icon name="image" /> Nhập kết quả từ ảnh</summary><div className="image-import-body"><p>Chọn ảnh PNG, JPEG hoặc WebP có danh sách kết quả rõ ràng.</p><label className="btn btn-secondary file-button"><Icon name="upload" /> {parsing ? 'Đang phân tích…' : 'Chọn ảnh kết quả'}<input hidden type="file" accept="image/png,image/jpeg,image/webp" disabled={parsing} onChange={handleScreenshot} /></label></div></details>
      {parsed.length > 0 && (
        <div className="parsed-review-panel" ref={reviewPanelRef}>
          <div className="match-meta-grid parsed-batch-meta">
            <label className="form-group">Mùa giải (áp dụng cả lô)<select className="select-field" value={parsedSeasonId} onChange={e => setParsedSeasonId(Number(e.target.value))}><option value="">-- Chọn --</option>{app.seasons.filter(s => s.is_active || s.id === parsedSeasonId).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
            <label className="form-group">Ngày thi đấu (áp dụng cả lô)<input className="input-field" type="date" value={parsedDate} onChange={e => setParsedDate(e.target.value)} /></label>
          </div>
          <div className="match-cards-container">{parsed.map((item, index) => <ParsedMatchCard key={index} match={item} players={app.players} seasonId={parsedSeasonId} playDate={parsedDate} onPatch={patch => updateParsed(index, patch)} onRemove={() => removeParsed(index)} />)}</div>
          <div className="react-form-actions parsed-review-actions">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void confirmParsed()}>Áp dụng tất cả ({parsed.length})</button>
            <button type="button" className="btn btn-secondary" onClick={() => { setParsed([]); setParsedSeasonId(0); setParsedDate(''); setParsedSource(null) }}>Hủy</button>
          </div>
        </div>
      )}
    </Panel>}

    <Panel title="Lịch sử trận đấu" actions={<label className="compact-select">Ngày<select value={historyDate} onChange={e => setHistoryDate(e.target.value)}>{app.data?.playDates.map(date => <option key={date} value={date}>{date}</option>)}</select></label>}>
      {loadingHistory ? <Loading /> : history.length === 0 ? <Empty>Không có trận đấu ngày này</Empty> : <div className="matches-grid">{history.map(match => <article className="match-card" key={match.id}>
        <div className="match-card-header"><span className="match-type-badge">{match.match_type === 'solo' ? '1v1' : '2v2'}</span><span>{formatDate(match.play_date)}</span></div>
        <div className="match-result"><div className={match.winning_team === 1 ? 'match-side winner' : 'match-side'}>{match.winning_team === 1 && <Icon name="check" size={14} />}<strong>{match.player1_name}{match.player2_name ? ` + ${match.player2_name}` : ''}</strong></div><div className="match-score"><strong>{match.team1_score} : {match.team2_score}</strong></div><div className={match.winning_team === 2 ? 'match-side winner' : 'match-side'}>{match.winning_team === 2 && <Icon name="check" size={14} />}<strong>{match.player3_name}{match.player4_name ? ` + ${match.player4_name}` : ''}</strong></div></div>
        {app.canEdit && <div className="match-card-actions"><button type="button" className="btn btn-sm btn-secondary" onClick={() => startEdit(match)}><Icon name="edit" size={14} /> Sửa</button><ConfirmButton message="Xóa trận đấu này?" onConfirm={async () => { try { await api.mutate(`/matches/${match.id}`, 'DELETE'); setHistory(rows => rows.filter(row => row.id !== match.id)); await app.reload(); app.notify('Đã xóa trận đấu', 'success') } catch (error) { app.notify(errorMessage(error), 'error') } }}><Icon name="trash" size={14} /> Xóa</ConfirmButton></div>}
      </article>)}</div>}
    </Panel>
  </section>
}
