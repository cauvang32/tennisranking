// CORS origin policy.
//
// The `cors` package calls its origin callback with (origin, callback) only —
// no request object — so the request's Host header has to be captured in a
// preceding middleware to recognise same-origin traffic. Host is entirely
// client-supplied, so that capture must be validated against the hosts this
// deployment is actually reachable on. Without the check, any client that
// sends `Host: evil.example` together with `Origin: https://evil.example`
// (straightforward for anything that is not a browser, and reachable for a
// browser through a DNS or proxy misconfiguration) was told its own origin was
// same-origin, and got Access-Control-Allow-Origin + Allow-Credentials echoed
// back with credentials enabled.

export interface CorsPolicyOptions {
  allowedOrigins?: string[]
  publicDomain?: string
  allowDevOrigins?: boolean
  isProduction?: boolean
  debug?: boolean
}

const stripScheme = (value) => String(value || '').trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')

/**
 * Lower-case a Host header to the form used in origin comparisons
 * ("host:port", default ports removed).
 */
export const normalizeHostHeader = (value) => {
  const stripped = stripScheme(value)
  const slashIdx = stripped.indexOf('/')
  const raw = slashIdx === -1 ? stripped : stripped.slice(0, slashIdx)
  if (!raw) return null
  return raw.toLowerCase()
}

/**
 * Lower-case an Origin header ("https://host:port") for comparisons.
 */
export const normalizeOriginHeader = (value) => {
  const raw = String(value || '').trim()
  if (!raw) return null
  return raw.toLowerCase()
}

const hostWithPort = (origin) => {
  const raw = stripScheme(origin)
  if (!raw) return null
  return raw.split('/')[0].toLowerCase()
}

/**
 * Hosts the deployment can legitimately be addressed by, derived from the
 * same configuration that produces the CORS allowlist. A Host header outside
 * this set is never treated as same-origin.
 */
export const buildTrustedHosts = ({ allowedOrigins = [], publicDomain = '', allowDevOrigins = false }: CorsPolicyOptions) => {
  const hosts = new Set<string>()

  for (const origin of allowedOrigins) {
    const host = hostWithPort(origin)
    if (host) hosts.add(host)
  }

  if (publicDomain) {
    const domain = String(publicDomain).trim().toLowerCase()
    if (domain) {
      hosts.add(domain)
      if (!domain.includes('www.') && !domain.includes(':')) hosts.add(`www.${domain}`)
    }
  }

  if (allowDevOrigins) {
    for (const host of ['localhost:3001', '127.0.0.1:3001', 'localhost:5173', '127.0.0.1:5173']) {
      hosts.add(host)
    }
  }

  return hosts
}

/**
 * Builds the two pieces server.ts needs: a capture middleware that records the
 * current request's Host *only when it is a host we trust*, and the origin
 * resolver passed to `cors()`.
 *
 * The captured host is deliberately confined to trusted values: the middleware
 * chain that runs before `cors()` is synchronous today, but if an async
 * middleware is ever inserted in front of it, a leaked value from another
 * request can then only ever be one of our own hosts — never an attacker's.
 */
export const createCorsPolicy = ({ allowedOrigins = [], publicDomain = '', allowDevOrigins = false, isProduction = false, debug = false }: CorsPolicyOptions) => {
  const trustedHosts = buildTrustedHosts({ allowedOrigins, publicDomain, allowDevOrigins })

  const allowedOriginSet = new Set(allowedOrigins.map(origin => normalizeOriginHeader(origin)).filter(Boolean))

  const configuredOrigins = () => {
    const origins = [...allowedOriginSet]
    if (publicDomain) {
      const protocol = isProduction ? 'https' : 'http'
      const domain = String(publicDomain).trim().toLowerCase()
      if (domain) {
        origins.push(`${protocol}://${domain}`)
        if (!domain.includes('www.') && !domain.includes(':')) {
          origins.push(`${protocol}://www.${domain}`)
        }
      }
    }
    if (allowDevOrigins) {
      origins.push('http://localhost:3001', 'http://127.0.0.1:3001', 'http://localhost:5173', 'http://127.0.0.1:5173')
    }
    return origins
  }

  const localNetworkRegex = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}):\d+$/

  let requestHost = null

  return {
    trustedHosts,
    captureRequestHost: (req, _res, next) => {
      const host = normalizeHostHeader(req.headers.host)
      requestHost = host && trustedHosts.has(host) ? host : null
      next()
    },
    resolveOrigin: (origin, callback) => {
      if (debug) console.log('CORS Origin:', origin)
      if (!origin) return callback(null, true)

      const normalizedOrigin = normalizeOriginHeader(origin)
      if (!normalizedOrigin) return callback(null, false)

      // Same-origin: browsers ignore CORS headers for these, so allowing them
      // costs nothing — but only when the Host we matched against is one the
      // deployment is actually reachable on.
      if (requestHost && hostWithPort(normalizedOrigin) === requestHost) {
        return callback(null, true)
      }

      const origins = configuredOrigins()
      if (origins.includes(normalizedOrigin) || (allowDevOrigins && localNetworkRegex.test(normalizedOrigin))) {
        return callback(null, true)
      }

      console.warn(`⚠️ CORS request blocked from origin: ${origin}`)
      // Deny CORS — browser will block the response; no crash on the server side
      return callback(null, false)
    }
  }
}
