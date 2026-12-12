import { useState, type CSSProperties, type FormEvent } from 'react'
import { HIGHLIGHT_ANIMATIONS, type HighlightAnimation, type Player, type Season, type SeasonHighlight } from '../../../shared/domain'
import { api } from '../../api/client'
import { Modal, errorMessage } from '../../components/common'
import { useApp } from '../../app/app-context'
import { Icon } from '../../components/icons'

const COLOR_SWATCHES = [
  '#f59e0b',
  '#10b981',
  '#3b82f6',
  '#f43f5e',
  '#8b5cf6',
  '#06b6d4',
  '#f97316',
  '#ec4899'
]

const ANIMATION_LABELS: Record<HighlightAnimation, string> = {
  none: 'Không hiệu ứng',
  glow: 'Phát sáng (Glow)',
  shimmer: 'Ánh lướt (Shimmer)',
  pulse: 'Nhịp đập (Pulse)',
  neon: 'Viền Neon',
  rainbow: 'Cầu vồng (Rainbow)',
  sparkle: 'Lấp lánh (Sparkle)'
}

interface SlotState {
  playerId: number
  color: string
  hexInput: string
  animation: HighlightAnimation
  label: string
}

const DEFAULT_COLORS = ['#f59e0b', '#3b82f6'] as const

function toSlotState(initial: SeasonHighlight | undefined, slotIndex: number): SlotState {
  const color = initial?.color || DEFAULT_COLORS[slotIndex] || '#f59e0b'
  return {
    playerId: initial?.playerId || 0,
    color,
    hexInput: color,
    animation: initial?.animation || 'glow',
    label: initial?.label || ''
  }
}

