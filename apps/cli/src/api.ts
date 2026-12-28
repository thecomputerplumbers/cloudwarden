import type { KdfConfig } from "../../web/vault/crypto/kdf.ts"

export interface RawProject {
  id: string
  organizationId: string
  name: string
  creationDate: string
  revisionDate: string
}

export interface RawSecret {
  id: string
  organizationId: string
  projectId: string
  key: string
  value: string
  note: string | null
  creationDate: string
  revisionDate: string
}

export interface RawToken {
  id: string
  name: string
  expiresAt: string | null
  lastUsedDate: string | null
  creationDate: string
}

export interface RawOidcTrust {
  id: string
  name: string
  issuer: string
  audience: string
  subjectPattern: string
  claims: Record<string, string> | null
  expiresAt: string | null
  lastUsedDate: string | null
  creationDate: string
}

export interface RawMachineAccount {
  id: string
  organizationId: string
  name: string
  creationDate: string
  revisionDate: string
  access: { projectId: string; write: boolean }[]
  tokens: RawToken[]
  oidcTrusts: RawOidcTrust[]
}

export interface RawOverview {
  projects: RawProject[]
  secrets: RawSecret[]
  machineAccounts: RawMachineAccount[]
}

export class ApiError extends Error {
  readonly status: number
  readonly body: unknown

  constructor(status: number, message: string, body: unknown = null) {
    super(message)
    this.status = status
    this.body = body
  }
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }
  if (!response.ok) {
    const rec =
      parsed && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)
        : null
    const message =
      (typeof rec?.error_description === "string" && rec.error_description) ||
      (typeof rec?.error === "string" && rec.error) ||
      (typeof rec?.message === "string" && rec.message) ||
      `HTTP ${response.status}`
    throw new ApiError(response.status, message, parsed)
  }
  return parsed as T
}

const cleanBase = (baseUrl: string) => baseUrl.replace(/\/+$/, "")

export async function prelogin(
  baseUrl: string,
  email: string
): Promise<KdfConfig> {
  const data = await requestJson<{
    kdf?: number
    kdfIterations?: number
    kdfMemory?: number | null
    kdfParallelism?: number | null
  }>(`${cleanBase(baseUrl)}/identity/accounts/prelogin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  })
  if (data.kdf === 1) {
    return {
      kdf: 1,
      iterations: data.kdfIterations ?? 3,
      memory: data.kdfMemory ?? 64,
      parallelism: data.kdfParallelism ?? 4,
    }
  }
  return { kdf: 0, iterations: data.kdfIterations ?? 600_000 }
}

export interface TokenLoginResponse {
  access_token: string
  refresh_token?: string
  expires_in: number
  Key: string
  PrivateKey?: string | null
  Kdf?: number
  KdfIterations?: number
  KdfMemory?: number | null
  KdfParallelism?: number | null
}

export async function loginWithPassword(
  baseUrl: string,
  input: {
    email: string
    passwordHash: string
    deviceId: string
    totp?: string
    twoFactorProvider?: number
  }
): Promise<TokenLoginResponse> {
  const form = new URLSearchParams({
    grant_type: "password",
    client_id: "cli",
    scope: "api offline_access",
    username: input.email,
    password: input.passwordHash,
    deviceIdentifier: input.deviceId,
    deviceName: "cw-cli",
    deviceType: "24",
  })
  if (input.totp) {
    form.set("twoFactorToken", input.totp)
    form.set("twoFactorProvider", String(input.twoFactorProvider ?? 0))
    form.set("twoFactorRemember", "0")
  }
  return requestJson<TokenLoginResponse>(
    `${cleanBase(baseUrl)}/identity/connect/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    }
  )
}

export async function prevalidateSso(
  baseUrl: string,
  identifier: string
): Promise<string> {
  const url = new URL(`${cleanBase(baseUrl)}/identity/sso/prevalidate`)
  url.searchParams.set("domainHint", identifier)
  const data = await requestJson<{ token?: unknown }>(url.toString())
  if (typeof data.token !== "string" || !data.token)
    throw new Error("Invalid SSO prevalidate response")
  return data.token
}

