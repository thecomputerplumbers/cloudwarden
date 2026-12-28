import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import test from "node:test"

import {
  decryptString,
  encryptString,
} from "../apps/web/vault/crypto/enc-string.ts"
import { symmetricKey } from "../apps/web/vault/crypto/keys.ts"
import {
  createOidcKey,
  openPayload,
  parseOidcKey,
} from "../apps/web/vault/crypto/secrets.ts"
import {
  matchesWildcard,
  validateOidcAudience,
  validateOidcClaims,
  validateOidcIssuer,
  validateSubjectPattern,
  verifyOidcToken,
} from "../apps/web/worker/sm-oidc.ts"

const web = resolve("apps/web")
const requireWeb = createRequire(resolve(web, "package.json"))
const { createServer } = await import(requireWeb.resolve("vite"))
const { getPlatformProxy } = requireWeb("wrangler")
const { exportJWK, generateKeyPair, SignJWT } = await import(
  requireWeb.resolve("jose")
)

const GITHUB_ISSUER = "https://token.actions.githubusercontent.com"
const AUDIENCE = "https://vault.thecomputerplumbers.com"

const { privateKey: ghPriv, publicKey: ghPub } = await generateKeyPair("RS256")
const ghJwk = {
  ...(await exportJWK(ghPub)),
  kid: "gh-2026-1",
  alg: "RS256",
  use: "sig",
}

function makeOidcFetcher(keys = [ghJwk], issuer = GITHUB_ISSUER) {
  return async (url, init) => {
    const parsed = new URL(url)
    assert.equal(init.redirect, "manual")
    if (parsed.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer,
        jwks_uri: `${issuer}/.well-known/jwks`,
      })
    }
    if (parsed.pathname === "/.well-known/jwks") {
      return Response.json({ keys })
    }
    return new Response("not found", { status: 404 })
  }
}

async function signOidcJwt(claims = {}, opts = {}) {
  const key = opts.privateKey ?? ghPriv
  const alg = opts.alg ?? "RS256"
  const kid = opts.kid ?? "gh-2026-1"
  const jwt = new SignJWT({
    repository_owner: "thecomputerplumbers",
    repository: "thecomputerplumbers/sovri",
    job_workflow_ref:
      "thecomputerplumbers/sovri/.github/workflows/ios-testflight.yml@refs/heads/main",
    ...claims,
  })
    .setProtectedHeader({ alg, kid })
    .setIssuer(opts.issuer ?? GITHUB_ISSUER)
    .setAudience(opts.audience ?? AUDIENCE)
    .setSubject(
      opts.subject ?? "repo:thecomputerplumbers/sovri:ref:refs/heads/main"
    )
    .setIssuedAt()
  if (opts.exp !== null) jwt.setExpirationTime(opts.exp ?? "5m")
  return jwt.sign(key)
}

test("sm-oidc validates policies and rejects SSRF / unsafe wildcards", () => {
  assert.equal(validateOidcIssuer(GITHUB_ISSUER), GITHUB_ISSUER)
  assert.equal(validateOidcAudience(AUDIENCE), AUDIENCE)
  assert.equal(
    validateSubjectPattern("repo:thecomputerplumbers/sovri:*"),
    "repo:thecomputerplumbers/sovri:*"
  )
  assert.deepEqual(
    validateOidcClaims({
      repository_owner: "thecomputerplumbers",
      job_workflow_ref: "thecomputerplumbers/sovri/.github/workflows/*.yml@*",
    }),
    {
      repository_owner: "thecomputerplumbers",
      job_workflow_ref: "thecomputerplumbers/sovri/.github/workflows/*.yml@*",
    }
  )

  for (const badIssuer of [
    "http://token.actions.githubusercontent.com",
    "https://token.actions.githubusercontent.com/",
    "https://localhost/oidc",
    "https://127.0.0.1/oidc",
    "https://169.254.169.254/latest",
    "https://[::1]/oidc",
    "https://issuer.internal",
    "https://user:pass@token.actions.githubusercontent.com",
  ]) {
    assert.throws(() => validateOidcIssuer(badIssuer), /issuer/)
  }

  for (const badSub of ["", "*", "***", "a*b*c*d*e*f*g*h*i*j"]) {
    assert.throws(() => validateSubjectPattern(badSub))
  }
  assert.throws(() => validateOidcClaims({ sub: "x" }), /invalid claim/)
  assert.throws(() => validateOidcClaims({ iss: "x" }), /invalid claim/)

  assert.equal(
    matchesWildcard(
      "repo:thecomputerplumbers/sovri:ref:refs/heads/*",
      "repo:thecomputerplumbers/sovri:ref:refs/heads/main"
    ),
    true
  )
  assert.equal(
    matchesWildcard(
      "repo:thecomputerplumbers/sovri:ref:refs/heads/*",
      "repo:evil/sovri:ref:refs/heads/main"
    ),
    false
  )
})

