import { spawn } from "node:child_process"
import { randomBytes as nodeRandomBytes } from "node:crypto"
import { appendFileSync, readFileSync } from "node:fs"
import { unlockAccount } from "../../web/vault/crypto/account.ts"
import {
  decryptOptional,
  decryptString,
  encryptOptional,
  encryptString,
} from "../../web/vault/crypto/enc-string.ts"
import {
  hashMasterPassword,
  makeMasterKey,
  normalizeEmail,
} from "../../web/vault/crypto/kdf.ts"
import type { SymmetricKey } from "../../web/vault/crypto/keys.ts"
import {
  createAccessToken,
  createOidcKey,
  openPayload,
  parseAccessToken,
  parseOidcKey,
} from "../../web/vault/crypto/secrets.ts"
import {
  ApiError,
  loginWithApiKey,
  loginWithAuthorizationCode,
  loginWithPassword,
  prelogin,
  prevalidateSso,
  refreshAccessToken,
  requestGithubOidcJwt,
  smMachineAuthOidc,
  smMachineAuthToken,
  smMachineListSecrets,
  smRequest,
  syncVault,
  type RawMachineAccount,
  type RawOidcTrust,
  type RawOverview,
  type RawProject,
  type RawSecret,
  type RawToken,
} from "./api.ts"
import { promptLine, promptSecret, readStdin } from "./prompt.ts"
import { runBrowserOidcLogin } from "./sso.ts"
import {
  clearSession,
  clearSessionKey,
  generateSessionKey,
  loadSession,
  readSessionKey,
  saveSession,
  saveSessionKey,
  sealMasterKey,
  unsealMasterKey,
  type StoredSession,
} from "./session.ts"

const DEFAULT_URL = "https://vault.thecomputerplumbers.com"
const GITHUB_ISSUER = "https://token.actions.githubusercontent.com"

interface ParsedArgs {
  positionals: string[]
  flags: Map<string, string[]>
  bools: Set<string>
}

const VALUE_FLAGS = new Set([
  "url",
  "email",
  "password",
  "sso",
  "client-id",
  "client-secret",
  "totp",
  "two-factor-provider",
  "org",
  "project",
  "note",
  "value-file",
  "base64-file",
  "name",
  "expires",
  "issuer",
  "audience",
  "subject",
  "claim",
  "github-repo",
  "github-ref",
  "github-workflow",
  "keys",
  "required",
  "oidc-token-file",
])

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string[]>()
  const bools = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg === "-h" || arg === "--help") {
      bools.add("help")
      continue
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=")
      if (eq !== -1) {
        const key = arg.slice(2, eq)
        const val = arg.slice(eq + 1)
        const list = flags.get(key) ?? []
        list.push(val)
        flags.set(key, list)
        continue
      }
      const key = arg.slice(2)
      if (VALUE_FLAGS.has(key)) {
        const next = argv[i + 1]
        if (next === undefined) throw new Error(`Missing value for --${key}`)
        const list = flags.get(key) ?? []
        list.push(next)
        flags.set(key, list)
        i++
      } else {
        bools.add(key)
      }
      continue
    }
    positionals.push(arg)
  }
  return { positionals, flags, bools }
}

const flag = (args: ParsedArgs, name: string) => {
  const list = args.flags.get(name)
  return list?.[list.length - 1]
}
const flagAll = (args: ParsedArgs, name: string) => args.flags.get(name) ?? []
const has = (args: ParsedArgs, name: string) => args.bools.has(name)

function parseExpires(raw: string | undefined): string | null {
  if (!raw || raw === "never") return null
  const match = /^(\d+)([dhm])$/i.exec(raw.trim())
  if (match) {
    const amount = Number(match[1])
    const unit = match[2]!.toLowerCase()
    const mult = unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : 60_000
    return new Date(Date.now() + amount * mult).toISOString()
  }
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed))
    throw new Error(
      `Invalid --expires value "${raw}" (use e.g. 90d, 24h, or ISO timestamp)`
    )
  return new Date(parsed).toISOString()
}

function parseDotenv(raw: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = []
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const line = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trim()
      : trimmed
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let val = line.slice(eq + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    out.push({ key, value: val })
  }
  return out
}

function parseClaims(entries: string[]): Record<string, string> | null {
  if (!entries.length) return null
  const out: Record<string, string> = {}
  for (const entry of entries) {
    const idx = entry.indexOf("=")
    if (idx <= 0)
      throw new Error(`--claim must be key=pattern (got "${entry}")`)
    const k = entry.slice(0, idx).trim()
    const v = entry.slice(idx + 1).trim()
    if (!k || !v)
      throw new Error(`--claim must be key=pattern (got "${entry}")`)
    out[k] = v
  }
  return out
}

function printOut(args: ParsedArgs, data: unknown, human: () => void) {
  if (has(args, "json")) {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n")
  } else {
    human()
  }
}

async function ensureFreshSession(
  session: StoredSession
): Promise<StoredSession> {
  if (Date.now() < session.accessExpiresAt - 60_000) return session
  if (!session.refreshToken) {
    throw new Error(
      "Access token expired and no refresh token is stored. Run `cw login` again."
    )
  }
  const refreshed = await refreshAccessToken(session.url, session.refreshToken)
  const updated: StoredSession = {
    ...session,
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token,
    accessExpiresAt: Date.now() + refreshed.expires_in * 1000,
  }
  saveSession(updated)
  return updated
}

