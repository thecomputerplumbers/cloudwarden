import {
  createLocalJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from "jose"

// OIDC workload identity verification for Secrets Manager (docs/secrets-manager.md).
// Verifies short-lived signed OIDC JWTs (for example GitHub Actions `id-token: write`
// or Kubernetes projected service account tokens) against the issuer's OIDC Discovery
// document and JWKS, then checks `sub` and any configured claim matchers.

const ALLOWED_ALGS = [
  "RS256",
  "RS384",
  "RS512",
  "ES256",
  "ES384",
  "ES512",
  "PS256",
  "PS384",
  "PS512",
  "EdDSA",
]
const RESERVED_CLAIMS = new Set([
  "iss",
  "aud",
  "sub",
  "exp",
  "nbf",
  "iat",
  "jti",
])
const CLAIM_KEY = /^[A-Za-z0-9_.:/-]{1,64}$/
const MAX_TOKEN_LENGTH = 16_384
const MAX_OIDC_TTL_SECONDS = 24 * 60 * 60
const CLOCK_TOLERANCE_SECONDS = 30
const JWKS_CACHE_TTL_MS = 5 * 60_000
const JWKS_CACHE_MAX_ENTRIES = 64

export interface OidcTrustPolicy {
  issuer: string
  audience: string
  subjectPattern: string
  claims: Record<string, string> | null
}

type CachedJwks = {
  jwksUri: string
  keys: JSONWebKeySet
  expiresAt: number
}

const jwksCache = new Map<string, CachedJwks>()

export function clearOidcJwksCache() {
  jwksCache.clear()
}

function isDisallowedHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.includes(":") ||
    host.startsWith("[")
  )
    return true
  // Reject raw IPv4 literals so callers cannot target loopback/metadata/RFC1918 IPs.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) return true
  return false
}