test("sm-oidc verifies signed JWTs and rejects wrong audience, subject, claims, and overly long TTL", async () => {
  const policy = {
    issuer: GITHUB_ISSUER,
    audience: AUDIENCE,
    subjectPattern: "repo:thecomputerplumbers/sovri:ref:refs/heads/main",
    claims: {
      repository_owner: "thecomputerplumbers",
      job_workflow_ref:
        "thecomputerplumbers/sovri/.github/workflows/ios-testflight.yml@*",
    },
  }
  const fetcher = makeOidcFetcher()

  const good = await signOidcJwt()
  const payload = await verifyOidcToken(good, policy, fetcher)
  assert.equal(payload.sub, policy.subjectPattern)

  await assert.rejects(
    verifyOidcToken(
      await signOidcJwt({}, { audience: "https://other.example" }),
      policy,
      fetcher
    )
  )
  await assert.rejects(
    verifyOidcToken(
      await signOidcJwt(
        {},
        { subject: "repo:attacker/sovri:ref:refs/heads/main" }
      ),
      policy,
      fetcher
    )
  )
  await assert.rejects(
    verifyOidcToken(
      await signOidcJwt({
        job_workflow_ref:
          "thecomputerplumbers/sovri/.github/workflows/other.yml@refs/heads/main",
      }),
      policy,
      fetcher
    )
  )
  await assert.rejects(
    verifyOidcToken(await signOidcJwt({}, { exp: "48h" }), policy, fetcher),
    /short-lived|lifetime/
  )
  await assert.rejects(
    verifyOidcToken(await signOidcJwt({}, { exp: null }), policy, fetcher),
    /short-lived/
  )
  const { privateKey: otherPriv } = await generateKeyPair("RS256")
  await assert.rejects(
    verifyOidcToken(
      await signOidcJwt({}, { privateKey: otherPriv }),
      policy,
      fetcher
    )
  )
})

