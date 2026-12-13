import { describe, it, expect } from 'vitest'
import { sanitizeSheetName, uniqueSheetNames, writeExcelBuffer } from '../../utils/excel-helper.js'

// Season names are the exported workbook's sheet names. A rename (PUT /api/seasons/:id)
// used to accept characters Excel forbids, and the old helper only truncated, so the
// download either failed to open or asked Excel to repair the file.
describe('sanitizeSheetName', () => {
  it('replaces every character Excel forbids in a sheet name', () => {
    for (const illegal of [':', '\\', '/', '?', '*', '[', ']']) {
      const safe = sanitizeSheetName(`A[B]=cmd|calc!A0${illegal}x`)
      expect(safe).not.toContain(illegal)
      expect(safe.length).toBeLessThanOrEqual(31)
    }
  })

  it('strips the leading and trailing apostrophe Excel reserves for quoting', () => {
    expect(sanitizeSheetName("'Mùa 2026'")).toBe('Mùa 2026')
  })

  it('never returns an empty name, which Excel also rejects', () => {
    expect(sanitizeSheetName('///')).toBe('Sheet')
    expect(sanitizeSheetName('   ')).toBe('Sheet')
    expect(sanitizeSheetName(undefined)).toBe('Sheet')
  })

  it('keeps a legal name byte-identical, including Vietnamese text', () => {
    expect(sanitizeSheetName('Mùa giải 2026')).toBe('Mùa giải 2026')
    expect(sanitizeSheetName('Bảng xếp hạng - 2026-12-13')).toBe('Bảng xếp hạng - 2026-12-13')
  })

  it('fits the 31 character limit without cutting mid-word marker', () => {
    const name = 'A'.repeat(40)
    const safe = sanitizeSheetName(name)
    expect(safe.length).toBe(31)
    expect(safe.endsWith('...')).toBe(true)
  })
})

describe('uniqueSheetNames', () => {
  it('disambiguates names that collapse into one after sanitizing', () => {
    // Two seasons "2024" and "2024/2025" become the same sheet name once the
    // illegal slash is replaced.
    const [first, second] = uniqueSheetNames(['2024', '2024'].map(sanitizeSheetName))
    expect(first).toBe('2024')
    expect(second).not.toBe(first)
    expect(second.length).toBeLessThanOrEqual(31)
  })

  it('stays unique past the 31 character ceiling', () => {
    const long = 'B'.repeat(40)
    const names = uniqueSheetNames([long, long, long].map(sanitizeSheetName))
    expect(new Set(names).size).toBe(3)
    for (const name of names) expect(name.length).toBeLessThanOrEqual(31)
  })
})

describe('writeExcelBuffer', () => {
  it('produces a workbook for a sheet name that arrived from the database', async () => {
    const buffer = await writeExcelBuffer([
      {
        name: sanitizeSheetName('A[B]=cmd|calc!A0:x'),
        data: [{ id: 1, name: 'Vô địch' }],
        columns: [{ header: 'Tên', key: 'name', width: 20 }]
      }
    ])
    // XLSX files are zip archives: the writer must at least emit a PK signature.
    expect(buffer.length).toBeGreaterThan(100)
    expect(buffer.subarray(0, 2).toString('hex')).toBe('504b')
  })
})