export function SeasonHighlightsModal({
  season,
  players,
  onClose,
  onSaved
}: {
  season: Season
  players: Player[]
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const app = useApp()
  const [slots, setSlots] = useState<[SlotState, SlotState]>(() => [
    toSlotState(season.highlighted_players?.[0], 0),
    toSlotState(season.highlighted_players?.[1], 1)
  ])
  const [busy, setBusy] = useState(false)

  const updateSlot = (index: 0 | 1, patch: Partial<SlotState>) => {
    setSlots(prev => {
      const next: [SlotState, SlotState] = [{ ...prev[0] }, { ...prev[1] }]
      next[index] = { ...next[index], ...patch }
      return next
    })
  }

  const handleSave = async (event: FormEvent) => {
    event.preventDefault()
    const payload: SeasonHighlight[] = []
    const seen = new Set<number>()

    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i]!
      if (!slot.playerId) continue
      if (seen.has(slot.playerId)) {
        app.notify('Hai vị trí nổi bật phải là hai người chơi khác nhau', 'error')
        return
      }
      const hex = slot.hexInput.trim()
      if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
        app.notify(`Mã màu ở vị trí #${i + 1} phải có dạng #RRGGBB`, 'error')
        return
      }
      seen.add(slot.playerId)
      const trimmedLabel = slot.label.trim()
      payload.push({
        playerId: slot.playerId,
        color: hex.toLowerCase(),
        animation: slot.animation,
        label: trimmedLabel || null
      })
    }

    setBusy(true)
    try {
      await api.mutate(`/seasons/${season.id}/highlights`, 'PUT', { highlights: payload })
      await onSaved()
      app.notify('Đã lưu người chơi nổi bật', 'success')
      onClose()
    } catch (error) {
      app.notify(errorMessage(error), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={`Nổi bật mùa giải · ${season.name}`} onClose={onClose} wide>
      <form onSubmit={handleSave}>
        <div className="modal-body highlights-modal-body">
          <p className="highlights-modal-hint">
            Chọn tối đa 2 người chơi bất kỳ trong mùa giải (không phụ thuộc thứ hạng), tùy chỉnh màu sắc, hiệu ứng và nhãn hiển thị.
          </p>
          <div className="highlight-slots-grid">
            {([0, 1] as const).map(slotIndex => {
              const slot = slots[slotIndex]
              const otherPlayerId = slots[slotIndex === 0 ? 1 : 0].playerId
              const selectablePlayers = players.filter(p => p.id === slot.playerId || p.id !== otherPlayerId)
              const selectedPlayer = players.find(p => p.id === slot.playerId)
              const previewColor = /^#[0-9a-fA-F]{6}$/.test(slot.hexInput.trim()) ? slot.hexInput.trim() : slot.color

              return (
                <fieldset className="highlight-slot-card" key={slotIndex}>
                  <div className="highlight-slot-header">
                    <legend>Người chơi nổi bật #{slotIndex + 1}</legend>
                    {slot.playerId > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => updateSlot(slotIndex, { playerId: 0, label: '' })}
                      >
                        <Icon name="close" size={14} /> Xóa
                      </button>
                    )}
                  </div>

                  <label className="form-group">
                    Người chơi
                    <select
                      aria-label={`Người chơi nổi bật ${slotIndex + 1}`}
                      value={slot.playerId || ''}
                      onChange={e => updateSlot(slotIndex, { playerId: Number(e.target.value) || 0 })}
                    >
                      <option value="">-- Không chọn --</option>
                      {selectablePlayers.map(player => (
                        <option key={player.id} value={player.id}>{player.name}</option>
                      ))}
                    </select>
                  </label>

                  <div className="form-group">
                    <span>Màu nổi bật</span>
                    <div className="color-input-row">
                      <input
                        type="color"
                        aria-label={`Chọn màu ${slotIndex + 1}`}
                        value={previewColor}
                        onChange={e => updateSlot(slotIndex, { color: e.target.value, hexInput: e.target.value })}
                      />
                      <input
                        type="text"
                        aria-label={`Mã màu ${slotIndex + 1}`}
                        maxLength={7}
                        placeholder="#f59e0b"
                        value={slot.hexInput}
                        onChange={e => {
                          const val = e.target.value
                          updateSlot(slotIndex, {
                            hexInput: val,
                            ...(/^#[0-9a-fA-F]{6}$/.test(val.trim()) ? { color: val.trim() } : {})
                          })
                        }}
                      />
                    </div>
                    <div className="color-swatches">
                      {COLOR_SWATCHES.map(swatch => (
                        <button
                          key={swatch}
                          type="button"
                          className={`color-swatch ${previewColor.toLowerCase() === swatch ? 'active' : ''}`}
                          style={{ background: swatch }}
                          aria-label={`Chọn màu ${swatch}`}
                          onClick={() => updateSlot(slotIndex, { color: swatch, hexInput: swatch })}
                        />
                      ))}
                    </div>
                  </div>

                  <label className="form-group">
                    Hiệu ứng
                    <select
                      aria-label={`Hiệu ứng ${slotIndex + 1}`}
                      value={slot.animation}
                      onChange={e => updateSlot(slotIndex, { animation: e.target.value as HighlightAnimation })}
                    >
                      {HIGHLIGHT_ANIMATIONS.map(anim => (
                        <option key={anim} value={anim}>{ANIMATION_LABELS[anim]}</option>
                      ))}
                    </select>
                  </label>

                  <label className="form-group">
                    Nhãn tùy chọn
                    <input
                      type="text"
                      aria-label={`Nhãn ${slotIndex + 1}`}
                      maxLength={24}
                      placeholder="VD: MVP, Xuất sắc..."
                      value={slot.label}
                      onChange={e => updateSlot(slotIndex, { label: e.target.value })}
                    />
                  </label>

                  <div
                    className={`highlight-preview-row highlighted-row hl-anim-${slot.animation}`}
                    style={{ '--hl-color': previewColor } as CSSProperties}
                  >
                    <span className="player-name-cell">
                      <strong>{selectedPlayer?.name || 'Xem trước hiển thị'}</strong>
                      <span className="highlight-badge">{slot.label.trim() ? `★ ${slot.label.trim()}` : '★'}</span>
                    </span>
                  </div>
                </fieldset>
              )
            })}
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Hủy</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>Lưu nổi bật</button>
        </div>
      </form>
    </Modal>
  )
}