function parsePublicHttpsUrl(value: string, label: string, allowQuery = false) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${label} must be a valid HTTPS URL`)
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    (!allowQuery && url.search) ||
    isDisallowedHost(url.hostname)
  )
    throw new Error(`${label} must be a public HTTPS URL`)
  return url
}

export function validateOidcIssuer(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512)
    throw new Error("issuer must be a public HTTPS URL")
  const trimmed = value.trim()
  if (trimmed !== value || trimmed.endsWith("/"))
    throw new Error("issuer must not have whitespace or a trailing slash")
  parsePublicHttpsUrl(trimmed, "issuer", false)
  return trimmed
}

export function validateOidcAudience(value: unknown): string {
  if (typeof value !== "string")
    throw new Error("audience must be a non-empty string")
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 256 || trimmed !== value)
    throw new Error("audience must be 1 to 256 characters")
  return trimmed
}

function countStars(pattern: string) {
  let stars = 0
  for (let i = 0; i < pattern.length; i++) if (pattern[i] === "*") stars++
  return stars
}

export function validateSubjectPattern(value: unknown): string {
  if (typeof value !== "string")
    throw new Error("subjectPattern must be a non-empty string")
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 512 || trimmed !== value)
    throw new Error("subjectPattern must be 1 to 512 characters")
  if (countStars(trimmed) > 8)
    throw new Error("subjectPattern may contain at most 8 wildcards")
  if (!/[^*]/.test(trimmed))
    throw new Error("subjectPattern cannot be a bare wildcard")
  return trimmed
}

export function validateOidcClaims(
  value: unknown
): Record<string, string> | null {
  if (value === null || value === undefined) return null
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error("claims must be an object of claim names to patterns")
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return null
  if (entries.length > 16)
    throw new Error("claims may contain at most 16 entries")
  const out: Record<string, string> = {}
  for (const [key, raw] of entries) {
    if (!CLAIM_KEY.test(key) || RESERVED_CLAIMS.has(key))
      throw new Error(`invalid claim name: ${key}`)
    if (
      typeof raw !== "string" ||
      raw.length === 0 ||
      raw.length > 512 ||
      raw.trim() !== raw ||
      countStars(raw) > 8
    )
      throw new Error(`invalid claim matcher for ${key}`)
    out[key] = raw
  }
  return out
}

/**
 * Linear-time glob matcher supporting `*` (zero or more characters).
 * Iterative two-pointer algorithm avoids regex backtracking / ReDoS.
 */
export function matchesWildcard(pattern: string, value: string): boolean {
  let p = 0
  let v = 0
  let star = -1
  let match = 0
  while (v < value.length) {
    if (p < pattern.length && pattern[p] === value[v]) {
      p++
      v++
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p
      match = v
      p++
    } else if (star !== -1) {
      p = star + 1
      match++
      v = match
    } else {
      return false
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++
  return p === pattern.length
}

async function fetchJson(
  url: URL,
  maxBytes: number,
  fetcher: typeof fetch
): Promise<Record<string, unknown>> {
  const response = await fetcher(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok)
    throw new Error(`OIDC endpoint returned HTTP ${response.status}`)
  const text = await response.text()
  if (text.length > maxBytes) throw new Error("OIDC response is too large")
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid OIDC JSON response")
  return parsed as Record<string, unknown>
}

async function loadJwks(
  issuer: string,
  fetcher: typeof fetch,
  bypassCache: boolean
): Promise<JSONWebKeySet> {
  const useCache = fetcher === fetch
  const now = Date.now()
  if (useCache && !bypassCache) {
    const cached = jwksCache.get(issuer)
    if (cached && cached.expiresAt > now) return cached.keys
  }

  const discoveryUrl = new URL(`${issuer}/.well-known/openid-configuration`)
  const metadata = await fetchJson(discoveryUrl, 64_000, fetcher)
  if (metadata.issuer !== issuer || typeof metadata.jwks_uri !== "string")
    throw new Error("Invalid OIDC discovery metadata")

  const jwksUrl = parsePublicHttpsUrl(metadata.jwks_uri, "jwks_uri", true)
  const jwksDoc = await fetchJson(jwksUrl, 128_000, fetcher)
  if (!Array.isArray(jwksDoc.keys) || jwksDoc.keys.length === 0)
    throw new Error("Invalid OIDC JWKS")
  const keys = { keys: jwksDoc.keys } as JSONWebKeySet

  if (useCache) {
    if (jwksCache.size >= JWKS_CACHE_MAX_ENTRIES) {
      const oldest = jwksCache.keys().next().value
      if (oldest) jwksCache.delete(oldest)
    }
    jwksCache.set(issuer, {
      jwksUri: jwksUrl.toString(),
      keys,
      expiresAt: now + JWKS_CACHE_TTL_MS,
    })
  }
  return keys
}

export async function verifyOidcToken(
  token: string,
  policy: OidcTrustPolicy,
  fetcher: typeof fetch = fetch
): Promise<JWTPayload> {
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > MAX_TOKEN_LENGTH ||
    token.split(".").length !== 3
  )
    throw new Error("Invalid OIDC token")

  const verifyWith = async (bypassCache: boolean) => {
    const jwks = await loadJwks(policy.issuer, fetcher, bypassCache)
    return jwtVerify(token, createLocalJWKSet(jwks), {
      issuer: policy.issuer,
      audience: policy.audience,
      algorithms: ALLOWED_ALGS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    })
  }

  let payload: JWTPayload
  try {
    ;({ payload } = await verifyWith(false))
  } catch (error) {
    // Handle issuer key rotation seamlessly when the cached JWKS doesn't have the new `kid`.
    if (fetcher === fetch && error instanceof joseErrors.JWKSNoMatchingKey) {
      ;({ payload } = await verifyWith(true))
    } else {
      throw new Error("OIDC token verification failed", { cause: error })
    }
  }

  const nowSeconds = Math.floor(Date.now() / 1000)
  if (
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    payload.exp - nowSeconds > MAX_OIDC_TTL_SECONDS + CLOCK_TOLERANCE_SECONDS
  )
    throw new Error("OIDC token must be short-lived")
  if (
    typeof payload.iat === "number" &&
    payload.exp - payload.iat > MAX_OIDC_TTL_SECONDS
  )
    throw new Error("OIDC token lifetime exceeds maximum")

  if (typeof payload.sub !== "string" || !payload.sub)
    throw new Error("OIDC token missing subject")
  if (!matchesWildcard(policy.subjectPattern, payload.sub))
    throw new Error("OIDC subject does not match trust policy")

  if (policy.claims) {
    for (const [key, pattern] of Object.entries(policy.claims)) {
      const value = payload[key]
      if (
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean"
      )
        throw new Error(`OIDC claim ${key} is missing`)
      if (!matchesWildcard(pattern, String(value)))
        throw new Error(`OIDC claim ${key} does not match trust policy`)
    }
  }

  return payload
}