async function requireUnlocked(args: ParsedArgs): Promise<{
  session: StoredSession
  orgId: string
  orgName: string
  orgKey: SymmetricKey
}> {
  let session = loadSession()
  if (!session) throw new Error("Not logged in. Run `cw login` first.")
  const sessionKey = readSessionKey()
  const sealedMasterKey = session.sealedMasterKey
  if (!sessionKey || !sealedMasterKey) {
    throw new Error(
      "Vault is locked. Run `cw unlock --persist` (or export CW_SESSION)."
    )
  }
  session = await ensureFreshSession(session)
  const masterKey = await unsealMasterKey(sealedMasterKey, sessionKey)
  const unlocked = await unlockAccount({
    masterKey,
    key: session.encUserKey,
    privateKey: session.encPrivateKey,
    organizations: session.organizations.map((org) => ({
      id: org.id,
      key: org.key,
    })),
  })

  const requestedOrg = flag(args, "org") ?? process.env.CW_ORG
  let org = requestedOrg
    ? session.organizations.find(
        (o) =>
          o.id.toLowerCase() === requestedOrg.toLowerCase() ||
          o.name.toLowerCase() === requestedOrg.toLowerCase()
      )
    : session.defaultOrgId
      ? session.organizations.find((o) => o.id === session.defaultOrgId)
      : session.organizations.length === 1
        ? session.organizations[0]
        : undefined

  if (!org) {
    if (!session.organizations.length)
      throw new Error("No organizations found on this Cloudwarden account.")
    throw new Error(
      `Multiple organizations found. Run \`cw org use <name|id>\` or pass --org. Available: ${session.organizations.map((o) => `${o.name} (${o.id})`).join(", ")}`
    )
  }
  const orgKey = unlocked.orgKeys.get(org.id)
  if (!orgKey) {
    throw new Error(
      `Could not unwrap organization key for ${org.name} (${org.id}).`
    )
  }
  return { session, orgId: org.id, orgName: org.name, orgKey }
}

interface DecryptedProject {
  id: string
  name: string
  creationDate: string
  revisionDate: string
}

interface DecryptedSecret {
  id: string
  projectId: string
  key: string
  value: string
  note: string | null
  creationDate: string
  revisionDate: string
}

interface DecryptedMachine {
  id: string
  name: string
  access: { projectId: string; write: boolean }[]
  tokens: {
    id: string
    name: string
    expiresAt: string | null
    lastUsedDate: string | null
    creationDate: string
  }[]
  oidcTrusts: {
    id: string
    name: string
    issuer: string
    audience: string
    subjectPattern: string
    claims: Record<string, string> | null
    expiresAt: string | null
    lastUsedDate: string | null
    creationDate: string
  }[]
}

async function loadDecryptedOverview(
  session: StoredSession,
  orgId: string,
  orgKey: SymmetricKey
): Promise<{
  projects: DecryptedProject[]
  secrets: DecryptedSecret[]
  machines: DecryptedMachine[]
}> {
  const raw = await smRequest<RawOverview>(
    session.url,
    session.accessToken,
    `orgs/${orgId}`
  )
  const projects = await Promise.all(
    raw.projects.map(async (p) => ({
      id: p.id,
      name: (await decryptOptional(p.name, orgKey).catch(() => null)) ?? p.id,
      creationDate: p.creationDate,
      revisionDate: p.revisionDate,
    }))
  )
  const secrets = await Promise.all(
    raw.secrets.map(async (s) => ({
      id: s.id,
      projectId: s.projectId,
      key: await decryptString(s.key, orgKey),
      value: await decryptString(s.value, orgKey),
      note: await decryptOptional(s.note, orgKey),
      creationDate: s.creationDate,
      revisionDate: s.revisionDate,
    }))
  )
  const machines = await Promise.all(
    raw.machineAccounts.map(async (m) => ({
      id: m.id,
      name: (await decryptOptional(m.name, orgKey).catch(() => null)) ?? m.id,
      access: m.access,
      tokens: await Promise.all(
        m.tokens.map(async (t) => ({
          ...t,
          name:
            (await decryptOptional(t.name, orgKey).catch(() => null)) ?? t.id,
        }))
      ),
      oidcTrusts: await Promise.all(
        (m.oidcTrusts ?? []).map(async (o) => ({
          ...o,
          name:
            (await decryptOptional(o.name, orgKey).catch(() => null)) ?? o.id,
        }))
      ),
    }))
  )
  return {
    projects: projects.sort((a, b) => a.name.localeCompare(b.name)),
    secrets: secrets.sort((a, b) => a.key.localeCompare(b.key)),
    machines: machines.sort((a, b) => a.name.localeCompare(b.name)),
  }
}

function resolveNamed<T extends { id: string; name: string }>(
  items: T[],
  ref: string,
  kind: string
): T {
  const byId = items.find((i) => i.id.toLowerCase() === ref.toLowerCase())
  if (byId) return byId
  const byName = items.filter((i) => i.name.toLowerCase() === ref.toLowerCase())
  if (byName.length === 1) return byName[0]!
  if (byName.length > 1)
    throw new Error(
      `Multiple ${kind}s named "${ref}"; specify its UUID instead.`
    )
  throw new Error(`${kind} not found: "${ref}"`)
}

