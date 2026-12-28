import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  fromBase64,
  randomBytes,
  toBase64,
} from "../../web/vault/crypto/bytes.ts"
import type { KdfConfig } from "../../web/vault/crypto/kdf.ts"

export interface StoredOrg {
  id: string
  name: string
  role: number
  key: string | null
}

export interface StoredSession {
  url: string
  email: string
  deviceId: string
  accessToken: string
  refreshToken: string | null
  accessExpiresAt: number
  encUserKey: string
  encPrivateKey: string | null
  kdf: KdfConfig
  defaultOrgId: string | null
  organizations: StoredOrg[]
  sealedMasterKey: string | null
}

export function configDir() {
  return process.env.CW_CONFIG_DIR || join(homedir(), ".config", "cloudwarden")
}

export function sessionFilePath() {
  return join(configDir(), "session.json")
}

export function sessionKeyFilePath() {
  return join(configDir(), "session.key")
}

function ensureConfigDir() {
  const dir = configDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // Ignore on platforms/filesystems without POSIX chmod.
  }
}

export function loadSession(): StoredSession | null {
  const path = sessionFilePath()
  if (!existsSync(path)) return null
  const raw = readFileSync(path, "utf8")
  return JSON.parse(raw) as StoredSession
}

export function saveSession(session: StoredSession) {
  ensureConfigDir()
  const path = sessionFilePath()
  writeFileSync(path, JSON.stringify(session, null, 2) + "\n", { mode: 0o600 })
  chmodSync(path, 0o600)
}

export function clearSession() {
  for (const path of [sessionFilePath(), sessionKeyFilePath()]) {
    if (existsSync(path)) rmSync(path, { force: true })
  }
}

export function clearSessionKey() {
  const path = sessionKeyFilePath()
  if (existsSync(path)) rmSync(path, { force: true })
}

export function saveSessionKey(sessionKey: string) {
  ensureConfigDir()
  const path = sessionKeyFilePath()
  writeFileSync(path, sessionKey + "\n", { mode: 0o600 })
  chmodSync(path, 0o600)
}

export function readSessionKey(): string | null {
  const fromEnv = process.env.CW_SESSION?.trim()
  if (fromEnv) return fromEnv
  const path = sessionKeyFilePath()
  if (!existsSync(path)) return null
  const fromFile = readFileSync(path, "utf8").trim()
  return fromFile || null
}

function toBase64Url(bytes: Uint8Array) {
  return toBase64(bytes)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")
}

function fromBase64Url(text: string) {
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/")
  return fromBase64(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="))
}

async function importSessionAesKey(sessionKey: string) {
  const raw = fromBase64Url(sessionKey)
  if (raw.length !== 32) throw new Error("Invalid CW_SESSION key")
  return crypto.subtle.importKey(
    "raw",
    raw as BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  )
}

export function generateSessionKey(): string {
  return toBase64Url(randomBytes(32))
}

export async function sealMasterKey(
  masterKey: Uint8Array,
  sessionKey: string
): Promise<string> {
  const key = await importSessionAesKey(sessionKey)
  const iv = randomBytes(12)
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      masterKey as BufferSource
    )
  )
  return `${toBase64Url(iv)}.${toBase64Url(ciphertext)}`
}

export async function unsealMasterKey(
  sealed: string,
  sessionKey: string
): Promise<Uint8Array> {
  const [ivPart, dataPart] = sealed.split(".")
  if (!ivPart || !dataPart) throw new Error("Corrupted sealed session key")
  const key = await importSessionAesKey(sessionKey)
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(ivPart) as BufferSource },
    key,
    fromBase64Url(dataPart) as BufferSource
  )
  return new Uint8Array(plain)
}
