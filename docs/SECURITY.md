# Security model

What the platform defends against, how, where the code is, and what is knowingly left open. Every
control below has a test; the file names are given so claims can be checked.

## Trust boundaries

| Boundary                   | Untrusted input                         | Defence                                                                   |
| -------------------------- | --------------------------------------- | ------------------------------------------------------------------------- |
| Browser → web/API          | requests, cookies, headers              | sessions, CSRF origin guard, rate limits, validation (zod on every route) |
| Tenant → tenant            | another workspace's ids                 | workspace guard + workspace-scoped queries on every route                 |
| Crawler → internet         | company sites, ATS APIs, search results | SSRF-hardened fetcher, size/time/content-type limits, never executed      |
| Scraped text → AI model    | job postings, career pages              | fenced as data, schema-validated, grounded, no URLs accepted              |
| Ops → operations endpoints | bearer token holder                     | token, constant-time compare, disabled when unset                         |

## Authentication and sessions (`apps/api/src/auth`)

- Passwords: **Argon2id** (19 MiB, t=2, p=1), per-hash salt, parameters in the hash so they can be raised;
  silent re-hash on login; 12–128 character policy; unknown accounts burn the same CPU (no timing oracle).
  Tests: `password.service.test.ts`, `auth.e2e.test.ts`.
- Sessions: 256-bit random token, **only its SHA-256 is stored**; HttpOnly, `SameSite=Lax`, `Secure` in
  production; absolute (7 d) and idle (24 h) expiry; rotation with a 30 s grace; fresh session on login (no
  fixation); logout revokes server-side. Tests: `auth.e2e.test.ts`, `security.e2e.test.ts` (cookie flags).
- CSRF: `SameSite=Lax` plus an `Origin`/`Referer` guard on every state-changing request.
- Brute force: per-IP limit on sign-in/sign-up (Redis-backed, shared across replicas) **and** a per-account
  lockout (default 10 failures → 15 min, `429` + `Retry-After`), counting unknown addresses too so lockouts
  do not reveal which accounts exist. Trade-off: an attacker who knows an address can lock it out for 15
  minutes; the lock does not extend while locked. Tests: `rate-limit.e2e.test.ts`, `security.e2e.test.ts`.
- Sign-up can be closed (`REGISTRATION_ENABLED=false`).

## Authorization and tenancy

- **Every** workspace-owned table carries `workspace_id`; every API controller (except authentication,
  health, the signed export link and the token-guarded ops endpoints) is behind `WorkspaceGuard`, which
  resolves the caller's membership from the database on **every request** and enforces the route's minimum
  role (`VIEWER` < `MEMBER` < `ADMIN` < `OWNER`).
- Services scope every lookup by `workspaceId`. Another workspace's record is a **404**, never a 403 (no
  existence oracle); naming a workspace you do not belong to in `X-Workspace-Id` is a 403 and is audited.
- Verified, not assumed: `security.e2e.test.ts` walks **34 id-based routes** (read, write, delete, enqueue)
  as a second workspace — with and without naming the victim's workspace — and asserts 404/403 and that
  nothing changed; it also asserts that no list endpoint returns foreign rows, that a viewer cannot write,
  a member cannot delete, and that **every controller class uses the workspace guard** (a new controller
  that forgets it fails the build).
- Background jobs re-validate: an export's project must still exist in the export's workspace; exports,
  matches and monitoring read and write only rows of their own workspace.

## Crawler SSRF (`packages/enrichment/src/security`)

The `SafeFetcher` is the only code that fetches crawled URLs, and every hop (including redirects) is:

1. syntactically validated (http/https only, no credentials, ports 80/443, public DNS name — IP literals,
   `localhost`, `.internal`, single-label hosts refused);
2. checked against robots.txt (`PoliteFetcher`) and rate-limited per registrable domain (Redis);
3. DNS-resolved with **every** answer required to be public. Blocked: loopback, RFC 1918, CGNAT, link-local
   (cloud metadata `169.254.169.254`), IPv6 ULA/link-local/site-local/multicast/6to4/Teredo, reserved space;
   IPv4-mapped and NAT64 forms are unwrapped; anything unparseable fails closed;