async function cmdLogin(args: ParsedArgs) {
  const url = (
    flag(args, "url") ??
    process.env.CW_URL ??
    process.env.CLOUDWARDEN_URL ??
    DEFAULT_URL
  ).replace(/\/+$/, "")
  const deviceId = loadSession()?.deviceId ?? crypto.randomUUID()
  const ssoIdentifier = flag(args, "sso") ?? process.env.CW_SSO_IDENTIFIER
  const useApiKey =
    has(args, "apikey") ||
    Boolean(flag(args, "client-id") || process.env.CW_CLIENT_ID)

  let loginRes
  let email: string
  let password: string
  let kdf

  if (ssoIdentifier) {
    const ssoToken = await prevalidateSso(url, ssoIdentifier)
    const callback = await runBrowserOidcLogin({
      baseUrl: url,
      identifier: ssoIdentifier,
      ssoToken,
      noBrowser: has(args, "no-browser"),
    })
    let totp = flag(args, "totp")
    const twoFactorProvider = flag(args, "two-factor-provider")
      ? Number(flag(args, "two-factor-provider"))
      : 0
    try {
      loginRes = await loginWithAuthorizationCode(url, {
        code: callback.code,
        codeVerifier: callback.verifier,
        redirectUri: callback.redirectUri,
        deviceId,
        totp,
        twoFactorProvider,
      })
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.body &&
        typeof error.body === "object" &&
        "TwoFactorProviders" in error.body &&
        !totp
      ) {
        totp = await promptLine("Two-factor code: ")
        loginRes = await loginWithAuthorizationCode(url, {
          code: callback.code,
          codeVerifier: callback.verifier,
          redirectUri: callback.redirectUri,
          deviceId,
          totp,
          twoFactorProvider,
        })
      } else {
        throw error
      }
    }
    const sync = await syncVault(url, loginRes.access_token)
    email = normalizeEmail(sync.profile.email)
    kdf = await prelogin(url, email)
    password =
      flag(args, "password") ??
      process.env.CW_PASSWORD ??
      (has(args, "password-stdin")
        ? (await readStdin()).replace(/\r?\n$/, "")
        : await promptSecret(`Master password to unlock ${email}: `))
  } else if (useApiKey) {
    const clientId =
      flag(args, "client-id") ??
      process.env.CW_CLIENT_ID ??
      (await promptLine("Client ID (user.<uuid>): "))
    const clientSecret =
      flag(args, "client-secret") ??
      process.env.CW_CLIENT_SECRET ??
      (await promptSecret("Client Secret: "))
    loginRes = await loginWithApiKey(url, { clientId, clientSecret, deviceId })
    const sync = await syncVault(url, loginRes.access_token)
    email = normalizeEmail(sync.profile.email)
    kdf = await prelogin(url, email)
    password =
      flag(args, "password") ??
      process.env.CW_PASSWORD ??
      (has(args, "password-stdin")
        ? (await readStdin()).replace(/\r?\n$/, "")
        : await promptSecret(`Master password for ${email}: `))
  } else {
    email = normalizeEmail(
      flag(args, "email") ??
        process.env.CW_EMAIL ??
        (await promptLine("Email: "))
    )
    if (!email) throw new Error("Email is required")
    password =
      flag(args, "password") ??
      process.env.CW_PASSWORD ??
      (has(args, "password-stdin")
        ? (await readStdin()).replace(/\r?\n$/, "")
        : await promptSecret(`Master password for ${email}: `))
    if (!password) throw new Error("Master password is required")
    kdf = await prelogin(url, email)
    const masterKey = await makeMasterKey(password, email, kdf)
    const passwordHash = await hashMasterPassword(masterKey, password)
    let totp = flag(args, "totp")
    const twoFactorProvider = flag(args, "two-factor-provider")
      ? Number(flag(args, "two-factor-provider"))
      : 0
    try {
      loginRes = await loginWithPassword(url, {
        email,
        passwordHash,
        deviceId,
        totp,
        twoFactorProvider,
      })
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.body &&
        typeof error.body === "object" &&
        "TwoFactorProviders" in error.body &&
        !totp
      ) {
        totp = await promptLine("Two-factor code: ")
        loginRes = await loginWithPassword(url, {
          email,
          passwordHash,
          deviceId,
          totp,
          twoFactorProvider,
        })
      } else {
        throw error
      }
    }
  }

  const masterKey = await makeMasterKey(password, email, kdf)
  const sync = await syncVault(url, loginRes.access_token)
  // Verify master password unwraps userKey right away before persisting.
  await unlockAccount({
    masterKey,
    key: loginRes.Key || sync.profile.key,
    privateKey: loginRes.PrivateKey ?? sync.profile.privateKey,
    organizations: sync.profile.organizations.map((o) => ({
      id: o.id,
      key: o.key,
    })),
  })

  const sessionKey = generateSessionKey()
  const sealedMasterKey = await sealMasterKey(masterKey, sessionKey)
  const orgs = sync.profile.organizations.map((o) => ({
    id: o.id,
    name: o.name,
    role: o.type,
    key: o.key,
  }))
  const defaultOrgId = orgs.length === 1 ? orgs[0]!.id : null
  saveSession({
    url,
    email,
    deviceId,
    accessToken: loginRes.access_token,
    refreshToken: loginRes.refresh_token ?? null,
    accessExpiresAt: Date.now() + (loginRes.expires_in || 3600) * 1000,
    encUserKey: loginRes.Key || sync.profile.key,
    encPrivateKey: loginRes.PrivateKey ?? sync.profile.privateKey,
    kdf,
    defaultOrgId,
    organizations: orgs,
    sealedMasterKey,
  })

  if (has(args, "persist")) {
    saveSessionKey(sessionKey)
  } else {
    clearSessionKey()
  }

  printOut(
    args,
    {
      url,
      email,
      persisted: has(args, "persist"),
      organizations: orgs.map((o) => ({ id: o.id, name: o.name })),
      defaultOrgId,
      ...(has(args, "persist") ? {} : { sessionKey }),
    },
    () => {
      console.log(`Logged in to ${url} as ${email}`)
      if (orgs.length) {
        console.log(
          `Organizations: ${orgs.map((o) => `${o.name} (${o.id})`).join(", ")}`
        )
      }
      if (has(args, "persist")) {
        console.log(
          "Session key saved (0600) — you won't need to sign in again until refresh expires."
        )
      } else {
        console.log(`export CW_SESSION="${sessionKey}"`)
      }
    }
  )
}

async function cmdUnlock(args: ParsedArgs) {
  const session = loadSession()
  if (!session) throw new Error("Not logged in. Run `cw login` first.")
  const password =
    flag(args, "password") ??
    process.env.CW_PASSWORD ??
    (has(args, "password-stdin")
      ? (await readStdin()).replace(/\r?\n$/, "")
      : await promptSecret(`Master password for ${session.email}: `))
  const masterKey = await makeMasterKey(password, session.email, session.kdf)
  await unlockAccount({
    masterKey,
    key: session.encUserKey,
    privateKey: session.encPrivateKey,
    organizations: session.organizations.map((o) => ({ id: o.id, key: o.key })),
  })
  const sessionKey = generateSessionKey()
  const sealedMasterKey = await sealMasterKey(masterKey, sessionKey)
  saveSession({ ...session, sealedMasterKey })
  if (has(args, "persist")) {
    saveSessionKey(sessionKey)
    if (has(args, "json")) console.log(JSON.stringify({ unlocked: true }))
    else console.log("Vault unlocked and session persisted (0600).")
  } else {
    if (has(args, "raw")) {
      process.stdout.write(sessionKey + "\n")
    } else if (has(args, "json")) {
      console.log(JSON.stringify({ unlocked: true, sessionKey }))
    } else {
      console.log(`export CW_SESSION="${sessionKey}"`)
    }
  }
}

