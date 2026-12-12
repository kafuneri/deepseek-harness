import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export const COOKIE_NAME = 'dsh_admin_session'
const ALG = 'HS256'
const SESSION_DERIVE_PREFIX = 'dsh-makers-session-v1:'

function envValue(context: any, key: string): string {
  const fromContext = context?.env?.[key]
  if (typeof fromContext === 'string') return fromContext.trim()
  const fromProcess = typeof process !== 'undefined' ? process.env?.[key] : undefined
  return typeof fromProcess === 'string' ? fromProcess.trim() : ''
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function b64urlDecode(str: string): Buffer {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4))
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64')
}

export function resolveSessionSecret(context: any): string {
  const explicit = envValue(context, 'ADMIN_SESSION_SECRET')
  if (explicit) return explicit
  const password = envValue(context, 'ADMIN_PASSWORD')
  if (!password) return ''
  return createHash('sha256').update(`${SESSION_DERIVE_PREFIX}${password}`, 'utf8').digest('hex')
}

export function verifyAdminPassword(input: unknown, expected: string): boolean {
  if (typeof input !== 'string' || !input || !expected) return false
  return timingSafeEqual(sha256(input), sha256(expected))
}

export function verifySessionJwt(token: string, secret: string): { sub: string; iat: number; exp: number } {
  if (!secret) throw new Error('session secret missing')
  if (typeof token !== 'string' || !token) throw new Error('token missing')

  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('malformed token')
  const [headerB64, payloadB64, sigB64] = parts

  let header: { alg?: string }
  try {
    header = JSON.parse(b64urlDecode(headerB64).toString('utf8')) as { alg?: string }
  } catch {
    throw new Error('header not json')
  }
  if (header?.alg !== ALG) throw new Error('unsupported alg')

  const expectedSig = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest()
  const actualSig = b64urlDecode(sigB64)
  if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
    throw new Error('signature mismatch')
  }

  let payload: { sub?: unknown; iat?: unknown; exp?: unknown }
  try {
    payload = JSON.parse(b64urlDecode(payloadB64).toString('utf8')) as { sub?: unknown; iat?: unknown; exp?: unknown }
  } catch {
    throw new Error('payload not json')
  }
  if (payload?.sub !== 'admin') throw new Error('invalid subject')
  const now = Math.floor(Date.now() / 1000)
  if (typeof payload.exp !== 'number' || payload.exp <= now) throw new Error('expired')
  return { sub: 'admin', iat: Number(payload.iat || 0), exp: payload.exp }
}

export function readHeader(headers: unknown, name: string): string | null {
  if (!headers) return null
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name)
  }
  if (typeof headers === 'object') {
    const target = name.toLowerCase()
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() !== target) continue
      if (typeof v === 'string') return v
      if (Array.isArray(v) && v.length > 0) return String(v[0])
    }
  }
  return null
}

function readCookie(headers: unknown, key: string): string | null {
  const raw = readHeader(headers, 'cookie')
  if (!raw) return null
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    if (part.slice(0, idx).trim() === key) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim())
      } catch {
        return part.slice(idx + 1).trim()
      }
    }
  }
  return null
}

function readBearerToken(headers: unknown): string | null {
  const auth = readHeader(headers, 'authorization')
  if (!auth) return null
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
  return match ? match[1].trim() : null
}

/**
 * Defense-in-depth auth check for Agent Functions.
 * Returns null if authenticated, or a 401/503 Response to return immediately.
 */
export function requireAdminAuth(context: any): Response | null {
  const adminPassword = envValue(context, 'ADMIN_PASSWORD')
  if (!adminPassword) {
    return Response.json(
      { error: 'auth_not_configured', message: 'ADMIN_PASSWORD is not configured' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    )
  }

  const secret = resolveSessionSecret(context)
  const headers = context?.request?.headers

  const cookieToken = readCookie(headers, COOKIE_NAME)
  if (cookieToken) {
    try {
      verifySessionJwt(cookieToken, secret)
      return null
    } catch {
      // Fall through to Bearer token check
    }
  }

  const bearer = readBearerToken(headers)
  if (bearer) {
    if (verifyAdminPassword(bearer, adminPassword)) return null
    try {
      verifySessionJwt(bearer, secret)
      return null
    } catch {
      return Response.json(
        { error: 'unauthorized', reason: 'invalid credentials' },
        { status: 401, headers: { 'cache-control': 'no-store' } },
      )
    }
  }

  return Response.json(
    { error: 'unauthorized', reason: 'authentication required' },
    { status: 401, headers: { 'cache-control': 'no-store' } },
  )
}