test("Secrets Manager OIDC trust authenticates with short-lived JWT, scopes to granted projects, and revokes immediately", async () => {
  const storage = mkdtempSync("/tmp/cloudwarden-sm-oidc-")
  let vite
  let proxy
  try {
    execFileSync(
      "pnpm",
      [
        "--filter",
        "web",
        "exec",
        "wrangler",
        "d1",
        "migrations",
        "apply",
        "DB",
        "--local",
        "--persist-to",
        storage,
      ],
      { stdio: "pipe" }
    )
    proxy = await getPlatformProxy({
      configPath: resolve(web, "wrangler.jsonc"),
      persist: { path: resolve(storage, "v3") },
      remoteBindings: false,
      envFiles: [],
    })
    vite = await createServer({
      configFile: false,
      root: web,
      server: { middlewareMode: true },
      appType: "custom",
    })
    const sm = await vite.ssrLoadModule("/worker/secrets-manager.ts")
    const bwAuth = await vite.ssrLoadModule("/worker/bitwarden-auth.ts")
    const vaultSchema = await vite.ssrLoadModule("/db/schema/vault.ts")
    const { drizzle } = await import(requireWeb.resolve("drizzle-orm/d1"))

    const env = {
      ...proxy.env,
      APP_DATABASE: {
        getByName: () => ({
          consumeRateLimit: async () => ({ allowed: true }),
        }),
      },
      APP_URL: AUDIENCE,
      BETTER_AUTH_SECRET: "local-sm-oidc-signing-secret-2026-long",
    }
    const db = drizzle(env.DB)
    const now = new Date()
    const userId = crypto.randomUUID()
    const orgId = crypto.randomUUID()
    const securityStamp = crypto.randomUUID()
    const sessionToken = `test-vault-session-${crypto.randomUUID()}`

    await db
      .insert(vaultSchema.vaultUser)
      .values({
        id: userId,
        email: "owner@example.test",
        emailVerified: true,
        name: "Owner",
        passwordHash: "hash",
        passwordSalt: "salt",
        key: "2.AAAA|BBBB|CCCC",
        kdf: 0,
        kdfIterations: 600_000,
        securityStamp,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    await db
      .insert(vaultSchema.vaultSession)
      .values({
        id: crypto.randomUUID(),
        userId,
        deviceId: crypto.randomUUID(),
        deviceType: "10",
        deviceName: "test",
        createdAt: now,
        clientId: "web",
        securityStamp,
        accessHash: await bwAuth.tokenHash(sessionToken),
        refreshHash: await bwAuth.tokenHash(`refresh-${crypto.randomUUID()}`),
        accessExpiresAt: new Date(now.getTime() + 3_600_000),
        refreshExpiresAt: new Date(now.getTime() + 86_400_000),
      })
      .run()
    await db
      .insert(vaultSchema.vaultOrganization)
      .values({
        id: orgId,
        name: "Computer Plumbers",
        billingEmail: "ops@example.test",
        createdAt: now,
        updatedAt: now,
      })
      .run()
    await db
      .insert(vaultSchema.vaultMembership)
      .values({
        id: crypto.randomUUID(),
        orgId,
        userId,
        key: "2.AAAA|BBBB|CCCC",
        role: 0,
        status: 2,
        accessAll: true,
        createdAt: now,
      })
      .run()

    const pending = []
    const ctx = { waitUntil: (promise) => pending.push(promise) }
    const oidcFetcher = makeOidcFetcher()

    async function call(path, { method = "GET", body, token } = {}) {
      const headers = new Headers()
      if (token) headers.set("Authorization", `Bearer ${token}`)
      if (body !== undefined) headers.set("Content-Type", "application/json")
      const req = new Request(`${AUDIENCE}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const res = await sm.handleSecretsManager(req, env, ctx, oidcFetcher)
      const text = await res.text()
      return { status: res.status, body: text ? JSON.parse(text) : null }
    }

    const orgKey = symmetricKey(crypto.getRandomValues(new Uint8Array(64)))
    const enc = (text) => encryptString(text, orgKey)
    const base = `/api/cloudwarden/sm/orgs/${orgId}`

    const iosProject = crypto.randomUUID()
    const otherProject = crypto.randomUUID()
    for (const [id, name] of [
      [iosProject, "sovri-ios"],
      [otherProject, "other-prod"],
    ]) {
      assert.equal(
        (
          await call(`${base}/projects`, {
            method: "POST",
            token: sessionToken,
            body: { id, name: await enc(name) },
          })
        ).status,
        200
      )
    }

    const iosSecretId = crypto.randomUUID()
    const otherSecretId = crypto.randomUUID()
    assert.equal(
      (
        await call(`${base}/secrets`, {
          method: "POST",
          token: sessionToken,
          body: {
            id: iosSecretId,
            projectId: iosProject,
            key: await enc("IOS_CERT_PASSWORD"),
            value: await enc("super-secret-p12-pass"),
            note: null,
          },
        })
      ).status,
      200
    )
    assert.equal(
      (
        await call(`${base}/secrets`, {
          method: "POST",
          token: sessionToken,
          body: {
            id: otherSecretId,
            projectId: otherProject,
            key: await enc("OTHER_SECRET"),
            value: await enc("must-not-leak"),
            note: null,
          },
        })
      ).status,
      200
    )

    const machineId = crypto.randomUUID()
    assert.equal(
      (
        await call(`${base}/machine-accounts`, {
          method: "POST",
          token: sessionToken,
          body: { id: machineId, name: await enc("github-actions-ios") },
        })
      ).status,
      200
    )
    assert.equal(
      (
        await call(`${base}/machine-accounts/${machineId}/access`, {
          method: "PUT",
          token: sessionToken,
          body: { grants: [{ projectId: iosProject, write: false }] },
        })
      ).status,
      200
    )

    const created = await createOidcKey(orgId, orgKey)
    const parsedKey = parseOidcKey(created.key)
    const createRes = await call(
      `${base}/machine-accounts/${machineId}/oidc-trusts`,
      {
        method: "POST",
        token: sessionToken,
        body: {
          ...created.request,
          name: await enc("sovri ios-testflight"),
          issuer: GITHUB_ISSUER,
          audience: AUDIENCE,
          subjectPattern: "repo:thecomputerplumbers/sovri:ref:refs/heads/main",
          claims: {
            repository_owner: "thecomputerplumbers",
            job_workflow_ref:
              "thecomputerplumbers/sovri/.github/workflows/ios-testflight.yml@*",
          },
          expiresAt: null,
        },
      }
    )
    assert.equal(createRes.status, 200)
    assert.equal(createRes.body.id, parsedKey.trustId)

    // Overview lists the OIDC trust on the machine account.
    const overview = (await call(base, { token: sessionToken })).body
    assert.equal(overview.machineAccounts[0].oidcTrusts.length, 1)

    // Authenticate with valid GitHub OIDC JWT -> unwrap orgKey -> read granted secrets.
    const jwt = await signOidcJwt()
    const auth = await call("/api/cloudwarden/sm/auth/oidc", {
      method: "POST",
      body: { trustId: parsedKey.trustId, token: jwt },
    })
    assert.equal(auth.status, 200)
    assert.match(auth.body.accessToken, /^smv2\.oidc\./)

    const opened = await openPayload(
      auth.body.encryptedPayload,
      parsedKey.keyMaterial
    )
    assert.equal(opened.organizationId, orgId)

    const secretsRes = await call("/api/cloudwarden/sm/machine/secrets", {
      token: auth.body.accessToken,
    })
    assert.equal(secretsRes.status, 200)
    assert.equal(secretsRes.body.data.length, 1)
    assert.equal(
      await decryptString(secretsRes.body.data[0].key, opened.organizationKey),
      "IOS_CERT_PASSWORD"
    )
    assert.equal(
      await decryptString(
        secretsRes.body.data[0].value,
        opened.organizationKey
      ),
      "super-secret-p12-pass"
    )

    // Ungranted project secret is invisible.
    assert.equal(
      (
        await call(`/api/cloudwarden/sm/machine/secrets/${otherSecretId}`, {
          token: auth.body.accessToken,
        })
      ).status,
      404
    )

    // Wrong repo / wrong workflow JWT is refused with 401.
    assert.equal(
      (
        await call("/api/cloudwarden/sm/auth/oidc", {
          method: "POST",
          body: {
            trustId: parsedKey.trustId,
            token: await signOidcJwt(
              {},
              { subject: "repo:evil/fork:ref:refs/heads/main" }
            ),
          },
        })
      ).status,
      401
    )

    // Revoking the OIDC trust immediately stops both new auth AND already-issued bearers.
    assert.equal(
      (
        await call(
          `${base}/machine-accounts/${machineId}/oidc-trusts/${parsedKey.trustId}`,
          { method: "DELETE", token: sessionToken }
        )
      ).status,
      204
    )
    assert.equal(
      (
        await call("/api/cloudwarden/sm/machine/secrets", {
          token: auth.body.accessToken,
        })
      ).status,
      401
    )
    assert.equal(
      (
        await call("/api/cloudwarden/sm/auth/oidc", {
          method: "POST",
          body: { trustId: parsedKey.trustId, token: jwt },
        })
      ).status,
      401
    )

    await Promise.allSettled(pending)
  } finally {
    if (vite) await vite.close()
    if (proxy) await proxy.dispose()
    rmSync(storage, { recursive: true, force: true })
  }
})