async function cmdStatus(args: ParsedArgs) {
  const session = loadSession()
  if (!session) {
    printOut(args, { status: "unauthenticated" }, () =>
      console.log("Status: unauthenticated (run `cw login --persist`)")
    )
    return
  }
  const unlocked = Boolean(readSessionKey() && session.sealedMasterKey)
  const payload = {
    status: unlocked ? "unlocked" : "locked",
    url: session.url,
    email: session.email,
    defaultOrgId: session.defaultOrgId,
    organizations: session.organizations.map((o) => ({
      id: o.id,
      name: o.name,
    })),
  }
  printOut(args, payload, () => {
    console.log(`Status: ${payload.status}`)
    console.log(`URL: ${session.url}`)
    console.log(`Email: ${session.email}`)
    console.log(
      `Organizations: ${session.organizations.map((o) => `${o.name} (${o.id})${o.id === session.defaultOrgId ? " *" : ""}`).join(", ") || "(none)"}`
    )
  })
}

async function cmdOrg(args: ParsedArgs) {
  const sub = args.positionals[1] ?? "list"
  const session = loadSession()
  if (!session) throw new Error("Not logged in. Run `cw login` first.")
  if (sub === "list") {
    const orgs = session.organizations.map((o) => ({
      id: o.id,
      name: o.name,
      default: o.id === session.defaultOrgId,
    }))
    printOut(args, orgs, () => {
      for (const o of orgs) {
        console.log(`${o.default ? "*" : " "} ${o.name}\t${o.id}`)
      }
    })
    return
  }
  if (sub === "use") {
    const target = args.positionals[2]
    if (!target) throw new Error("Usage: cw org use <orgId|name>")
    const org = resolveNamed(session.organizations, target, "organization")
    saveSession({ ...session, defaultOrgId: org.id })
    printOut(args, { defaultOrgId: org.id, name: org.name }, () =>
      console.log(`Default organization set to ${org.name} (${org.id})`)
    )
    return
  }
  throw new Error(`Unknown org subcommand: ${sub}`)
}

