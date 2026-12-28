# Bitwarden client API

Cloudwarden serves Bitwarden-compatible routes and the bundled web vault from
the Worker; vinext serves the health route. The starter's separate Better Auth
pages and API are not exposed by the Cloudwarden Worker. It uses D1 accounts
and sessions, and selects one SQLite Durable Object per account for encrypted
vault data. The
server stores client-encrypted keys and cipher fields; it never derives or
receives a master password.

Production builds download the pinned Vaultwarden web vault v2026.7.0 release,
verify its SHA-256 checksum, and package its static files at `/`. The release
is from [Vaultwarden's web vault builds](https://github.com/dani-garcia/bw_web_builds/tree/v2026.7.0)
under GPL-3.0; `web-vault-source.txt` ships with the assets. The archive is
cached under `apps/web/.cache/` for repeat builds. The web vault requires HTTPS
even on localhost. Signup and basic vault use passed in isolated Chrome against
a local HTTPS Worker; a trusted HTTPS deployment has not been tested.

Current routes cover server configuration, invite-based legacy account
registration, the web vault's start/finish registration flow with a short-lived signed token,
prelogin, password login, master password and PBKDF2 or Argon2id setting changes, rotating
refresh tokens, profile and asymmetric key updates, personal vault sync,
verified account email changes with client rewrapped keys,
optional master password hints set during registration or password changes,
personal ciphers, folders, encrypted text and file Sends with public password
and access limits, and encrypted attachments stored in private R2. Cipher
archive and unarchive routes support single items and batches. Archive dates
are stored per user, so archiving a shared cipher does not archive it for other
organization members. Batch trash and restore accept personal and shared
ciphers, checking collection access and editing rights before changing any
items. `PUT` moves a cipher to Trash; `POST` or `DELETE` permanently removes it.
Permanent deletion removes encrypted cipher and attachment metadata and queues
R2 attachment cleanup in the vault Durable Object so interrupted cleanup can
retry. Vaultwarden's `/admin` cipher aliases use the same permission checks and
mutation handlers. Cipher creation, editing, import, and personal-to-organization sharing
preserve the acting user's archive date. Reads and writes check current
collection access. Send content and access counters live in the owner's
Durable Object; D1 maps public Send IDs to
that object. Attachments and file Send uploads are capped at 100 MB (104,857,600
encrypted bytes), matching Bitwarden. A protected-action
personal vault purge removes personal ciphers
and folders while retaining the account, Sends, and organization data. The
organization purge variant is not yet implemented. Cloudwarden also
supports authenticator app TOTP enrollment, login challenges,
single-use recovery codes, and disabling the factor. Optional email two-factor
uses the native Cloudflare Email Service when `EMAIL_2FA_ENABLED=true` and
`EMAIL_FROM` is configured with a verified sender. A six-digit code expires
after ten minutes and can be used once. Enrolling an email address requires
the account password and verification of a code sent to that address. Login
codes are rate limited; recovery disables all active two-factor methods.
WebAuthn security keys and passkeys can be enrolled in five slots as provider
`7`. Registration and login use one-minute, single-use challenges bound to the
configured `APP_URL` origin. Each login verifies the authenticator signature
and advances its counter. The server stores only public credential material.
The WebAuthn recovery code also disables all active two-factor methods.
Clients can remember a device for 30 days by sending `two_factor_remember=1`
after a successful second-factor login. The response returns `TwoFactorToken`;
subsequent logins from the same device can present it with provider `5`.
Only a SHA-256 hash is stored, and factor changes, recovery, or a password
change revoke remembered devices.
TOTP codes cannot be replayed, and enrolling a factor revokes other sessions.
Attachment links
expire after five minutes. Registration is disabled unless
`SIGNUPS_ALLOWED=true` is configured. Registration emails a signed verification
link by default and requires that link to finish; a legacy direct registration
request is rejected. Set `SIGNUPS_ALLOWED_EMAILS` to a comma-separated list of
exact addresses to limit public registration during owner setup; the check
applies both when sending the link and when finishing registration. Signed
organization invitations remain valid outside that list. Set
`SIGNUPS_VERIFY=false` only for local development with
simulated mail. Access
tokens are signed JWTs that clients can decode, while refresh tokens are
opaque random values. Both are stored as SHA-256 hashes in D1 and checked
against the current session on every request. Access tokens expire after one
hour and refresh tokens after 30 days. After a refresh, the previous access
token remains valid for at most 30 seconds so in-flight browser requests can
finish; the previous refresh token cannot be reused. Issuing tokens requires the
`BETTER_AUTH_SECRET` signing secret.

`POST /api/accounts/api-key` returns a personal API key after master-password
reauthentication; `POST /api/accounts/rotate-api-key` replaces it. The key is
encrypted at rest in D1 and checked by hash. A client can log in with
`grant_type=client_credentials`, `client_id=user.<account UUID>`, `scope=api`,
and the key as `client_secret`. These sessions have no refresh token. Rotation
revokes existing API-key sessions, including a concurrent login that presents
the old key. `POST /api/accounts/request-otp` emails a separate
protected-action code to the verified account address;
`POST /api/accounts/verify-otp` consumes it. The API-key endpoints accept this
single-use code in `otp` as an alternative to the master-password hash. Codes
expire after ten minutes, allow five attempts, and have a 30-second resend
delay. This lets OIDC accounts without a master password reauthenticate for API
key management and account or organization deletion when email delivery is
configured. `POST /api/accounts/security-stamp` requires the same
reauthentication and revokes all account sessions. Access and refresh paths
compare each session's stamp with the current account stamp, so an in-flight
login issued before the change cannot restore access.
`POST /api/accounts/email-token` sends a six-digit code to a proposed new
address after checking the current master-password hash. The code expires in
ten minutes, allows five attempts, and has a 30-second resend delay.
`POST /api/accounts/email` requires that code, the current hash, and a new
client-derived hash and wrapped key. A successful change verifies the new
address, revokes all sessions and remembered devices, and requires sign-in
using the new address.
Accounts linked to SSO or an active SCIM directory identity change their
address at that identity source; this local flow rejects those accounts.
`GET /api/devices` and `GET /api/devices/identifier/:id` list registered
devices; `GET /api/devices/knowndevice` checks the exact account and device
identifier supplied in headers. Device records survive session expiry and
security-stamp reset, while the reset revokes all existing sessions. Device
approval requests require a previously registered device with a matching type.

The notification hub accepts authenticated SignalR MessagePack WebSockets on
`/notifications/hub` and an IP-bound pending device request on
`/notifications/anonymous-hub`. A hibernating Durable Object keeps the sockets,
limits their lifetime and count, and sends device approval, vault sync, and
logout events. Shared cipher changes go to confirmed members with access to
an affected collection; collection moves notify both old and new audiences.
Organization metadata and membership changes prompt confirmed members to sync,
and removed members receive a final sync notice. Interrupted shares and
imports notify members when the scheduled handler completes publication. Before
delivery, the Worker checks current sessions so revoked sockets are closed.
SCIM membership changes also notify current and removed members. Some account
settings do not yet emit realtime events; clients can still discover them
through sync.

Personal vault import accepts the web client's encrypted folders, ciphers, and
folder relationships in one Durable Object transaction; existing folder IDs
are reused when they belong to the account. One request may carry 10,000 ciphers
and 25,000,000 characters. Browser CSV import and unencrypted
JSON export were exercised locally in isolated Chrome; the exported JSON
contained the imported folder and both personal items. Other export formats
and server-side export remain unverified.

Optional OIDC sign-in for the bundled web vault uses the fork's confidential
provider client. Configure `SSO_AUTHORITY` as the exact issuer,
`SSO_CLIENT_ID`, `SSO_CLIENT_SECRET`, `SSO_IDENTIFIER`, and
`SSO_CALLBACK_URL` as the exact registered HTTPS callback. The browser flow
requires S256 PKCE, a signed prevalidation token, a short-lived browser binding
cookie, and a verified provider ID token with a matching nonce. Only verified
email identities may create or associate accounts. A new SSO account starts
without encryption keys; `/api/accounts/set-password` lets the authenticated
client supply its locally encrypted keys and client-derived password hash.
Password registration remains separately controlled by `SIGNUPS_ALLOWED`.
SSO refresh tokens are encrypted in D1 and redeemed with the provider when a
Cloudwarden session refreshes. The SSO redirect flow accepts the web vault's
`web` and `browser` clients, the fixed `bitwarden://sso-callback` return URL for
desktop and mobile, and a four-digit `http://localhost` callback for the CLI.
The authorization code is bound to the client type and PKCE challenge. Native
redirects have protocol tests, but desktop, mobile, and CLI SSO sign-in have not
yet been exercised end to end against a real provider.

Organization creation stores client-encrypted organization keys, an owner
membership, and a default collection in D1. Profile and sync expose the current
member's wrapped key and available collections. Collection reads and writes
recheck confirmed membership; only owners and admins can create collections.
Shared cipher IDs and collection assignments live in D1; encrypted cipher data
resides in an organization Durable Object. Sync and item routes check current
membership and collection access before reading it. Owners and admins can create
and edit shared ciphers; confirmed members can do so in collections with write
grants. Direct grants take precedence over group grants for the same collection.
Cipher and collection responses expose the member's read-only and hidden-password
flags, and mutation routes enforce write grants. Collection reassignment also
requires an editable cipher with visible passwords or a management grant. Each
user's personal Durable Object stores folder and favorite preferences for
shared ciphers. Shared partial updates and batch
folder moves change only that user's preferences; deleting a personal folder
clears its shared cipher assignments. Shared attachments use private R2 objects
under an organization prefix; download links recheck the requester's current collection
access, and organization deletion removes those objects. Owners and admins can
change a shared cipher's collection assignments; the new mapping takes effect
for reads and attachment links immediately. Attachment tokens are bound to the
requesting user in the Durable Object; changing the user ID in a download URL
cannot transfer access. `POST` and `PUT /api/ciphers/:id/share` move an existing
personal cipher into an organization collection. The client supplies an
organization-encrypted cipher and rewrapped attachment keys. A D1 transfer
record and a frozen source cipher let the scheduled handler resume an
interrupted R2 copy or source cleanup. The transfer waits for source preparation
and uses a D1 lease so cleanup and retries cannot process it concurrently.
`PUT /api/ciphers/share` applies the same transfer to a selected group of
personal ciphers. As with Vaultwarden, a failed item can leave earlier items
from the request already shared.
`POST /api/ciphers/import-organization?organizationId=...` accepts encrypted
ciphers, collections, and collection relationships for an owner or admin with
full collection access. Existing collection IDs are reused. Each request is
bounded to 100 ciphers and 100 collections. A D1 import record lets the
scheduled handler finish an interrupted publish after cipher data is staged in
the organization Durable Object. Organization and account deletion first settle
pending transfers and imports.
Organization metadata and public-key reads, owner edits, and global collection
listing are available for client administration screens. Owners and admins with
full collection access can export encrypted organization collections and ciphers.
Owners and admins can rename collections and delete empty ones. Only an owner
can delete an organization, with a master-password check. Deletion marks the
organization in D1, fences and clears its Durable Object, then removes D1 rows;
the scheduled handler retries interrupted cleanup.
An owner or admin can invite a member, then confirm the accepted membership
using the client-wrapped organization key. Pending members have no vault
access. Confirmed members see only assigned collections; removal revokes access
on the next request. Set `ORG_INVITATION_EMAILS_ENABLED=true` to send signed
seven-day invite links through the native Cloudflare Email Service binding.
Set `APP_URL` to the canonical HTTPS vault origin and `EMAIL_FROM` to a verified
sender before enabling it. This switch is off by default. The link opens the bundled web vault's
acceptance screen. An unregistered invitee may create an account with the
signed token even while public registration is disabled. The invited email is
then marked verified; the invitee accepts before the owner can confirm the
organization key. Failed delivery leaves the invitation pending so an owner
can resend it. With mail disabled, an already registered account with a public
key may still be added as an accepted member for owner confirmation. Regular
members have read-only shared item access. Owners and admins can view member details
and change a regular member's collection assignments. Removing an assignment
immediately blocks shared cipher and attachment reads through that collection.
Owners and admins can create groups, assign members and collections, and grant
collection access through group membership. Group changes update the
organization revision and notify members. The group API follows Vaultwarden's
list, details, create, update, and delete routes. Directory sync still uses
collection external IDs for direct grants and also creates Cloudwarden groups
from SCIM user group records. Existing group external IDs are reused so an
owner can assign shared collections in the group console. Directory sync
removes only group memberships it created. An admin's group membership additions
remain manual; editing a group's collections preserves directory ownership of
unchanged members. An absent SCIM groups field leaves existing grants untouched.
Set `ORG_CREATION_USERS` to a comma-separated list of account emails to restrict
who can create organizations. An owner cannot delete their account while they
are the only active owner of an organization.

Optional SCIM directory sync runs on the five-minute scheduled handler when
`SCIM_DIRECTORY_URL`, `SCIM_TOKEN`, and `SCIM_ORGANIZATION_ID` are configured.
The source must be HTTPS and return complete, version-consistent SCIM `/Users`
pages with `urn:thecomputerplumbers:scim:directoryVersion`. The Worker validates
every page before changing memberships. It tracks directory identities in D1
and revokes only memberships created by this sync when an identity disappears,
is disabled, or changes email. It never revokes an owner. Set
`SCIM_INVITATIONS_ENABLED=true` to create pending memberships for directory
users. When `ORG_INVITATION_EMAILS_ENABLED=true` is also set, the sync creates
account stubs for unregistered users, sends signed invitation links, and
retries failed delivery. The recipient accepts before an owner confirms the
client-wrapped organization key. With email sending disabled, only accounts
that already have a public key become pending members, and those members are
ready for owner confirmation. A collection whose `externalId` matches a SCIM
group ID grants access to linked members in that group. The sync removes only
collection grants it created when group membership disappears; manual grants
remain. Members without a matching collection start without collection access
until an owner assigns it. Configure the URL, token, and organization ID as
Worker secrets in the intended environment. The token is sent only to the
configured HTTPS source, with redirects disabled.

Authenticated account deletion requires the master-password hash. It marks the
account as deleting in D1, which immediately blocks login and existing sessions,
then clears the account's Durable Object and removes attachment and Send objects
from R2. D1 removes the account last. A five-minute scheduled handler retries
interrupted cleanup. The vault object retains a deletion fence so an in-flight
request cannot repopulate it after cleanup.
For a lost master password, `POST /api/accounts/delete-recover` emails a
30-minute confirmation link without revealing whether the address has an
account. `POST /api/accounts/delete-recover-token` checks the signed token and
uses the same deletion pipeline. The token is bound to the current account
security stamp, cannot delete the last organization owner, and stops working
once deletion begins. This deletes the account; it cannot decrypt or restore
its vault.
`POST /api/accounts/password-hint` emails the saved hint, or says that no hint
was set. It returns the same response for unknown addresses and limits requests
by IP and email address. Hints are stored as plaintext in D1, so they must
never contain the master password.

This is an initial protocol implementation. Current clients may need routes or
response fields beyond the ones listed above. Client-specific features beyond the implemented routes still need explicit
compatibility checks. See the 2026.10 compatibility section below for the
current verified surface and boundaries. A browser flow has been tested, but mobile and desktop clients
have not been tested, so this cannot yet replace Vaultwarden.

The local smoke test runs against a real Wrangler Worker with disposable D1
and Durable Object state. It checks registration, prelogin, password login,
token rotation, encrypted item and folder sync, attachment upload/download,
TOTP and WebAuthn enrollment and login, recovery, password changes, text and file Send access,
account deletion, and account isolation. Run
`pnpm test:worker` after a build or changes to authentication and vault data.
The local smoke suite also checks the disposable R2 bucket directly to confirm
that permanent cipher deletion and personal vault purge remove attachment
objects after their Durable Object cleanup alarm runs.

A disposable Bitwarden CLI 2026.2.0 account was exercised against the current
Worker over local HTTPS. Password login, sync, encrypted item creation,
attachment upload, normal sync after upload, and encrypted attachment download
succeeded; the downloaded bytes matched the source. Attachment completion and
deletion advance the cipher revision so clients see changes on their next sync.
Generated download links use the canonical `APP_URL` origin. An earlier CLI run
also covered item editing, folders, trash, and restore. These checks do not
cover every client or API route.
The same CLI version also accepted a newly issued personal API key over a
disposable local HTTPS Worker and retained a locked account session. API-key
login does not unlock a vault by itself; the test account used placeholder
encrypted keys, so this check did not exercise client-side decryption.

Run `pnpm test:cli` against a disposable account to repeat a native-client
check. Set `BW_TEST_SERVER` to its HTTPS origin, `BW_TEST_EMAIL` and
`BW_TEST_PASSWORD` to the disposable credentials, and `BW_CLI_PATH` to the
Bitwarden CLI JavaScript executable. The script creates an isolated CLI profile,
then tests login, sync, encrypted item creation and editing, folder assignment,
attachment upload and byte-for-byte download, Trash, restore, and permanent
deletion. It logs out and removes its temporary profile. This passed locally
with Bitwarden CLI 2026.2.0 against the current Worker on 2026-10-06; a hosted
run remains pending.

The account revision endpoint includes organization Durable Object revisions,
so edits to shared ciphers trigger a client sync even when the personal vault
has not changed.

The bundled Vaultwarden web vault 2026.7.0 was rechecked in isolated Chrome
against a disposable HTTPS Wrangler Worker after the authentication changes.
Account creation, automatic sign-in, loading the vault, creating an encrypted
login item, and viewing it succeeded. This local proxy did not forward WebSocket
upgrades, so the run did not verify realtime notifications or device approval.
The upstream bundle also links
to `/css/vaultwarden.css` without shipping that stylesheet, so the build writes
one that hides the duplicate SSO email input.

## Bitwarden 2026.10 compatibility

The API advertises `2026.10.0` as its client compatibility version. Cloudwarden
is an independent implementation, not a deployment of the upstream Bitwarden
server. The version does not advertise every product or enterprise capability.

This update follows the [upstream 2026.10.0 release](https://github.com/bitwarden/server/releases/tag/v2026.10.0)
and its request/response models:

| Capability                         | Implementation and verification                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Temporary item sharing             | Type-2 Sends preserve encrypted `data`, encryption version 1, and `metadata.itemId`. New or changed source IDs must identify a visible, editable cipher with view-password access, outside Trash/archive and not an SSH key. Keeping an existing snapshot is allowed after its source disappears.                                                                                                             |
| Email-verified Sends               | Text, file, and item Sends support `authType: 0` and a normalized comma-separated recipient list. `send_access` accepts `email`/`otp`, returns upstream `email_required`/`email_and_otp_required` errors, and sends simulated mail in local tests. OTP proofs expire after ten minutes, allow five attempts, and are consumed once inside the owner's Durable Object. Failed mail delivery cancels the proof. |
| Send authentication administration | Explicit password/none/email authentication transitions are honored. Password edits do not hash an already stored password again. Both `remove-password` and `remove-auth` remove all authentication, and changing a Send revokes existing access/download grants and OTP proofs.                                                                                                                             |
| Upload renewal                     | An owner can request the existing uncompleted file Send upload URL with `GET /api/sends/{id}/file/{fileId}`.                                                                                                                                                                                                                                                                                                  |
| Access-token lifetime              | The server setting below controls interactive client JWT claims, stored expiry, and `expires_in`, including refresh.                                                                                                                                                                                                                                                                                          |
| Collection access                  | Direct and group collection-management grants are retained. Management cannot combine with read-only or hidden-password restrictions. A collection manager can manage only assigned collections; access-all vault permissions alone do not grant collection management. The generated D1 migration adds `vault_collection_member.manage` with a false default.                                                |
| Equivalent domains                 | Settings and sync use upstream's 22 current global groups and stable IDs. User exclusions are marked in settings and filtered from sync. `excludeDomains=true` omits domains from sync.                                                                                                                                                                                                                       |
| Existing Password Manager flows    | Worker regressions cover login, account keys, personal/shared ciphers, attachments, folders, Sends, two-factor authentication, recovery, deletion, and isolation.                                                                                                                                                                                                                                             |

The feature state `pm-34203-temporary-item-sharing` is enabled because its
server-side checks and email access flow are implemented. Unsupported flags,
including forced v2 encryption and the new emergency-access SDK API, remain
disabled. The existing emergency-access API remains available.

This update does not add PAM, Secrets Manager, Access Intelligence reports,
upstream subscription/billing workflows, Teams/Slack integrations, an inbound
SCIM provisioning server or its discovery endpoints, or legacy U2F credential
migration. Organization policies and event-log persistence also remain outside
the implemented surface. These are not advertised as supported. Existing
SCIM-style directory **pull** synchronization is a separate feature.

`ACCESS_TOKEN_LIFETIME_SECONDS` is an optional server environment variable.
Set it in the selected environment's Wrangler `vars`, as a positive integer
number of seconds. Interactive web/browser/desktop/mobile/CLI sessions default
to 3,600 seconds; directory-connector sessions retain their 86,400-second
default and personal API-key sessions retain 3,600 seconds. The override does
not affect public Send tokens. Upstream recommends at least 600 seconds because
clients refresh early. A changed setting affects new access tokens and refreshes;
already issued tokens retain their recorded expiry.

Bitwarden CLI **2026.10.0** passed real encrypted login, sync, item editing,
folder assignment, attachment upload and byte-for-byte download, text Send
creation/recipient decryption, Trash, restore, and permanent deletion against a
disposable local HTTPS Worker. The test uses real encrypted account keys and a
trusted local test certificate. It creates no remote accounts or real mail.
Repeat it with an externally installed CLI and OpenSSL available:

```sh
BW_CLI_PATH=/path/to/@bitwarden/cli/build/bw.js pnpm test:cli:local
```

The runner checks version 2026.10.0 by default; set `BW_CLI_VERSION` when
intentionally testing another installed release. All account data, TLS keys,
D1/DO/R2 state, and CLI profiles are disposable. On failure it retains local
Worker diagnostics for investigation.

The pinned Vaultwarden web vault remains **2026.7.0**, the latest published
`bw_web_builds` release checked during this update. No unreleased archive is
substituted. Item-Send GUI support in that older bundle, and 2026.10 mobile and
desktop GUI flows, have not been verified; the new item-sharing API itself is
covered by Worker tests. Native-client and HTTP tests are evidence for their
specific flows, not a claim of complete parity with every upstream product.

## Account keys, settings, and recovery

`POST /api/accounts/key-management/user-key-id` records the ID of the account's
user key once, for clients that backfill it after login; sync then returns it
as `userDecryption.userKeyId` and as `masterPasswordUnlock.containedKeyId`. A
password or KDF change that names a different key ID is rejected.

`POST /api/accounts/key-management/rotate-user-account-keys` replaces the user
key. The request must carry every personal cipher, folder, Send, keyed
attachment, confirmed emergency contact, and PRF passkey; the KDF, email, and
public key must not change. The new data is first staged in the account's
Durable Object. D1 then takes the new wrapped keys, the emergency contact and
passkey key copies, and a new security stamp in one batch, and only after that
does the Durable Object apply the staged data in one transaction. D1 admits
one rotation per account at a time, and any authenticated request applies a
rotation that D1 committed but the Durable Object had not yet taken, so an
interrupted rotation completes rather than leaving the vault under the old
key. The vault rejects reads and writes for up to a minute while a rotation is
staged. All sessions end. Attachments stored without their own key block the
rotation, as they do in the official clients. Upgraded (signature-key)
accounts are not supported. `regenerate-keys` replaces the account key pair
only for accounts with no organization membership or emergency access grant.

`POST /api/accounts/verify-password` checks the master-password hash.
`PUT /api/accounts/avatar` stores a hex avatar color. `PUT /api/settings/domains`
stores custom equivalent domains and excluded global groups; Cloudwarden ships
no global equivalent-domain list. `DELETE /api/folders` and
`DELETE /api/folders/all` remove folders in bulk. `DELETE /api/devices/:id`
removes a device and ends its sessions. Push-token registration is accepted
and ignored because there is no push relay; clients use the notification hub.
`GET /api/hibp/breach` proxies Have I Been Pwned when the `HIBP_API_KEY` secret
is set and otherwise returns an error.

Emergency access follows the upstream flow: invite, accept, confirm, initiate,
approve or reject, then view or take over. Invitations are mailed with a signed
seven-day token when invitation mail is enabled; without mail, an existing
account with a public key is treated as having accepted. A recovery request is
approved automatically once its wait time (1 to 365 days) has passed, checked
on each emergency access request and by the scheduled handler. Every recovery
route reloads the grant and requires the grantee, the approved state, and the
granted type. A takeover sets a new password and wrapped key, ends the
grantor's sessions, removes their two-factor methods, and removes them from
organizations they do not own. An attachment link issued during an approved
view stays valid for its five minutes even if the grantor rejects in between.

Login passkeys (`/api/webauthn`, `/identity/accounts/webauthn/assertion-options`,
and the `webauthn` token grant) are stored separately from WebAuthn two-factor
keys, five per account. Registration and sign-in require user verification, a
single-use server-side challenge, the configured origin, and a user handle
matching the credential's account. As upstream, a passkey sign-in is not asked
for a second factor. PRF key sets are returned in the token response and sync
so the client can unlock without the master password. This flow has protocol
tests only; it has not been exercised with a real authenticator in the bundled
web vault.

## Organization administration

`GET /api/ciphers/organization-details?organizationId=` lists the shared
ciphers the caller can reach. `GET /api/organizations/:id/collections/details`
and `.../collections/:id/details` include user and group grants for owners and
admins. `POST .../collections/bulk-access` adds or updates grants on several
collections, and `POST /api/ciphers/bulk-collections` adds or removes
collections on several ciphers with the same checks as the single-item route.
Policies are not enforced: the policy list is empty, each type reads as
disabled, and saving a policy is rejected rather than accepted without effect.
No event log is recorded, so event routes return an empty list.

Owners and admins can be invited and assigned as well as members. Only an
owner can invite, change, or remove an owner, and an organization keeps at
least one confirmed owner. Invitations keep the read-only and hide-passwords
choice for each collection and the selected groups. Saving a collection with
`users` or `groups` replaces that kind of grant; omitting a list leaves it
unchanged. Groups are saved from `name`, `collections`, and `users` alone.

The two-factor "get" routes return a `userVerificationToken`, valid for fifteen
minutes and bound to the account's security stamp. The change that follows can
present it in place of the master-password hash, as current clients do.

Bank account, driver's license, and passport items are stored and returned
with their type-specific data.
