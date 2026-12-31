/**
 * Authenticated API responses may contain role- or user-specific data.
 * Prevent storage and ensure conditional headers can never complete a request
 * before route authentication and authorization middleware runs.
 */
export function privateApiCacheControl(_req, res, next) {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  // Append Vary entries without clobbering `Vary: Origin` (CORS) or `Accept-Encoding`.
  if (typeof res.vary === 'function') {
    res.vary('Cookie')
    res.vary('Authorization')
  } else {
    const existing = typeof res.getHeader === 'function' ? res.getHeader('Vary') : ''
    const parts = new Set(String(existing || '').split(',').map(s => s.trim()).filter(Boolean))
    parts.add('Cookie')
    parts.add('Authorization')
    res.setHeader('Vary', Array.from(parts).join(', '))
  }
  next()
}