async function cmdSm(args: ParsedArgs) {
  const resource = args.positionals[1]
  const action = args.positionals[2]
  if (!resource)
    throw new Error("Usage: cw sm <projects|secrets|machines|tokens|oidc> ...")

  const { session, orgId, orgKey } = await requireUnlocked(args)
  const base = `orgs/${orgId}`

  if (resource === "projects") {
    if (action === "list" || !action) {
      const { projects, secrets } = await loadDecryptedOverview(
        session,
        orgId,
        orgKey
      )
      const list = projects.map((p) => ({
        ...p,
        secretCount: secrets.filter((s) => s.projectId === p.id).length,
      }))
      printOut(args, list, () => {
        if (!list.length) return console.log("(no projects)")
        for (const p of list) {
          console.log(`${p.name}\t${p.id}\t(${p.secretCount} secrets)`)
        }
      })
      return
    }
    if (action === "create") {
      const name = args.positionals[3]
      if (!name) throw new Error("Usage: cw sm projects create <name>")
      const id = crypto.randomUUID()
      const raw = await smRequest<RawProject>(
        session.url,
        session.accessToken,
        `${base}/projects`,
        "POST",
        { id, name: await encryptString(name, orgKey) }
      )
      printOut(args, { id: raw.id, name }, () =>
        console.log(`Created project ${name} (${raw.id})`)
      )
      return
    }
    if (action === "rename") {
      const ref = args.positionals[3]
      const newName = args.positionals[4]
      if (!ref || !newName)
        throw new Error("Usage: cw sm projects rename <project> <newName>")
      const { projects } = await loadDecryptedOverview(session, orgId, orgKey)
      const proj = resolveNamed(projects, ref, "project")
      await smRequest<RawProject>(
        session.url,
        session.accessToken,
        `${base}/projects/${proj.id}`,
        "PUT",
        { name: await encryptString(newName, orgKey) }
      )
      printOut(args, { id: proj.id, name: newName }, () =>
        console.log(`Renamed project ${proj.name} -> ${newName} (${proj.id})`)
      )
      return
    }
    if (action === "delete") {
      const ref = args.positionals[3]
      if (!ref) throw new Error("Usage: cw sm projects delete <project>")
      const { projects } = await loadDecryptedOverview(session, orgId, orgKey)
      const proj = resolveNamed(projects, ref, "project")
      await smRequest<null>(
        session.url,
        session.accessToken,
        `${base}/projects/${proj.id}`,
        "DELETE"
      )
      printOut(args, { deleted: proj.id }, () =>
        console.log(`Deleted project ${proj.name} (${proj.id})`)
      )
      return
    }
    throw new Error(`Unknown projects action: ${action}`)
  }

  if (resource === "secrets") {
    if (action === "list" || !action) {
      const { projects, secrets } = await loadDecryptedOverview(
        session,
        orgId,
        orgKey
      )
      const projFilter = flag(args, "project")
      const proj = projFilter
        ? resolveNamed(projects, projFilter, "project")
        : null
      const filtered = proj
        ? secrets.filter((s) => s.projectId === proj.id)
        : secrets
      const showValues = has(args, "values")
      const projName = new Map(projects.map((p) => [p.id, p.name]))
      const rows = filtered.map((s) => ({
        id: s.id,
        projectId: s.projectId,
        project: projName.get(s.projectId) ?? s.projectId,
        key: s.key,
        ...(showValues ? { value: s.value } : {}),
        note: s.note,
      }))
      printOut(args, rows, () => {
        if (!rows.length) return console.log("(no secrets)")
        for (const r of rows) {
          console.log(
            showValues
              ? `${r.project}\t${r.key}=${r.value}`
              : `${r.project}\t${r.key}\t(${r.id})`
          )
        }
      })
      return
    }
    if (action === "get") {
      const key = args.positionals[3]
      if (!key) throw new Error("Usage: cw sm secrets get <key> [--project P]")
      const { projects, secrets } = await loadDecryptedOverview(
        session,
        orgId,
        orgKey
      )
      const projFilter = flag(args, "project")
      const proj = projFilter
        ? resolveNamed(projects, projFilter, "project")
        : null
      const matches = secrets.filter(
        (s) =>
          (s.key === key || s.id === key) && (!proj || s.projectId === proj.id)
      )
      if (!matches.length) throw new Error(`Secret not found: "${key}"`)
      if (matches.length > 1)
        throw new Error(
          `Multiple secrets named "${key}" across projects; pass --project.`
        )
      const found = matches[0]!
      printOut(args, found, () => process.stdout.write(found.value + "\n"))
      return
    }
    if (action === "set") {
      const key = args.positionals[3]
      if (!key)
        throw new Error(
          "Usage: cw sm secrets set <key> [<value>] --project <P> [--value-file PATH | --base64-file PATH | --stdin]"
        )
      const projRef = flag(args, "project")
      if (!projRef) throw new Error("--project <id|name> is required")
      let value: string
      const base64File = flag(args, "base64-file")
      const valueFile = flag(args, "value-file")
      if (base64File) {
        value = readFileSync(base64File).toString("base64")
      } else if (valueFile) {
        value = readFileSync(valueFile, "utf8").replace(/\r?\n$/, "")
      } else if (has(args, "stdin")) {
        value = (await readStdin()).replace(/\r?\n$/, "")
      } else if (args.positionals[4] !== undefined) {
        value = args.positionals[4]
      } else {
        throw new Error(
          "Provide <value>, --value-file <path>, --base64-file <path>, or --stdin"
        )
      }
      const note = flag(args, "note") ?? null
      const { projects, secrets } = await loadDecryptedOverview(
        session,
        orgId,
        orgKey
      )
      const proj = resolveNamed(projects, projRef, "project")
      const existing = secrets.find(
        (s) => s.projectId === proj.id && s.key === key
      )
      const encBody = {
        projectId: proj.id,
        key: await encryptString(key, orgKey),
        value: await encryptString(value, orgKey),
        note: await encryptOptional(note, orgKey),
      }
      const raw = existing
        ? await smRequest<RawSecret>(
            session.url,
            session.accessToken,
            `${base}/secrets/${existing.id}`,
            "PUT",
            encBody
          )
        : await smRequest<RawSecret>(
            session.url,
            session.accessToken,
            `${base}/secrets`,
            "POST",
            { id: crypto.randomUUID(), ...encBody }
          )
      printOut(
        args,
        {
          id: raw.id,
          projectId: proj.id,
          project: proj.name,
          key,
          updated: Boolean(existing),
        },
        () =>
          console.log(
            `${existing ? "Updated" : "Created"} secret ${key} in ${proj.name} (${raw.id})`
          )
      )
      return
    }
    if (action === "delete") {
      const key = args.positionals[3]
      if (!key)
        throw new Error("Usage: cw sm secrets delete <key|id> [--project P]")
      const { projects, secrets } = await loadDecryptedOverview(
        session,
        orgId,
        orgKey
      )
      const projFilter = flag(args, "project")
      const proj = projFilter
        ? resolveNamed(projects, projFilter, "project")
        : null
      const matches = secrets.filter(
        (s) =>
          (s.key === key || s.id === key) && (!proj || s.projectId === proj.id)
      )
      if (!matches.length) throw new Error(`Secret not found: "${key}"`)
      if (matches.length > 1)
        throw new Error(
          `Multiple secrets named "${key}" across projects; pass --project.`
        )
      const target = matches[0]!
      await smRequest<null>(
        session.url,
        session.accessToken,
        `${base}/secrets/${target.id}`,
        "DELETE"
      )
      printOut(args, { deleted: target.id, key: target.key }, () =>
        console.log(`Deleted secret ${target.key} (${target.id})`)
      )
      return
    }
    if (action === "import") {
      const filePath = args.positionals[3]
      const projRef = flag(args, "project")
      if (!filePath || !projRef)
        throw new Error(
          "Usage: cw sm secrets import <dotenv-file> --project <P>"
        )
      const entries = parseDotenv(readFileSync(filePath, "utf8"))
      if (!entries.length) throw new Error(`No secrets found in ${filePath}`)
      const { projects, secrets } = await loadDecryptedOverview(
        session,
        orgId,
        orgKey
      )
      const proj = resolveNamed(projects, projRef, "project")
      const existingByKey = new Map(
        secrets
          .filter((s) => s.projectId === proj.id)
          .map((s) => [s.key, s] as const)
      )
      const results: Array<{ key: string; updated: boolean }> = []
      for (const { key, value } of entries) {
        const existing = existingByKey.get(key)
        const encBody = {
          projectId: proj.id,
          key: await encryptString(key, orgKey),
          value: await encryptString(value, orgKey),
          note: null,
        }
        if (existing) {
          await smRequest<RawSecret>(
            session.url,
            session.accessToken,
            `${base}/secrets/${existing.id}`,
            "PUT",
            encBody
          )
        } else {
          await smRequest<RawSecret>(
            session.url,
            session.accessToken,
            `${base}/secrets`,
            "POST",
            { id: crypto.randomUUID(), ...encBody }
          )
        }
        results.push({ key, updated: Boolean(existing) })
      }
      printOut(args, { project: proj.name, imported: results }, () =>
        console.log(
          `Imported ${results.length} secret(s) into ${proj.name}: ${results.map((r) => r.key).join(", ")}`
        )
      )
      return
    }
    throw new Error(`Unknown secrets action: ${action}`)
  }

  if (resource === "machines") {
    if (action === "list" || !action) {
      const { projects, machines } = await loadDecryptedOverview(
        session,
        orgId,
        orgKey
      )
      const projName = new Map(projects.map((p) => [p.id, p.name]))
      printOut(args, machines, () => {
        if (!machines.length) return console.log("(no machine accounts)")
        for (const m of machines) {
          const grants = m.access
            .map(
              (g) =>
                `${projName.get(g.projectId) ?? g.projectId}:${g.write ? "rw" : "r"}`
            )
            .join(", ")
          console.log(
            `${m.name}\t${m.id}\tgrants=[${grants}]\ttokens=${m.tokens.length}\toidc=${m.oidcTrusts.length}`
          )
        }
      })
      return
    }
    if (action === "create") {
      const name = args.positionals[3]
      if (!name) throw new Error("Usage: cw sm machines create <name>")
      const id = crypto.randomUUID()
      const raw = await smRequest<RawMachineAccount>(
        session.url,
        session.accessToken,
        `${base}/machine-accounts`,
        "POST",
        { id, name: await encryptString(name, orgKey) }
      )
      printOut(args, { id: raw.id, name }, () =>
        console.log(`Created machine account ${name} (${raw.id})`)
      )
      return
    }
    if (action === "rename") {
      const ref = args.positionals[3]
      const newName = args.positionals[4]
      if (!ref || !newName)
        throw new Error("Usage: cw sm machines rename <machine> <newName>")
      const { machines } = await loadDecryptedOverview(session, orgId, orgKey)
      const m = resolveNamed(machines, ref, "machine account")
      await smRequest<RawMachineAccount>(
        session.url,
        session.accessToken,
        `${base}/machine-accounts/${m.id}`,
        "PUT",
        { name: await encryptString(newName, orgKey) }
      )
      printOut(args, { id: m.id, name: newName }, () =>
        console.log(`Renamed machine account ${m.name} -> ${newName} (${m.id})`)
      )
      return
    }
    if (action === "delete") {
      const ref = args.positionals[3]
      if (!ref) throw new Error("Usage: cw sm machines delete <machine>")
      const { machines } = await loadDecryptedOverview(session, orgId, orgKey)
      const m = resolveNamed(machines, ref, "machine account")
      await smRequest<null>(
        session.url,
        session.accessToken,
        `${base}/machine-accounts/${m.id}`,
        "DELETE"
      )
      printOut(args, { deleted: m.id }, () =>
        console.log(`Deleted machine account ${m.name} (${m.id})`)
      )
      return
    }
    if (action === "grant" || action === "ungrant") {
      const ref = args.positionals[3]
      const projRef = flag(args, "project")
      if (!ref || !projRef)
        throw new Error(
          `Usage: cw sm machines ${action} <machine> --project <P>${action === "grant" ? " [--write]" : ""}`
        )
      const { projects, machines } = await loadDecryptedOverview(
        session,
        orgId,
        orgKey
      )
      const m = resolveNamed(machines, ref, "machine account")
      const proj = resolveNamed(projects, projRef, "project")
      const next = m.access.filter((g) => g.projectId !== proj.id)
      if (action === "grant") {
        next.push({ projectId: proj.id, write: has(args, "write") })
      }
      await smRequest<RawMachineAccount>(
        session.url,
        session.accessToken,
        `${base}/machine-accounts/${m.id}/access`,
        "PUT",
        { grants: next }
      )
      printOut(
        args,
        { machineId: m.id, projectId: proj.id, grants: next },
        () =>
          console.log(
            action === "grant"
              ? `Granted ${m.name} ${has(args, "write") ? "read+write" : "read"} on ${proj.name}`
              : `Removed ${m.name} access to ${proj.name}`
          )
      )
      return
    }
    throw new Error(`Unknown machines action: ${action}`)
  }

  if (resource === "tokens") {
    const machineRef = args.positionals[3]
    if (!machineRef)
      throw new Error("Usage: cw sm tokens <create|revoke> <machine> ...")
    const { machines } = await loadDecryptedOverview(session, orgId, orgKey)
    const m = resolveNamed(machines, machineRef, "machine account")
    if (action === "create") {
      const name = flag(args, "name") ?? `cli-${Date.now()}`
      const expiresAt = parseExpires(flag(args, "expires"))
      const created = await createAccessToken(orgId, orgKey)
      await smRequest<RawToken>(
        session.url,
        session.accessToken,
        `${base}/machine-accounts/${m.id}/tokens`,
        "POST",
        {
          ...created.request,
          name: await encryptString(name, orgKey),
          expiresAt,
        }
      )
      printOut(
        args,
        { id: created.request.id, name, expiresAt, token: created.token },
        () => {
          console.log(`Created access token "${name}" (${created.request.id})`)
          console.log(created.token)
        }
      )
      return
    }
    if (action === "revoke") {
      const tokenId = args.positionals[4]
      if (!tokenId)
        throw new Error("Usage: cw sm tokens revoke <machine> <tokenId>")
      await smRequest<null>(
        session.url,
        session.accessToken,
        `${base}/machine-accounts/${m.id}/tokens/${tokenId}`,
        "DELETE"
      )
      printOut(args, { revoked: tokenId }, () =>
        console.log(`Revoked access token ${tokenId}`)
      )
      return
    }
    throw new Error(`Unknown tokens action: ${action}`)
  }

  if (resource === "oidc") {
    const machineRef = args.positionals[3]
    if (!machineRef)
      throw new Error("Usage: cw sm oidc <list|create|revoke> <machine> ...")
    const { machines } = await loadDecryptedOverview(session, orgId, orgKey)
    const m = resolveNamed(machines, machineRef, "machine account")
    if (action === "list") {
      printOut(args, m.oidcTrusts, () => {
        if (!m.oidcTrusts.length) return console.log("(no OIDC trusts)")
        for (const t of m.oidcTrusts) {
          console.log(
            `${t.name}\t${t.id}\tissuer=${t.issuer}\taud=${t.audience}\tsub=${t.subjectPattern}`
          )
        }
      })
      return
    }
    if (action === "create") {
      const ghRepo = flag(args, "github-repo")
      const ghRef = flag(args, "github-ref")
      const ghWorkflow = flag(args, "github-workflow")
      const issuer = (
        flag(args, "issuer") ?? (ghRepo ? GITHUB_ISSUER : "")
      ).replace(/\/+$/, "")
      const audience = flag(args, "audience") ?? session.url
      const subjectPattern =
        flag(args, "subject") ??
        (ghRepo
          ? ghRef
            ? `repo:${ghRepo}:ref:${ghRef}`
            : `repo:${ghRepo}:*`
          : "")
      if (!issuer || !subjectPattern) {
        throw new Error(
          "Provide --github-repo <owner/repo> (with optional --github-ref / --github-workflow) OR --issuer <url> --subject <pattern>"
        )
      }
      const claimEntries = [...flagAll(args, "claim")]
      if (ghRepo && ghWorkflow) {
        const cleanWf = ghWorkflow.replace(/^\/+/, "")
        claimEntries.push(`job_workflow_ref=${ghRepo}/${cleanWf}@*`)
      }
      const claims = parseClaims(claimEntries)
      const name = flag(args, "name") ?? (ghRepo ? `GitHub ${ghRepo}` : "OIDC")
      const expiresAt = parseExpires(flag(args, "expires"))
      const created = await createOidcKey(orgId, orgKey)
      const saved = await smRequest<RawOidcTrust>(
        session.url,
        session.accessToken,
        `${base}/machine-accounts/${m.id}/oidc-trusts`,
        "POST",
        {
          ...created.request,
          name: await encryptString(name, orgKey),
          issuer,
          audience,
          subjectPattern,
          claims,
          expiresAt,
        }
      )
      printOut(
        args,
        {
          id: saved.id,
          name,
          issuer: saved.issuer,
          audience: saved.audience,
          subjectPattern: saved.subjectPattern,
          claims: saved.claims,
          expiresAt: saved.expiresAt,
          oidcKey: created.key,
        },
        () => {
          console.log(`Created OIDC trust "${name}" (${saved.id})`)
          console.log(`Issuer:   ${saved.issuer}`)
          console.log(`Audience: ${saved.audience}`)
          console.log(`Subject:  ${saved.subjectPattern}`)
          if (saved.claims) {
            console.log(`Claims:   ${JSON.stringify(saved.claims)}`)
          }
          console.log(`CLOUDWARDEN_OIDC_KEY=${created.key}`)
        }
      )
      return
    }
    if (action === "revoke") {
      const trustId = args.positionals[4]
      if (!trustId)
        throw new Error("Usage: cw sm oidc revoke <machine> <trustId>")
      await smRequest<null>(
        session.url,
        session.accessToken,
        `${base}/machine-accounts/${m.id}/oidc-trusts/${trustId}`,
        "DELETE"
      )
      printOut(args, { revoked: trustId }, () =>
        console.log(`Revoked OIDC trust ${trustId}`)
      )
      return
    }
    throw new Error(`Unknown oidc action: ${action}`)
  }

  throw new Error(`Unknown sm resource: ${resource}`)
}

