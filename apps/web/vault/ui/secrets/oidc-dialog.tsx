"use client"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { Label } from "@workspace/ui/components/label"
import { Spinner } from "@workspace/ui/components/spinner"
import { Textarea } from "@workspace/ui/components/textarea"
import { cn } from "@workspace/ui/lib/utils"
import { CopyIcon, TriangleAlertIcon } from "lucide-react"
import { useState, type FormEvent } from "react"
import { message, newOidcTrust, type MachineAccount } from "../../sm-store.ts"
import { copy } from "../toast.tsx"
import { ErrorLine } from "./dialogs.tsx"

const GITHUB_ISSUER = "https://token.actions.githubusercontent.com"

const EXPIRY = [
  { label: "Never", days: null },
  { label: "30 days", days: 30 },
  { label: "90 days", days: 90 },
  { label: "1 year", days: 365 },
] as const

function parseClaimsInput(raw: string): Record<string, string> | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (!lines.length) return null
  const out: Record<string, string> = {}
  for (const line of lines) {
    const idx = line.indexOf("=")
    if (idx <= 0)
      throw new Error(`Claims must be key=pattern lines (bad line: "${line}")`)
    const key = line.slice(0, idx).trim()
    const val = line.slice(idx + 1).trim()
    if (!key || !val)
      throw new Error(`Claims must be key=pattern lines (bad line: "${line}")`)
    out[key] = val
  }
  return out
}

function githubActionsSnippet(
  oidcKey: string,
  origin: string,
  audience: string
) {
  return `# Store CLOUDWARDEN_OIDC_KEY as a GitHub Actions secret (unwrap key only;
# it cannot authenticate without a live signed GitHub OIDC JWT).
#
# CLOUDWARDEN_OIDC_KEY=${oidcKey}

permissions:
  contents: read
  id-token: write

steps:
  - name: Mount secrets from Cloudwarden (OIDC)
    env:
      CLOUDWARDEN_URL: ${origin}
      CLOUDWARDEN_OIDC_AUDIENCE: ${audience}
      CLOUDWARDEN_OIDC_KEY: \${{ secrets.CLOUDWARDEN_OIDC_KEY }}
    run: |
      # Request a short-lived GitHub OIDC JWT and exchange it at
      # POST ${origin}/api/cloudwarden/sm/auth/oidc
      bun scripts/cloudwarden-sm.ts --github-env
`
}

