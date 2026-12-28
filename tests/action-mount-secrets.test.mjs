import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import test from "node:test"

import {
  decryptType2,
  formatGithubEnv,
  mountSecrets,
  openPayload,
  parseAccessToken,
  parseOidcKey,
} from "../actions/mount-secrets/index.mjs"

const vectors = JSON.parse(
  readFileSync(resolve("services/secrets-reader/testdata/vectors.json"), "utf8")
)

test("actions/mount-secrets opens official Cloudwarden cw1 and cwk1 vectors", () => {
  const token = parseAccessToken(vectors.token)
  const opened = openPayload(vectors.encryptedPayload, token.keyMaterial)
  assert.equal(opened.organizationId, vectors.organizationId)
  assert.equal(
    Buffer.concat([
      opened.organizationKey.enc,
      opened.organizationKey.mac,
    ]).toString("base64"),
    vectors.organizationKey
  )
  for (const s of vectors.secrets) {
    assert.equal(
      decryptType2(s.encrypted, opened.organizationKey).toString("utf8"),
      s.plaintext
    )
  }

  const oidc = parseOidcKey(vectors.oidcKey)
  const openedOidc = openPayload(vectors.oidcEncryptedPayload, oidc.keyMaterial)
  assert.equal(openedOidc.organizationId, vectors.organizationId)
})

test("actions/mount-secrets exchanges GitHub Actions OIDC JWT and mounts decrypted secrets", async () => {
  const seen = []
  const mockFetch = async (url, init = {}) => {
    seen.push({ url, method: init.method ?? "GET", body: init.body })
    if (url.startsWith("https://vstoken.actions.githubusercontent.com/")) {
      return Response.json({ value: "short-lived.oidc.jwt" })
    }
    if (url.endsWith("/api/cloudwarden/sm/auth/oidc")) {
      return Response.json({
        accessToken: "smv2.oidc.bearer",
        expiresIn: 600,
        organizationId: vectors.organizationId,
        encryptedPayload: vectors.oidcEncryptedPayload,
      })
    }
    if (url.includes("/api/cloudwarden/sm/machine/secrets")) {
      return Response.json({
        data: [
          {
            id: "1",
            projectId: "proj-ios",
            key: vectors.secrets[4].encrypted,
            value: vectors.secrets[5].encrypted,
          },
        ],
      })
    }
    return new Response("not found", { status: 404 })
  }

  const result = await mountSecrets({
    baseUrl: "https://vault.thecomputerplumbers.com",
    oidcKey: vectors.oidcKey,
    audience: "https://vault.thecomputerplumbers.com",
    projectId: "proj-ios",
    keys: ["exactly-sixteen!"],
    required: ["exactly-sixteen!"],
    requestUrl:
      "https://vstoken.actions.githubusercontent.com/_apis/distributedtask?api-version=2.0",
    requestToken: "gh-req-token",
    fetchImpl: mockFetch,
  })

  assert.equal(result.mode, "oidc")
  assert.deepEqual(result.secrets, {
    "exactly-sixteen!": "line one\nline two\ttabbed",
  })
  assert.match(
    seen[0].url,
    /audience=https%3A%2F%2Fvault\.thecomputerplumbers\.com/
  )
  assert.equal(
    seen[1].url,
    "https://vault.thecomputerplumbers.com/api/cloudwarden/sm/auth/oidc"
  )
  const envOut = formatGithubEnv({
    MULTILINE_KEY: "line1\nline2",
  })
  assert.match(envOut, /^MULTILINE_KEY<<__CW_EOF_[0-9a-f]+__\nline1\nline2\n/)
})
