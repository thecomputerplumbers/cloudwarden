import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"

function toBase64Url(bytes: Uint8Array) {
  return Buffer.from(bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")
}

export function createPkcePair() {
  const verifier = toBase64Url(randomBytes(32))
  const challenge = toBase64Url(
    createHash("sha256").update(verifier, "utf8").digest()
  )
  const state = toBase64Url(randomBytes(32))
  return { verifier, challenge, state }
}

function openBrowser(url: string) {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open"
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url]
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" })
    child.unref()
  } catch {
    // Non-fatal: the URL is always printed to stderr for manual opening.
  }
}

async function bindFourDigitPort() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const port = 8065 + Math.floor(Math.random() * 900)
    const server = createServer()
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.listen(port, "127.0.0.1", () => resolve())
      })
      return { server, port }
    } catch {
      server.close()
    }
  }
  throw new Error("Could not bind a local loopback port for OIDC SSO callback")
}

export interface SsoCallbackResult {
  code: string
  redirectUri: string
  verifier: string
}

export async function runBrowserOidcLogin(input: {
  baseUrl: string
  identifier: string
  ssoToken: string
  noBrowser?: boolean
  timeoutMs?: number
}): Promise<SsoCallbackResult> {
  const { verifier, challenge, state } = createPkcePair()
  const { server, port } = await bindFourDigitPort()
  const redirectUri = `http://localhost:${port}`

  const authorizeUrl = new URL(
    `${input.baseUrl.replace(/\/+$/, "")}/identity/connect/authorize`
  )
  authorizeUrl.searchParams.set("client_id", "cli")
  authorizeUrl.searchParams.set("redirect_uri", redirectUri)
  authorizeUrl.searchParams.set("state", state)
  authorizeUrl.searchParams.set("domain_hint", input.identifier)
  authorizeUrl.searchParams.set("code_challenge", challenge)
  authorizeUrl.searchParams.set("code_challenge_method", "S256")
  authorizeUrl.searchParams.set("ssoToken", input.ssoToken)

  const timeoutMs = input.timeoutMs ?? 5 * 60_000

  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for OIDC SSO browser callback"))
      }, timeoutMs)

      server.on("request", (req, res) => {
        const reqUrl = new URL(req.url ?? "/", redirectUri)
        if (reqUrl.pathname !== "/") {
          res.writeHead(404)
          res.end("Not found")
          return
        }
        const returnedState = reqUrl.searchParams.get("state")
        const returnedCode = reqUrl.searchParams.get("code")
        const errorParam = reqUrl.searchParams.get("error")
        if (errorParam) {
          clearTimeout(timer)
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
          res.end(
            "<!doctype html><html><body><h2>Cloudwarden sign-in failed</h2><p>You can close this tab.</p></body></html>"
          )
          reject(new Error(`OIDC SSO failed: ${errorParam}`))
          return
        }
        if (!returnedCode || returnedState !== state) {
          clearTimeout(timer)
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
          res.end(
            "<!doctype html><html><body><h2>Invalid OIDC callback state</h2><p>You can close this tab.</p></body></html>"
          )
          reject(new Error("OIDC callback state mismatch"))
          return
        }
        clearTimeout(timer)
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        res.end(
          "<!doctype html><html><body><h2>Signed in to Cloudwarden</h2><p>You can close this tab and return to your terminal.</p></body></html>"
        )
        resolve(returnedCode)
      })

      process.stderr.write(
        `Open this URL to sign in via OIDC SSO:\n  ${authorizeUrl.href}\n`
      )
      if (!input.noBrowser) openBrowser(authorizeUrl.href)
    })

    return { code, redirectUri, verifier }
  } finally {
    server.close()
  }
}