export function OidcTrustDialog({
  account,
  onClose,
}: {
  account: MachineAccount
  onClose: () => void
}) {
  const defaultOrigin =
    typeof window !== "undefined"
      ? window.location.origin
      : "https://vault.example.com"
  const [name, setName] = useState("")
  const [issuer, setIssuer] = useState(GITHUB_ISSUER)
  const [audience, setAudience] = useState(defaultOrigin)
  const [subjectPattern, setSubjectPattern] = useState("")
  const [claimsText, setClaimsText] = useState("")
  const [days, setDays] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [oidcKey, setOidcKey] = useState<string | null>(null)

  async function create(event: FormEvent) {
    event.preventDefault()
    if (!name.trim())
      return setError(
        "Name the trust after the workflow or workload that will use it."
      )
    if (!issuer.trim()) return setError("Enter the OIDC issuer URL.")
    if (!audience.trim()) return setError("Enter the expected OIDC audience.")
    if (!subjectPattern.trim())
      return setError(
        "Enter the allowed subject pattern (for example repo:org/repo:ref:refs/heads/main)."
      )
    let claims: Record<string, string> | null
    try {
      claims = parseClaimsInput(claimsText)
    } catch (failure) {
      return setError(message(failure))
    }
    setBusy(true)
    setError(null)
    try {
      const expiresAt = days
        ? new Date(Date.now() + days * 86_400_000).toISOString()
        : null
      setOidcKey(
        await newOidcTrust(account.id, {
          name: name.trim(),
          issuer: issuer.trim().replace(/\/+$/, ""),
          audience: audience.trim(),
          subjectPattern: subjectPattern.trim(),
          claims,
          expiresAt,
        })
      )
    } catch (failure) {
      setError(message(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-2xl">
        <DialogHeader className="pr-8">
          <DialogTitle>
            {oidcKey ? "OIDC trust created" : "New OIDC trust"}
          </DialogTitle>
          <DialogDescription>
            {oidcKey
              ? `For ${account.name}. Workloads matching this trust authenticate with short-lived OIDC JWTs and unwrap secrets locally.`
              : `Let a CI workflow or workload authenticate to ${account.name} with a short-lived OIDC JWT instead of a static secret.`}
          </DialogDescription>
        </DialogHeader>
        {!oidcKey ? (
          <form
            id="cw-oidc"
            onSubmit={create}
            className="-mx-4 min-h-0 space-y-4 overflow-y-auto border-t px-4 pt-4"
          >
            <div className="space-y-1.5">
              <Label
                htmlFor="cw-oidc-name"
                className="text-xs text-muted-foreground"
              >
                Name
              </Label>
              <Input
                id="cw-oidc-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="GitHub Actions — sovri iOS TestFlight"
                className="h-9"
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label
                  htmlFor="cw-oidc-issuer"
                  className="text-xs text-muted-foreground"
                >
                  Issuer URL
                </Label>
                <button
                  type="button"
                  onClick={() => setIssuer(GITHUB_ISSUER)}
                  className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                >
                  Use GitHub Actions
                </button>
              </div>
              <Input
                id="cw-oidc-issuer"
                value={issuer}
                onChange={(e) => setIssuer(e.target.value)}
                placeholder={GITHUB_ISSUER}
                className="h-9 font-mono text-xs"
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <Label
                htmlFor="cw-oidc-audience"
                className="text-xs text-muted-foreground"
              >
                Audience (aud)
              </Label>
              <Input
                id="cw-oidc-audience"
                value={audience}
                onChange={(e) => setAudience(e.target.value)}
                placeholder={defaultOrigin}
                className="h-9 font-mono text-xs"
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <Label
                htmlFor="cw-oidc-subject"
                className="text-xs text-muted-foreground"
              >
                Subject pattern (sub, supports * wildcard)
              </Label>
              <Input
                id="cw-oidc-subject"
                value={subjectPattern}
                onChange={(e) => setSubjectPattern(e.target.value)}
                placeholder="repo:thecomputerplumbers/sovri:ref:refs/heads/main"
                className="h-9 font-mono text-xs"
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <Label
                htmlFor="cw-oidc-claims"
                className="text-xs text-muted-foreground"
              >
                Extra claim matchers (optional, one key=pattern per line)
              </Label>
              <Textarea
                id="cw-oidc-claims"
                value={claimsText}
                onChange={(e) => setClaimsText(e.target.value)}
                placeholder="job_workflow_ref=thecomputerplumbers/sovri/.github/workflows/ios-testflight.yml@*"
                rows={3}
                className="font-mono text-xs"
              />
            </div>
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">Expires</p>
              <div
                className="flex flex-wrap gap-1.5"
                role="radiogroup"
                aria-label="Expires"
              >
                {EXPIRY.map((option) => (
                  <button
                    key={option.label}
                    type="button"
                    role="radio"
                    aria-checked={days === option.days}
                    onClick={() => setDays(option.days)}
                    className={cn(
                      "h-8 rounded-md border px-3 text-sm transition-colors",
                      days === option.days
                        ? "border-primary bg-primary/8 text-foreground"
                        : "hover:bg-muted"
                    )}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
            {!account.access.length && (
              <p className="rounded-md bg-warning/15 px-3 py-2 text-sm">
                This machine account has no project access yet, so workflows
                using this trust would read nothing. Grant a project first.
              </p>
            )}
            <ErrorLine text={error} />
          </form>
        ) : (
          <div className="-mx-4 min-h-0 space-y-4 overflow-y-auto border-t px-4 pt-4">
            <div className="flex gap-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
              <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" />
              <p>
                <span className="font-medium">
                  Copy this unwrap key now. You won't see it again.
                </span>{" "}
                Cloudwarden stays zero-knowledge and never stores this key. By
                itself it cannot authenticate — callers must also present a
                valid short-lived OIDC JWT matching this trust.
              </p>
            </div>
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">
                OIDC unwrap key (CLOUDWARDEN_OIDC_KEY)
              </p>
              <div className="flex items-center gap-2 rounded-md border bg-surface-1 p-2 pl-3">
                <code
                  data-testid="cw-new-oidc-key"
                  className="min-w-0 flex-1 font-mono text-xs break-all"
                >
                  {oidcKey}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => copy(oidcKey, "OIDC unwrap key", true)}
                >
                  <CopyIcon /> Copy
                </Button>
              </div>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <p className="text-xs text-muted-foreground">
                  GitHub Actions workflow snippet
                </p>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    copy(
                      githubActionsSnippet(oidcKey, defaultOrigin, audience),
                      "Workflow snippet",
                      true
                    )
                  }
                >
                  <CopyIcon /> Copy
                </Button>
              </div>
              <pre className="max-h-64 overflow-auto rounded-md border bg-surface-1 p-3 font-mono text-xs leading-relaxed">
                {githubActionsSnippet(oidcKey, defaultOrigin, audience)}
              </pre>
            </div>
          </div>
        )}
        <DialogFooter>
          {!oidcKey ? (
            <>
              <Button type="button" variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" form="cw-oidc" disabled={busy}>
                {busy ? <Spinner /> : null}
                Create OIDC trust
              </Button>
            </>
          ) : (
            <Button type="button" onClick={onClose}>
              Done
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
