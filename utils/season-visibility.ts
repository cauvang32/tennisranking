/**
 * Season rows carry upload metadata that visitors do not need.
 *
 * `conclusion_image_path` / `has_banner_image` are the *public* URLs the SPA
 * renders for everyone — uploads are public-read by design. The original
 * filenames are not: they are whatever the uploader's device called the file
 * ("ket-qua-mua-3-anh-chot.jpg"), they are stable across renames of the season,
 * and they can carry a person's name. GET /api/images already hides
 * `storage_path` / `uploaded_by` from non-admins; this is the same rule applied
 * to the season payload that `/api/init` and `/api/seasons` return anonymously.
 *
 * Rows are served through the shared Redis cache, so the fields are stripped
 * per response — never before the value is cached — otherwise the first caller
 * (usually an anonymous visitor) would decide what admins get to see.
 */
const UPLOAD_META_FIELDS = [
  'conclusion_image_filename',
  'banner_image_filename',
  'conclusion_image_storage_path',
  'banner_image_storage_path'
] as const

export const withUploadMetaHidden = <T>(payload: T, canSeeUploadMeta: boolean): T => {
  if (!payload || canSeeUploadMeta) return payload

  if (Array.isArray(payload)) {
    return (payload as unknown[]).map(row => stripUploadMeta(row)) as unknown as T
  }
  return stripUploadMeta(payload) as unknown as T
}

const stripUploadMeta = (row: unknown) => {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row
  const copy: Record<string, unknown> = { ...(row as Record<string, unknown>) }
  for (const field of UPLOAD_META_FIELDS) delete copy[field]
  return copy
}
