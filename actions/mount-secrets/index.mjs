import {
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto"
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

const HKDF_SALT = Buffer.from("cloudwarden-sm-access-token", "utf8")
const HKDF_INFO = Buffer.from("sm-access-token-key", "utf8")
const BASE64_STD = /^[A-Za-z0-9+/]*={0,2}$/
const BASE64_URL = /^[A-Za-z0-9_-]+$/

function decodeStrictBase64(input) {
  if (!input || input.length % 4 !== 0 || !BASE64_STD.test(input))
    throw new Error("Invalid base64 encoding")
  return Buffer.from(input, "base64")
}

export function createSymmetricKey(raw) {
  if (raw.length !== 64)
    throw new Error(`Symmetric key must be 64 bytes, got ${raw.length}`)
  const buf = Buffer.from(raw)
  return {
    enc: Buffer.from(buf.subarray(0, 32)),
    mac: Buffer.from(buf.subarray(32, 64)),
  }
}

export function parseOidcKey(value) {
  const parts = String(value ?? "")
    .trim()
    .split(".")
  if (parts.length !== 3 || parts[0] !== "cwk1" || !parts[1] || !parts[2])
    throw new Error("Invalid Cloudwarden OIDC key (expected cwk1.<id>.<key>)")
  if (!BASE64_URL.test(parts[2]))
    throw new Error("Invalid Cloudwarden OIDC key material")
  const keyMaterial = Buffer.from(parts[2], "base64url")
  if (keyMaterial.length !== 16)
    throw new Error("Invalid Cloudwarden OIDC key material length")
  return { trustId: parts[1], keyMaterial }
}

export function parseAccessToken(value) {
  const parts = String(value ?? "")
    .trim()
    .split(".")
  if (
    parts.length !== 4 ||
    parts[0] !== "cw1" ||
    !parts[1] ||
    !parts[2] ||
    !parts[3]
  )
    throw new Error("Invalid Cloudwarden access token (expected cw1.*)")
  if (!BASE64_URL.test(parts[3]))
    throw new Error("Invalid Cloudwarden access token key material")
  const keyMaterial = Buffer.from(parts[3], "base64url")
  if (keyMaterial.length !== 16)
    throw new Error("Invalid Cloudwarden access token key material length")
  return { tokenId: parts[1], clientSecret: parts[2], keyMaterial }
}

export function deriveTokenKey(keyMaterial) {
  const raw = hkdfSync("sha256", keyMaterial, HKDF_SALT, HKDF_INFO, 64)
  return createSymmetricKey(new Uint8Array(raw))
}

function unpadPkcs7(plain) {
  if (plain.length === 0 || plain.length % 16 !== 0)
    throw new Error("Decryption failed")
  const padLen = plain[plain.length - 1]
  if (padLen === 0 || padLen > 16 || padLen > plain.length)
    throw new Error("Decryption failed")
  for (let i = plain.length - padLen; i < plain.length; i++) {
    if (plain[i] !== padLen) throw new Error("Decryption failed")
  }
  return plain.subarray(0, plain.length - padLen)
}

export function decryptType2(value, key) {
  if (typeof value !== "string" || !value.startsWith("2."))
    throw new Error("Not a type 2 encrypted string")
  const parts = value.slice(2).split("|")
  if (parts.length !== 3) throw new Error("Not a type 2 encrypted string")
  const iv = decodeStrictBase64(parts[0])
  const data = decodeStrictBase64(parts[1])
  const mac = decodeStrictBase64(parts[2])
  if (
    iv.length !== 16 ||
    data.length === 0 ||
    data.length % 16 !== 0 ||
    mac.length !== 32
  )
    throw new Error("Decryption failed")
  const expectedMac = createHmac("sha256", key.mac)
    .update(iv)
    .update(data)
    .digest()
  if (expectedMac.length !== mac.length || !timingSafeEqual(expectedMac, mac))
    throw new Error("Decryption failed")
  const decipher = createDecipheriv("aes-256-cbc", key.enc, iv)
  decipher.setAutoPadding(false)
  const plain = Buffer.concat([decipher.update(data), decipher.final()])
  return unpadPkcs7(plain)
}

export function openPayload(encryptedPayload, keyMaterial) {
  const tokenKey = deriveTokenKey(keyMaterial)
  const plain = decryptType2(encryptedPayload, tokenKey).toString("utf8")
  const parsed = JSON.parse(plain)
  if (
    !parsed ||
    typeof parsed.organizationId !== "string" ||
    typeof parsed.organizationKey !== "string"
  )
    throw new Error("Malformed access token payload")
  return {
    organizationId: parsed.organizationId,
    organizationKey: createSymmetricKey(
      decodeStrictBase64(parsed.organizationKey)
    ),
  }
}

export async function requestGithubOidcToken({
  requestUrl,
  requestToken,
  audience,
  fetchImpl = fetch,
}) {
  const url = new URL(requestUrl)
  url.searchParams.set("audience", audience)
  const res = await fetchImpl(url.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${requestToken}`,
      Accept: "application/json; api-version=2.0",
      "User-Agent": "cloudwarden-mount-secrets",
    },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok)
    throw new Error(`GitHub Actions OIDC request failed: HTTP ${res.status}`)
  const body = await res.json()
  if (typeof body?.value !== "string" || !body.value)
    throw new Error("GitHub Actions OIDC response missing token value")
  return body.value
}

export async function mountSecrets({
  baseUrl,
  oidcKey,
  oidcToken,
  audience,
  token,
  projectId,
  keys,
  required,
  requestUrl,
  requestToken,
  fetchImpl = fetch,
}) {
  const cleanUrl = baseUrl.replace(/\/+$/, "")
  let auth
  let keyMaterial
  let mode

  if (oidcKey) {
    mode = "oidc"
    const parsed = parseOidcKey(oidcKey)
    keyMaterial = parsed.keyMaterial
    let jwt = oidcToken
    if (!jwt) {
      if (!requestUrl || !requestToken) {
        throw new Error(
          "OIDC key is set, but ACTIONS_ID_TOKEN_REQUEST_URL/TOKEN are missing. Add `permissions: { id-token: write }` to your workflow job."
        )
      }
      jwt = await requestGithubOidcToken({
        requestUrl,
        requestToken,
        audience: audience || cleanUrl,
        fetchImpl,
      })
    }
    const authRes = await fetchImpl(
      `${cleanUrl}/api/cloudwarden/sm/auth/oidc`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "cloudwarden-mount-secrets",
        },
        body: JSON.stringify({ trustId: parsed.trustId, token: jwt.trim() }),
        signal: AbortSignal.timeout(15_000),
      }
    )
    if (!authRes.ok)
      throw new Error(`Cloudwarden OIDC auth failed: HTTP ${authRes.status}`)
    auth = await authRes.json()
  } else if (token) {
    mode = "token"
    const parsed = parseAccessToken(token)
    keyMaterial = parsed.keyMaterial
    const authRes = await fetchImpl(`${cleanUrl}/api/cloudwarden/sm/auth`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "cloudwarden-mount-secrets",
      },
      body: JSON.stringify({
        tokenId: parsed.tokenId,
        clientSecret: parsed.clientSecret,
      }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!authRes.ok)
      throw new Error(`Cloudwarden auth failed: HTTP ${authRes.status}`)
    auth = await authRes.json()
  } else {
    throw new Error("Either oidc-key or token input must be provided")
  }

  const opened = openPayload(auth.encryptedPayload, keyMaterial)
  if (opened.organizationId !== auth.organizationId)
    throw new Error("Organization mismatch in Cloudwarden auth payload")

  const secretsUrl = new URL(`${cleanUrl}/api/cloudwarden/sm/machine/secrets`)
  if (projectId) secretsUrl.searchParams.set("projectId", projectId)
  const listRes = await fetchImpl(secretsUrl.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      "User-Agent": "cloudwarden-mount-secrets",
    },
    signal: AbortSignal.timeout(15_000),
  })
  if (!listRes.ok)
    throw new Error(`Cloudwarden list secrets failed: HTTP ${listRes.status}`)
  const list = await listRes.json()
  if (!Array.isArray(list?.data))
    throw new Error("Cloudwarden list secrets returned malformed response")

  const wanted = keys?.length ? new Set(keys) : null
  const secrets = {}
  for (const item of list.data) {
    const key = decryptType2(item.key, opened.organizationKey).toString("utf8")
    if (wanted && !wanted.has(key)) continue
    if (key in secrets) {
      throw new Error(
        `Duplicate Cloudwarden secret key "${key}" across readable projects; set project-id to narrow`
      )
    }
    secrets[key] = decryptType2(item.value, opened.organizationKey).toString(
      "utf8"
    )
  }

  if (required?.length) {
    const missing = required.filter((k) => !secrets[k])
    if (missing.length)
      throw new Error(
        `Missing required Cloudwarden secrets: ${missing.join(", ")}`
      )
  }

  return { mode, secrets }
}

export function formatGithubEnv(entries) {
  const chunks = []
  for (const [key, value] of Object.entries(entries)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      throw new Error(`Invalid environment variable name "${key}"`)
    let tag = `__CW_EOF_${randomBytes(12).toString("hex")}__`
    while (value.includes(tag)) {
      tag = `__CW_EOF_${randomBytes(12).toString("hex")}__`
    }
    chunks.push(`${key}<<${tag}\n${value}\n${tag}\n`)
  }
  return chunks.join("")
}

function input(name) {
  return (
    process.env[`INPUT_${name.replaceAll(" ", "_").toUpperCase()}`] ?? ""
  ).trim()
}

function splitCsv(raw) {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

async function runAction() {
  const baseUrl = input("url") || "https://vault.thecomputerplumbers.com"
  const oidcKey = input("oidc-key")
  const token = input("token")
  const optional = input("optional").toLowerCase() === "true"

  if (!oidcKey && !token) {
    if (optional) {
      console.log(
        "No Cloudwarden oidc-key or token provided (optional=true); skipping."
      )
      return
    }
    throw new Error("Either oidc-key or token input is required.")
  }

  const { mode, secrets } = await mountSecrets({
    baseUrl,
    oidcKey,
    audience: input("audience") || baseUrl,
    token,
    projectId: input("project-id") || undefined,
    keys: splitCsv(input("keys")),
    required: splitCsv(input("required")),
    requestUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
    requestToken: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
  })

  for (const val of Object.values(secrets)) {
    for (const line of val.split(/\r?\n/)) {
      if (line) process.stdout.write(`::add-mask::${line}\n`)
    }
  }

  const envFile = process.env.GITHUB_ENV
  if (!envFile) throw new Error("GITHUB_ENV is not set")
  appendFileSync(envFile, formatGithubEnv(secrets))

  const names = Object.keys(secrets).sort()
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `mounted-keys=${names.join(",")}\n`
    )
  }
  console.log(
    `Mounted ${names.length} secret(s) from Cloudwarden (${mode}): ${names.join(", ") || "(none)"}`
  )
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runAction().catch((error) => {
    const msg = error instanceof Error ? error.message : String(error)
    process.stdout.write(`::error::${msg}\n`)
    process.exit(1)
  })
}