export async function loginWithAuthorizationCode(
  baseUrl: string,
  input: {
    code: string
    codeVerifier: string
    redirectUri: string
    deviceId: string
    totp?: string
    twoFactorProvider?: number
  }
): Promise<TokenLoginResponse> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: "cli",
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    device_identifier: input.deviceId,
    device_name: "cw-cli",
    device_type: "24",
  })
  if (input.totp) {
    form.set("two_factor_token", input.totp)
    form.set("two_factor_provider", String(input.twoFactorProvider ?? 0))
    form.set("two_factor_remember", "0")
  }
  return requestJson<TokenLoginResponse>(
    `${cleanBase(baseUrl)}/identity/connect/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    }
  )
}

export async function loginWithApiKey(
  baseUrl: string,
  input: {
    clientId: string
    clientSecret: string
    deviceId: string
  }
): Promise<TokenLoginResponse> {
  const form = new URLSearchParams({
    grant_type: "client_credentials",
    scope: "api",
    client_id: input.clientId,
    client_secret: input.clientSecret,
    deviceIdentifier: input.deviceId,
    deviceName: "cw-cli",
    deviceType: "24",
  })
  return requestJson<TokenLoginResponse>(
    `${cleanBase(baseUrl)}/identity/connect/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    }
  )
}

export async function refreshAccessToken(
  baseUrl: string,
  refreshToken: string
): Promise<{
  access_token: string
  refresh_token: string
  expires_in: number
}> {
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  })
  return requestJson(`${cleanBase(baseUrl)}/identity/connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  })
}

export interface SyncResponse {
  profile: {
    email: string
    key: string
    privateKey: string | null
    organizations: {
      id: string
      name: string
      type: number
      key: string | null
    }[]
  }
}

export async function syncVault(
  baseUrl: string,
  accessToken: string
): Promise<SyncResponse> {
  return requestJson<SyncResponse>(`${cleanBase(baseUrl)}/api/sync`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
}

export async function smRequest<T>(
  baseUrl: string,
  accessToken: string,
  path: string,
  method = "GET",
  body?: unknown
): Promise<T> {
  return requestJson<T>(`${cleanBase(baseUrl)}/api/cloudwarden/sm/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

export async function smMachineAuthToken(
  baseUrl: string,
  tokenId: string,
  clientSecret: string
): Promise<{
  accessToken: string
  expiresIn: number
  organizationId: string
  encryptedPayload: string
}> {
  return requestJson(`${cleanBase(baseUrl)}/api/cloudwarden/sm/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tokenId, clientSecret }),
  })
}

export async function smMachineAuthOidc(
  baseUrl: string,
  trustId: string,
  token: string
): Promise<{
  accessToken: string
  expiresIn: number
  organizationId: string
  encryptedPayload: string
}> {
  return requestJson(`${cleanBase(baseUrl)}/api/cloudwarden/sm/auth/oidc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ trustId, token }),
  })
}

export async function smMachineListSecrets(
  baseUrl: string,
  bearer: string,
  projectId?: string
): Promise<{ data: RawSecret[] }> {
  const url = new URL(
    `${cleanBase(baseUrl)}/api/cloudwarden/sm/machine/secrets`
  )
  if (projectId) url.searchParams.set("projectId", projectId)
  return requestJson(url.toString(), {
    headers: { Authorization: `Bearer ${bearer}` },
  })
}

export async function requestGithubOidcJwt(
  requestUrl: string,
  requestToken: string,
  audience: string
): Promise<string> {
  const url = new URL(requestUrl)
  url.searchParams.set("audience", audience)
  const data = await requestJson<{ value?: unknown }>(url.toString(), {
    headers: {
      Authorization: `Bearer ${requestToken}`,
      Accept: "application/json; api-version=2.0",
    },
  })
  if (typeof data.value !== "string" || !data.value)
    throw new Error("GitHub Actions OIDC response missing token value")
  return data.value
}
