import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import test from "node:test"
import { promisify } from "node:util"

import { newAccount } from "../apps/web/vault/crypto/account.ts"
import { newOrganization } from "../apps/web/vault/crypto/organization.ts"

const execFileAsync = promisify(execFile)
const web = resolve("apps/web")
const cwBin = resolve("apps/cli/bin/cw")
const requireWeb = createRequire(resolve(web, "package.json"))
const { createServer: createViteServer } = await import(
  requireWeb.resolve("vite")
)
const { getPlatformProxy } = requireWeb("wrangler")
const { exportJWK, generateKeyPair, SignJWT } = await import(
  requireWeb.resolve("jose")
)

const GITHUB_ISSUER = "https://token.actions.githubusercontent.com"
const AUDIENCE = "https://vault.thecomputerplumbers.com"

test("cw CLI end-to-end: login, projects, secrets (--base64-file), machines, tokens, OIDC trusts, and mount", async () => {
  const storage = mkdtempSync("/tmp/cloudwarden-cli-")
  const cwConfig = join(storage, "cw-config")
  let vite
  let proxy
  let server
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
    vite = await createViteServer({
      configFile: false,
      root: web,
      server: { middlewareMode: true },
      appType: "custom",
    })
    const sm = await vite.ssrLoadModule("/worker/secrets-manager.ts")
    const bwAuth = await vite.ssrLoadModule("/worker/bitwarden-auth.ts")
    const vaultSchema = await vite.ssrLoadModule("/db/schema/vault.ts")
    const { drizzle } = await import(requireWeb.resolve("drizzle-orm/d1"))

    const { privateKey: ghPriv, publicKey: ghPub } =
      await generateKeyPair("RS256")
    const ghJwk = {
      ...(await exportJWK(ghPub)),
      kid: "cli-gh-1",
      alg: "RS256",
      use: "sig",
    }
    const oidcFetcher = async (url) => {
      const path = new URL(url).pathname
      if (path === "/.well-known/openid-configuration") {
        return Response.json({
          issuer: GITHUB_ISSUER,
          jwks_uri: `${GITHUB_ISSUER}/.well-known/jwks`,
        })
      }
      if (path === "/.well-known/jwks") return Response.json({ keys: [ghJwk] })
      return new Response("not found", { status: 404 })
    }

    const env = {
      ...proxy.env,
      APP_DATABASE: {
        getByName: () => ({
          consumeRateLimit: async () => ({ allowed: true }),
        }),
      },
      APP_URL: AUDIENCE,
      BETTER_AUTH_SECRET: "local-cli-e2e-signing-secret-2026-long",
    }

    const email = "cli-owner@example.test"
    const password = "cli master password 2026"
    const kdf = { kdf: 0, iterations: 100_000 }
    const createdAccount = await newAccount(email, password, kdf)
    const createdOrg = await newOrganization(
      "Computer Plumbers",
      createdAccount.keys.publicKey,
      "Default"
    )

    const db = drizzle(env.DB)
    const now = new Date()
    const userId = crypto.randomUUID()
    const orgId = crypto.randomUUID()
    const securityStamp = crypto.randomUUID()
    const sessionToken = `cli-test-token-${crypto.randomUUID()}`

    await db
      .insert(vaultSchema.vaultUser)
      .values({
        id: userId,
        email,
        emailVerified: true,
        name: "CLI Owner",
        passwordHash: createdAccount.masterPasswordHash,
        passwordSalt: "salt",
        key: createdAccount.key,
        privateKey: createdAccount.keys.encryptedPrivateKey,
        publicKey: createdAccount.keys.publicKey,
        kdf: kdf.kdf,
        kdfIterations: kdf.iterations,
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
        deviceType: "24",
        deviceName: "cw-cli",
        createdAt: now,
        clientId: "cli",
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
        key: createdOrg.body.key,
        role: 0,
        status: 2,
        accessAll: true,
        createdAt: now,
      })
      .run()

    const pending = []
    const ctx = { waitUntil: (promise) => pending.push(promise) }

    let ssoChallengeSeen = null

    server = createHttpServer(async (req, res) => {
      try {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const rawBody = Buffer.concat(chunks)
        const url = new URL(req.url ?? "/", "http://127.0.0.1")

        if (url.pathname === "/identity/sso/prevalidate") {
          assert.equal(
            url.searchParams.get("domainHint"),
            "thecomputerplumbers"
          )
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ token: "prevalidated-sso-token" }))
          return
        }
        if (url.pathname === "/identity/accounts/prelogin") {
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(
            JSON.stringify({ kdf: kdf.kdf, kdfIterations: kdf.iterations })
          )
          return
        }
        if (url.pathname === "/identity/connect/token") {
          const form = new URLSearchParams(rawBody.toString("utf8"))
          if (form.get("grant_type") === "authorization_code") {
            assert.equal(form.get("code"), "sso-auth-code-123")
            const computed = createHash("sha256")
              .update(form.get("code_verifier") ?? "", "utf8")
              .digest("base64url")
            assert.equal(computed, ssoChallengeSeen)
          } else {
            assert.equal(form.get("username"), email)
            assert.equal(
              form.get("password"),
              createdAccount.masterPasswordHash
            )
          }
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(
            JSON.stringify({
              access_token: sessionToken,
              refresh_token: "unused-refresh",
              expires_in: 3600,
              Key: createdAccount.key,
              PrivateKey: createdAccount.keys.encryptedPrivateKey,
            })
          )
          return
        }
        if (url.pathname === "/api/sync") {
          assert.equal(req.headers.authorization, `Bearer ${sessionToken}`)
          res.writeHead(200, { "Content-Type": "application/json" })
          res.end(
            JSON.stringify({
              profile: {
                email,
                key: createdAccount.key,
                privateKey: createdAccount.keys.encryptedPrivateKey,
                organizations: [
                  {
                    id: orgId,
                    name: "Computer Plumbers",
                    type: 0,
                    key: createdOrg.body.key,
                  },
                ],
              },
            })
          )
          return
        }
        if (sm.isSecretsManagerPath(url.pathname)) {
          const headers = new Headers()
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === "string") headers.set(k, v)
          }
          const workerReq = new Request(
            `http://127.0.0.1${url.pathname}${url.search}`,
            {
              method: req.method,
              headers,
              ...(rawBody.length && req.method !== "GET"
                ? { body: rawBody }
                : {}),
            }
          )
          const workerRes = await sm.handleSecretsManager(
            workerReq,
            env,
            ctx,
            oidcFetcher
          )
          res.writeHead(
            workerRes.status,
            Object.fromEntries(workerRes.headers.entries())
          )
          res.end(Buffer.from(await workerRes.arrayBuffer()))
          return
        }
        res.writeHead(404)
        res.end("not found")
      } catch (error) {
        res.writeHead(500)
        res.end(String(error))
      }
    })

    await new Promise((resolveListen) =>
      server.listen(0, "127.0.0.1", resolveListen)
    )
    const { port } = server.address()
    const baseUrl = `http://127.0.0.1:${port}`

    const cw = async (args, extraEnv = {}) => {
      const { stdout } = await execFileAsync(cwBin, args, {
        env: { ...process.env, CW_CONFIG_DIR: cwConfig, ...extraEnv },
      })
      return stdout
    }

    // 1. Login once with --persist and check status.
    const loginOut = JSON.parse(
      await cw([
        "login",
        "--url",
        baseUrl,
        "--email",
        email,
        "--password",
        password,
        "--persist",
        "--json",
      ])
    )
    assert.equal(loginOut.email, email)
    assert.equal(loginOut.defaultOrgId, orgId)

    const status = JSON.parse(await cw(["status", "--json"]))
    assert.equal(status.status, "unlocked")

    // 2. Create project and upload binary (--base64-file) + string secrets.
    const proj = JSON.parse(
      await cw(["sm", "projects", "create", "sovri-ios", "--json"])
    )
    assert.equal(proj.name, "sovri-ios")

    const binPath = join(storage, "cert.p12")
    const binBytes = Buffer.from([
      0x30, 0x82, 0x01, 0x0a, 0xde, 0xad, 0xbe, 0xef,
    ])
    writeFileSync(binPath, binBytes)

    await cw([
      "sm",
      "secrets",
      "set",
      "IOS_CERT_P12_BASE64",
      "--project",
      "sovri-ios",
      "--base64-file",
      binPath,
    ])
    await cw([
      "sm",
      "secrets",
      "set",
      "ASC_KEY_ID",
      "KEY1",
      "--project",
      "sovri-ios",
    ])
    await cw([
      "sm",
      "secrets",
      "set",
      "ASC_KEY_ID",
      "KEY2",
      "--project",
      "sovri-ios",
    ])

    const gotP12 = (
      await cw([
        "sm",
        "secrets",
        "get",
        "IOS_CERT_P12_BASE64",
        "--project",
        "sovri-ios",
      ])
    ).trim()
    assert.equal(gotP12, binBytes.toString("base64"))
    assert.equal(
      (
        await cw([
          "sm",
          "secrets",
          "get",
          "ASC_KEY_ID",
          "--project",
          "sovri-ios",
        ])
      ).trim(),
      "KEY2"
    )

    // 2b. Import .env file and run child process with injected secrets via `cw run`.
    const dotenvFile = join(storage, ".env.import")
    writeFileSync(
      dotenvFile,
      '# comment\nexport EXTRA_ONE="hello world"\nEXTRA_TWO=42\n'
    )
    await cw(["sm", "secrets", "import", dotenvFile, "--project", "sovri-ios"])
    const runOut = (
      await cw([
        "run",
        "--project",
        "sovri-ios",
        "--",
        process.execPath,
        "-e",
        "console.log(process.env.EXTRA_ONE + ':' + process.env.EXTRA_TWO)",
      ])
    ).trim()
    assert.equal(runOut, "hello world:42")
    await cw(["sm", "secrets", "delete", "EXTRA_ONE", "--project", "sovri-ios"])
    await cw(["sm", "secrets", "delete", "EXTRA_TWO", "--project", "sovri-ios"])

    // 3. Machine account + grant + static token mount.
    await cw(["sm", "machines", "create", "sovri-ios-ci"])
    await cw([
      "sm",
      "machines",
      "grant",
      "sovri-ios-ci",
      "--project",
      "sovri-ios",
    ])
    const createdTok = JSON.parse(
      await cw([
        "sm",
        "tokens",
        "create",
        "sovri-ios-ci",
        "--name",
        "ci-token",
        "--json",
      ])
    )
    const mountedViaToken = JSON.parse(
      await cw(["mount", "--url", baseUrl, "--json"], {
        CLOUDWARDEN_SM_TOKEN: createdTok.token,
      })
    )
    assert.deepEqual(mountedViaToken, {
      ASC_KEY_ID: "KEY2",
      IOS_CERT_P12_BASE64: binBytes.toString("base64"),
    })

    // 4. Create OIDC trust with --github-repo shortcut and mount via live RS256 OIDC JWT!
    const createdOidc = JSON.parse(
      await cw([
        "sm",
        "oidc",
        "create",
        "sovri-ios-ci",
        "--name",
        "sovri ios-testflight",
        "--github-repo",
        "thecomputerplumbers/sovri",
        "--github-ref",
        "refs/heads/main",
        "--github-workflow",
        ".github/workflows/ios-testflight.yml",
        "--audience",
        AUDIENCE,
        "--json",
      ])
    )
    assert.match(createdOidc.oidcKey, /^cwk1\./)

    const jwt = await new SignJWT({
      job_workflow_ref:
        "thecomputerplumbers/sovri/.github/workflows/ios-testflight.yml@refs/heads/main",
    })
      .setProtectedHeader({ alg: "RS256", kid: "cli-gh-1" })
      .setIssuer(GITHUB_ISSUER)
      .setAudience(AUDIENCE)
      .setSubject("repo:thecomputerplumbers/sovri:ref:refs/heads/main")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(ghPriv)
    const jwtFile = join(storage, "oidc.jwt")
    writeFileSync(jwtFile, jwt)
    const githubEnvFile = join(storage, "github.env")
    writeFileSync(githubEnvFile, "")

    const mountOut = await cw(
      [
        "mount",
        "--url",
        baseUrl,
        "--github-env",
        "--oidc-token-file",
        jwtFile,
        "--required",
        "ASC_KEY_ID,IOS_CERT_P12_BASE64",
      ],
      {
        CLOUDWARDEN_OIDC_KEY: createdOidc.oidcKey,
        GITHUB_ENV: githubEnvFile,
      }
    )
    assert.match(mountOut, /::add-mask::KEY2/)
    assert.match(mountOut, /Mounted 2 secret\(s\) from Cloudwarden \(oidc\)/)
    const envContents = readFileSync(githubEnvFile, "utf8")
    assert.match(envContents, /ASC_KEY_ID<<__CW_EOF_[0-9a-f]+__\nKEY2\n/)

    // 5. Revoke OIDC trust -> mount fails.
    await cw(["sm", "oidc", "revoke", "sovri-ios-ci", createdOidc.id])
    await assert.rejects(
      cw(["mount", "--url", baseUrl, "--oidc-token-file", jwtFile], {
        CLOUDWARDEN_OIDC_KEY: createdOidc.oidcKey,
      })
    )

    // 6. Browser OIDC/OAuth SSO PKCE S256 login flow.
    await cw(["logout"])
    const ssoLoginOut = await new Promise((resolveDone, rejectDone) => {
      const child = spawn(
        cwBin,
        [
          "login",
          "--url",
          baseUrl,
          "--sso",
          "thecomputerplumbers",
          "--no-browser",
          "--password",
          password,
          "--persist",
          "--json",
        ],
        {
          env: { ...process.env, CW_CONFIG_DIR: cwConfig },
          stdio: ["ignore", "pipe", "pipe"],
        }
      )
      let out = ""
      let err = ""
      let triggered = false
      child.stdout.on("data", (d) => {
        out += d.toString("utf8")
      })
      child.stderr.on("data", async (d) => {
        err += d.toString("utf8")
        const match =
          /http:\/\/127\.0\.0\.1:\d+\/identity\/connect\/authorize\?[^\s]+/.exec(
            err
          )
        if (match && !triggered) {
          triggered = true
          try {
            const authUrl = new URL(match[0])
            assert.equal(
              authUrl.searchParams.get("code_challenge_method"),
              "S256"
            )
            assert.equal(
              authUrl.searchParams.get("ssoToken"),
              "prevalidated-sso-token"
            )
            ssoChallengeSeen = authUrl.searchParams.get("code_challenge")
            const redirectUri = authUrl.searchParams.get("redirect_uri")
            const state = authUrl.searchParams.get("state")
            assert.match(redirectUri, /^http:\/\/localhost:[0-9]{4}$/)
            const cb = new URL(redirectUri)
            cb.searchParams.set("code", "sso-auth-code-123")
            cb.searchParams.set("state", state)
            const cbRes = await fetch(cb.href.replace("localhost", "127.0.0.1"))
            assert.equal(cbRes.status, 200)
          } catch (cbErr) {
            child.kill("SIGTERM")
            rejectDone(cbErr)
          }
        }
      })
      child.on("close", (code) => {
        if (code === 0) resolveDone(out)
        else rejectDone(new Error(`cw sso login exited ${code}: ${err}`))
      })
    })
    const ssoJson = JSON.parse(ssoLoginOut)
    assert.equal(ssoJson.email, email)
    assert.equal(ssoJson.persisted, true)

    await Promise.allSettled(pending)
  } finally {
    if (server) server.close()
    if (vite) await vite.close()
    if (proxy) await proxy.dispose()
    rmSync(storage, { recursive: true, force: true })
  }
})