async function cmdMount(args: ParsedArgs) {
  const url = (
    flag(args, "url") ??
    process.env.CLOUDWARDEN_URL ??
    process.env.CW_URL ??
    DEFAULT_URL
  ).replace(/\/+$/, "")
  const projectId =
    flag(args, "project") ?? process.env.CLOUDWARDEN_SM_PROJECT_ID
  const wantedKeys = (flag(args, "keys") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const requiredKeys = (flag(args, "required") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const writeGithubEnv = has(args, "github-env")

  const oidcKey = process.env.CLOUDWARDEN_OIDC_KEY?.trim()
  const staticToken = (
    process.env.CLOUDWARDEN_SM_TOKEN ??
    process.env.CLOUDWARDEN_ACCESS_TOKEN ??
    ""
  ).trim()

  let auth
  let keyMaterial: Uint8Array
  let mode: "oidc" | "token"

  if (oidcKey) {
    mode = "oidc"
    const parsed = parseOidcKey(oidcKey)
    keyMaterial = parsed.keyMaterial
    let jwt = process.env.CLOUDWARDEN_OIDC_TOKEN?.trim() ?? ""
    const tokenFile =
      flag(args, "oidc-token-file") ?? process.env.CLOUDWARDEN_OIDC_TOKEN_FILE
    if (!jwt && tokenFile) jwt = readFileSync(tokenFile, "utf8").trim()
    if (!jwt) {
      const reqUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? ""
      const reqToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? ""
      if (!reqUrl || !reqToken) {
        throw new Error(
          "CLOUDWARDEN_OIDC_KEY is set, but no OIDC JWT source is available (enable `permissions: id-token: write` in GitHub Actions or pass --oidc-token-file)."
        )
      }
      const audience =
        flag(args, "audience") ?? process.env.CLOUDWARDEN_OIDC_AUDIENCE ?? url
      jwt = await requestGithubOidcJwt(reqUrl, reqToken, audience)
    }
    auth = await smMachineAuthOidc(url, parsed.trustId, jwt)
  } else if (staticToken) {
    mode = "token"
    const parsed = parseAccessToken(staticToken)
    keyMaterial = parsed.keyMaterial
    auth = await smMachineAuthToken(url, parsed.tokenId, parsed.clientSecret)
  } else {
    throw new Error(
      "Set CLOUDWARDEN_OIDC_KEY (cwk1) or CLOUDWARDEN_SM_TOKEN (cw1)."
    )
  }

  const opened = await openPayload(auth.encryptedPayload, keyMaterial)
  if (opened.organizationId !== auth.organizationId) {
    throw new Error("Organization mismatch in Cloudwarden auth payload")
  }
  const list = await smMachineListSecrets(url, auth.accessToken, projectId)
  const wanted = wantedKeys.length ? new Set(wantedKeys) : null
  const selected: Record<string, string> = {}
  for (const item of list.data) {
    const key = await decryptString(item.key, opened.organizationKey)
    if (wanted && !wanted.has(key)) continue
    if (key in selected) {
      throw new Error(
        `Duplicate secret key "${key}" across projects; pass --project to narrow.`
      )
    }
    selected[key] = await decryptString(item.value, opened.organizationKey)
  }
  const missing = requiredKeys.filter((k) => !selected[k])
  if (missing.length) {
    throw new Error(`Missing required secrets: ${missing.join(", ")}`)
  }

  if (writeGithubEnv) {
    const envFile = process.env.GITHUB_ENV
    if (!envFile) throw new Error("GITHUB_ENV is not set")
    for (const val of Object.values(selected)) {
      for (const line of val.split(/\r?\n/)) {
        if (line) process.stdout.write(`::add-mask::${line}\n`)
      }
    }
    const chunks: string[] = []
    for (const [k, v] of Object.entries(selected)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
        throw new Error(`Invalid environment variable name "${k}"`)
      let tag = `__CW_EOF_${nodeRandomBytes(12).toString("hex")}__`
      while (v.includes(tag)) {
        tag = `__CW_EOF_${nodeRandomBytes(12).toString("hex")}__`
      }
      chunks.push(`${k}<<${tag}\n${v}\n${tag}\n`)
    }
    appendFileSync(envFile, chunks.join(""))
    console.log(
      `Mounted ${Object.keys(selected).length} secret(s) from Cloudwarden (${mode}): ${Object.keys(selected).sort().join(", ")}`
    )
    return
  }

  if (has(args, "json")) {
    process.stdout.write(JSON.stringify(selected, null, 2) + "\n")
    return
  }
  for (const [k, v] of Object.entries(selected)) {
    const escaped = v.replaceAll("'", "'\"'\"'")
    process.stdout.write(`export ${k}='${escaped}'\n`)
  }
}

async function cmdRun(args: ParsedArgs) {
  const cmdParts = args.positionals.slice(1)
  if (!cmdParts.length) {
    throw new Error("Usage: cw run [--project P] -- <command> [args...]")
  }
  const projRef = flag(args, "project") ?? process.env.CLOUDWARDEN_SM_PROJECT_ID
  const secretsMap: Record<string, string> = {}

  if (
    process.env.CLOUDWARDEN_OIDC_KEY?.trim() ||
    process.env.CLOUDWARDEN_SM_TOKEN?.trim() ||
    process.env.CLOUDWARDEN_ACCESS_TOKEN?.trim()
  ) {
    const url = (
      flag(args, "url") ??
      process.env.CLOUDWARDEN_URL ??
      process.env.CW_URL ??
      DEFAULT_URL
    ).replace(/\/+$/, "")
    const oidcKey = process.env.CLOUDWARDEN_OIDC_KEY?.trim()
    const staticToken = (
      process.env.CLOUDWARDEN_SM_TOKEN ??
      process.env.CLOUDWARDEN_ACCESS_TOKEN ??
      ""
    ).trim()
    let auth
    let keyMaterial: Uint8Array
    if (oidcKey) {
      const parsed = parseOidcKey(oidcKey)
      keyMaterial = parsed.keyMaterial
      let jwt = process.env.CLOUDWARDEN_OIDC_TOKEN?.trim() ?? ""
      const tokenFile =
        flag(args, "oidc-token-file") ?? process.env.CLOUDWARDEN_OIDC_TOKEN_FILE
      if (!jwt && tokenFile) jwt = readFileSync(tokenFile, "utf8").trim()
      if (!jwt) {
        const reqUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? ""
        const reqToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? ""
        if (!reqUrl || !reqToken)
          throw new Error("No OIDC JWT source available for cw run")
        const audience =
          flag(args, "audience") ?? process.env.CLOUDWARDEN_OIDC_AUDIENCE ?? url
        jwt = await requestGithubOidcJwt(reqUrl, reqToken, audience)
      }
      auth = await smMachineAuthOidc(url, parsed.trustId, jwt)
    } else {
      const parsed = parseAccessToken(staticToken)
      keyMaterial = parsed.keyMaterial
      auth = await smMachineAuthToken(url, parsed.tokenId, parsed.clientSecret)
    }
    const opened = await openPayload(auth.encryptedPayload, keyMaterial)
    const list = await smMachineListSecrets(url, auth.accessToken, projRef)
    for (const item of list.data) {
      const k = await decryptString(item.key, opened.organizationKey)
      secretsMap[k] = await decryptString(item.value, opened.organizationKey)
    }
  } else {
    if (!projRef) {
      throw new Error(
        "Pass --project <name|id> when running with a user session"
      )
    }
    const { session, orgId, orgKey } = await requireUnlocked(args)
    const { projects, secrets } = await loadDecryptedOverview(
      session,
      orgId,
      orgKey
    )
    const proj = resolveNamed(projects, projRef, "project")
    for (const s of secrets) {
      if (s.projectId === proj.id) secretsMap[s.key] = s.value
    }
  }

  const exitCode = await new Promise<number>((resolveCode, rejectCode) => {
    const child = spawn(cmdParts[0]!, cmdParts.slice(1), {
      stdio: "inherit",
      env: { ...process.env, ...secretsMap },
    })
    child.on("error", rejectCode)
    child.on("exit", (code, signal) => {
      if (signal) resolveCode(128)
      else resolveCode(code ?? 0)
    })
  })
  process.exit(exitCode)
}

function printHelp() {
  console.log(`cw — Cloudwarden zero-knowledge CLI

Auth & Session:
  cw login [--url URL] [--sso IDENTIFIER] [--no-browser] [--persist]
  cw login [--url URL] [--email EMAIL] [--apikey] [--totp CODE] [--persist]
  cw unlock [--persist] [--raw]
  cw lock | logout | status
  cw org list | use <orgId|name>

Secrets Manager (end-to-end encrypted):
  cw sm projects list | create <name> | rename <project> <newName> | delete <project>
  cw sm secrets  list [--project P] [--values]
                 get <key> [--project P]
                 set <key> [<value>] --project <P> [--value-file PATH | --base64-file PATH | --stdin] [--note TEXT]
                 import <dotenv-file> --project <P>
                 delete <key|id> [--project P]
  cw sm machines list | create <name> | rename <machine> <newName> | delete <machine>
                 grant <machine> --project <P> [--write]
                 ungrant <machine> --project <P>
  cw sm tokens   create <machine> --name <name> [--expires 90d]
                 revoke <machine> <tokenId>
  cw sm oidc     list <machine>
                 create <machine> --name <name> --github-repo <owner/repo> [--github-ref REF] [--github-workflow PATH] [--audience AUD] [--claim k=v]...
                 create <machine> --name <name> --issuer <https://...> --subject <pattern> [--audience AUD] [--claim k=v]...
                 revoke <machine> <trustId>

Run & CI Mount:
  cw run   [--project P] -- <command> [args...]
  cw mount [--github-env] [--keys K1,K2] [--required K1,K2] [--project ID] [--audience AUD]

Global flags: --json  --org <orgId|name>  --help`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const cmd = args.positionals[0]
  if (!cmd || has(args, "help")) {
    printHelp()
    return
  }
  if (cmd === "login") return cmdLogin(args)
  if (cmd === "unlock") return cmdUnlock(args)
  if (cmd === "lock") {
    clearSessionKey()
    console.log("Locked.")
    return
  }
  if (cmd === "logout") {
    clearSession()
    console.log("Logged out.")
    return
  }
  if (cmd === "status") return cmdStatus(args)
  if (cmd === "org") return cmdOrg(args)
  if (cmd === "sm") return cmdSm(args)
  if (cmd === "run") return cmdRun(args)
  if (cmd === "mount") return cmdMount(args)
  throw new Error(`Unknown command: ${cmd} (run \`cw --help\`)`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