4. connected to **the validated IP** (the socket's `lookup` is pinned), so DNS rebinding between check and
   connect is impossible.

Responses are limited in time, redirects (5, no HTTPS→HTTP downgrade), decoded size (compression bombs),
content types (allow-list), and `Content-Disposition: attachment` is refused. ATS/search/AI providers use
fixed hosts with board keys restricted to `[A-Za-z0-9_.-]`, `redirect: 'error'`, timeouts and size caps.
Tests: `packages/enrichment/test/security.test.ts` (rebinding, mixed records, redirects, private ranges, bombs).

## Downloads (`apps/api/src/exports`)

Files live in object storage under keys the user never sees. `GET /exports/:id/download` needs a session in
the export's workspace and returns a link signed with HMAC-SHA256 (`EXPORT_LINK_SECRET`) over
`export id + expiry`, valid 60 s, unusable for another export, bound to a far-future expiry check, served
with `Cache-Control: no-store`, `Content-Disposition: attachment`, `nosniff`. Storage keys are validated
against traversal. Spreadsheet cells starting with `= + - @` (even after whitespace) are neutralised in CSV
and XLSX. Tests: `exports.e2e.test.ts`, `exports.test.ts` (worker), `packages/exports`, `packages/storage`.

## AI and prompt injection (`packages/intelligence`)

Scraped text is placed in `<untrusted_…>` blocks with angle brackets stripped; the system prompt declares it
data; postings that address an AI ("ignore previous instructions…") skip the AI entirely; answers are forced
tool calls re-validated by zod (bounded numbers are **rejected**, not clamped; no schema has a URL field and
strings containing URLs are rejected); skills, quotes, years and titles must be grounded in the posting; AI
output only ever adds to rule-derived values, and salary is never taken from the AI. Tests:
`packages/intelligence/test`.

## Secrets and configuration

- Validated at start-up (`packages/config`); in production the API/worker **refuse to start** with an http
  origin, insecure cookies, a missing/short link secret or ops token, or no crawler contact.
- Nothing secret is logged: request logs redact cookies, authorization, tokens, passwords, signatures
  (`LOG_REDACT_PATHS`, shared by API and worker); error responses never carry stacks or internals; Sentry
  events are scrubbed of cookies, bodies, query strings, users and e-mail addresses before they leave.
- Secrets are environment variables only; `.env*` are git-ignored and excluded from images (`.dockerignore`).
  Containers run as the unprivileged `node` user, read-only root filesystem, no capabilities, no new
  privileges (`docker-compose.prod.yml`).

## Rate limiting

Global per-client limit (`RATE_LIMIT_PER_MINUTE`, default 600/min) and a stricter one on sign-in/sign-up,
counted in Redis (shared by replicas; degrades to per-process counting if Redis is down — never to "no
limit"). Behind proxies set `TRUST_PROXY_HOPS` to the true number of proxies; a larger value lets a client
forge its address.

## Audit log (`audit_events`)

Append-only, not linked by foreign keys (it outlives users/workspaces). Records: registration, every sign-in
success/failure/lockout, logout, refused workspace access and refused role (filed under the **targeted**
workspace so its admins see attempts), and the successful use of sensitive routes (export create/download,
project delete, run start/cancel, company/schedule monitoring changes, duplicate-review merge/dismiss,
website approve/reject), each with actor, workspace, address, user agent and the **request id**. Never holds
passwords, tokens, cookies or whole e-mail addresses (failed sign-ins store a hash prefix). Readable by
workspace admins at `GET /api/v1/audit-events`; deleted after `AUDIT_RETENTION_DAYS`.

## Known gaps and accepted risks

1. **CSP allows `'unsafe-inline'` scripts/styles** (Next.js bootstrap). Fix: per-request nonces. XSS is
   otherwise mitigated by React escaping, no `dangerouslySetInnerHTML`, HttpOnly sessions.
2. **No MFA, no password reset, no e-mail verification** — there is no mail provider yet. Do not run an open
   public sign-up in production until these exist (use `REGISTRATION_ENABLED=false` or invite-only).
3. **No workspace invitations/member management API** in this release; memberships are created by operators.
4. **Redis and Postgres are single instances** in the shipped stack (no HA, no TLS on the private network).
5. **Account lockout can be used to annoy a known user** (see above).
6. The in-memory fallback of the rate limiter is per process while Redis is down.
7. Web error reporting (browser Sentry) is not integrated; server-side only.
8. Dependency advisories are checked in CI (`pnpm audit --prod`, high+); transitive low/moderate findings
   are reviewed manually.

Report vulnerabilities privately to the maintainers; do not open public issues for them.
