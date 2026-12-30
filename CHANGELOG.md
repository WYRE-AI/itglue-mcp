## [Unreleased]

### Changed

- Node HTTP transport refuses to start when CONDUIT_S2S_SECRET is shorter than 32 characters.

- Require a valid X-Gateway-S2S header on the Cloudflare Workers /mcp route by default; refuse requests when CONDUIT_S2S_SECRET is unset unless MCP_ALLOW_INSECURE_DEV=1. Restrict CORS: no Access-Control-Allow-Origin by default, optional CORS_ALLOWED_ORIGINS allowlist. README: corrected Workers notes, removed the Workers deploy button, added Deployment models.

- **Docker image now runs on Node.js 26 (`node:26-alpine`); Node.js 22 is the minimum.** Node.js 20 reached end of life on 2026-04-30. This releases the Node 26 base image bump merged in #136.

- **`get_document` no longer needs `organization_id`.** Without it the document is read with
  IT Glue's `GET /documents/:id`, which returns the same fields as the nested route (name,
  `organizationId` and `organizationName`, folder, sections and published dates), so a caller
  that has only a document ID can show what it is and whose it is. With `organization_id` the
  nested `/organizations/:organization_id/relationships/documents/:id` route is still used.
  Both IDs must be positive integers; anything else is refused before a request is sent.

### Fixed

- **`create_document` no longer invites a duplicate when its content section fails.** The tool
  POSTs the document first and the content section second. If the section POST fails, including
  a 429 or a 503 with `Retry-After`, the write is never retried. The error now names the created
  document's ID and preserves the original error class name and any HTTP status. Because the
  section may already exist, the error directs callers to first check with `list_document_sections`
  on that ID and call `create_document_section` only if the content is absent. Calling
  `create_document` again would create a duplicate document.

- **`get_document` showed the assistant only the document's title.** Since the SEP-1865
  content/structuredContent split, its text content was `Retrieved document "<name>".` and the
  document itself sat only in `structuredContent`, which assistants such as Claude don't read. This
  is the same failure WYREAI-527 fixed for `autotask_get_ticket_details`.
  - The text now has that summary line followed by the document record as JSON. The UI-only
    `_card` is left out: its sections are a preview of the same body.
  - When IT Glue doesn't embed the body, the text says to call `list_document_sections`.
  - Because the body is back in the text, the untrusted-content boundary wraps it again; it had been
    wrapping only the title.
  - `structuredContent` and the card are unchanged.

- **The HTTP transport no longer exits on a malformed request (WYREAI-741).** The request
  target was parsed against the client-supplied `Host` header, and a value that does not parse
  (or a target such as `//`) threw inside the request listener before authentication. The
  target is now parsed against a fixed base, so `Host` is no longer consulted, and a target
  that still cannot be parsed gets a `400` JSON response while the server keeps running.

- **`search_documents` returned every document for a name search.** With the folder-inclusive
  listing (`filter[document_folder_id]=null`), IT Glue ignores `filter[name]` and returns every
  document in the organization. The handler only fell back to its client-side "contains"
  match when the response was empty, so the whole unfiltered list was returned as the search
  result. It now also falls back when any returned document name does not contain the requested
  name (`nameFilterWasIgnored`). An honoured exact match still returns without a second request.
  The choice between IT Glue's paging and the fallback's paging is made from page 1 for every
  page of a search, so paging never mixes the two (a later page fetches page 1 once more to decide).

- **Rate-limited requests are retried once and say how long to wait.** A read (GET, HEAD or
  OPTIONS) that gets HTTP 429, or a 503 with `Retry-After`, is retried once when IT Glue sends a
  `Retry-After` of at most 10 s, after waiting that long. With no `Retry-After`, or a longer one,
  the error is returned at once (no invented backoff). A 429 error keeps the
  `IT Glue API error (429)` prefix and says `Try again in N s.` (60 s when IT Glue gives no
  `Retry-After`), and `ITGlueRateLimitError.retryAfterSeconds` holds the same N (at least 1).
  A 503 that carries `Retry-After` keeps it in the error (`IT Glue API error (503): Try again
  in N s.`). Writes (POST, PATCH, DELETE) are never replayed, because IT Glue does not document
  that a rate-limited or unavailable write had no effect: they fail at once with the wait in the
  error. Every attempt now has its own 60 s timeout (requests previously had none).

### Security

- Bump vite to 8.4.3 (via lockfile refresh) to fix CVE-2026-140097 / GHSA-p4f5-76q4-ffq7 in the dev server (WYREAI-2194).
- Upgrade busybox in the container image to 1.38.0-r13 or later (`apk upgrade --no-cache busybox busybox-binsh` in the runtime stage). This clears CVE-2026-124747 (high), CVE-2026-38753 and CVE-2026-38755 (medium), and CVE-2025-60876 (low), which the `node:26-alpine` base still ships as busybox 1.38.0-r9.
- **Cross-tenant elicitation/confirmation misroute (gateway mode).** The
  "server reference" used by elicitation helpers (`src/utils/elicitation.ts`
  — `elicitSelection` / `elicitText` / `elicitConfirmation`) was stored in a
  module-level `let _server: Server | null` singleton in
  `src/utils/server-ref.ts`, set synchronously per request via
  `setServerRef(server)` (called from `createMcpServer()` in
  `src/mcp-server.ts`) and read back later via `getServerRef()` — including
  after `await` gaps inside async tool handlers (e.g. after awaiting an IT
  Glue API call, before sending an elicitation/confirmation prompt back
  through "the" server).
  - **Impact:** in gateway (multi-tenant HTTP) mode — `AUTH_MODE=gateway` —
    a fresh `Server` instance is created per inbound request, so two
    concurrent tenant requests could race through the shared global: tenant
    A's request sets the ref and starts awaiting async work; before A
    resumes, tenant B's request runs and overwrites the module-level ref
    with B's server/transport; when A's awaited work resolves and it reads
    the ref back to call `elicitInput`, it gets B's server — so A's
    elicitation/confirmation prompt is sent down B's connection instead of
    A's (or vice versa, depending on timing). Same shared-mutable-state
    -across-await-gaps bug class as the credential-leak fixes in
    liongard-mcp#58, ninjaone-mcp#71, and the reference fix in
    halopsa-mcp#65, but in the server/transport routing subsystem for
    elicitation, not credential/token caching.
  - **Fix:** replaced the module-level singleton with an `AsyncLocalStorage<Server>`
    context (`runWithServerRef` for per-request transports — Node HTTP,
    Workers — and `bindServerRef` for the single-session stdio transport).
    `getServerRef()` now reads from the ALS context instead of a shared
    variable, so it is correctly scoped to the request that created it and
    survives arbitrary `await` gaps without observing a concurrent
    request's server. There is no module-level mutable server/transport
    state left in `src/utils/server-ref.ts`. Call sites updated:
    `src/mcp-server.ts` (`createMcpServer` no longer calls `setServerRef`),
    `src/index.ts` (Node HTTP handler wraps the connect/then/catch chain in
    `runWithServerRef`; stdio calls `bindServerRef` once at startup),
    `src/worker.ts` (Cloudflare Workers `handleMcp` wraps the
    connect/handleRequest chain in `runWithServerRef`). Unlike
    halopsa-mcp, this repo's gateway credentials are already passed as a
    per-call function parameter (`createMcpServer(credentialOverrides)`)
    rather than a second AsyncLocalStorage context, so no separate
    credential-isolation fix was needed here — only the server reference
    was affected.
  - **Regression test:** `src/__tests__/server-ref.test.ts` forces a
    deterministic interleave (a manually-resolved "gate" promise, not a
    timing stagger) where tenant A binds its server and suspends on an
    await gap, tenant B's entire request runs to completion in the
    meantime, and only then does tenant A resume and elicit. The test
    asserts by value which tenant's mock `elicitInput` actually received
    each message. Verified to fail with the exact predicted symptom
    (`expected 'tenant-B' to be 'tenant-A'`) against a reinstated
    module-singleton implementation, and to pass against the ALS-based fix.

- **Cross-tenant credential leakage (gateway mode) is now pinned shut by a
  regression test.** The leak itself was real in this server and was fixed in
  `889c6dd`, first released in v1.5.4: in gateway mode
  (`AUTH_MODE=gateway`) the Node HTTP entrypoint carried each request's
  credentials by *mutating `process.env`* —
  `process.env.ITGLUE_API_KEY = <X-ITGlue-API-Key header>`, plus
  `ITGLUE_BASE_URL` and `ITGLUE_REGION` — and then called `createMcpServer()`,
  whose `CallToolRequestSchema` handler resolved credentials via
  `getCredentialsFromEnv()`. `process.env` is process-global and a Node HTTP
  server interleaves concurrent requests, so two MSP customers hitting the same
  container could race through that global: tenant B's headers overwrote the
  environment while tenant A's request was still in flight, and A's tool call
  then authenticated — and returned data — against **B's IT Glue tenant**. The
  region and base URL leaked with the key, so a misrouted call could also cross
  a data-residency boundary (a US tenant's query issued against
  `api.eu.itglue.com`). The fix passed credentials as an argument —
  `createMcpServer(credentialOverrides)` — captured in that per-request server
  instance's closure, with no shared mutable credential state.
  - **What changed now:** that fix shipped without a test, so nothing stopped a
    later refactor from reintroducing it. `src/__tests__/credential-isolation.test.ts`
    adds three regression tests that force a deterministic hostile interleave
    (a manually-resolved gate promise, not a timing stagger) in which one
    tenant's entire request runs to completion inside another tenant's `await`
    gap, and assert **by value** which credential went out on which outbound
    request, with explicit negative cross-checks against both the other
    tenant's credential and an ambient `process.env` value. Coverage: API key
    and region isolation under a forced interleave; JWT isolation (the JWT is
    the higher-privilege credential — it overrides the API key in
    `authHeaders`, so a JWT crossing tenants is the worst version of this bug);
    and per-instance credential resolution across three servers built up front
    and invoked out of construction order.
  - **Verified to fail against the bug, not merely to pass against the fix.**
    With the pre-`889c6dd` shape reinstated (handler resolving
    `getCredentialsFromEnv()` instead of the passed credentials), all three
    fail with the exact leak signature —
    `expected 'env-fallback-key' to be 'tenant-a-key'`. Independently, hoisting
    the `sessionJwt` slot out of the `createMcpServer` closure to module scope
    (the other way this bug can return, since that slot is mutated by the JWT
    elicitation path) fails the JWT test with two outbound requests carrying a
    JWT where only one tenant supplied one. Both mutations were reverted; the
    suite is green.
  - Reported and fixed independently by @KameronTT and @DDePuy2015 in their
    forks of itglue-mcp. Their forks each found this leakage class on their
    own; that is what prompted this audit, which confirmed the fix was already
    present here but untested, and which produced the `page[size]` clamp below.
    The same pass documented the already-merged `create_document_image` removal
    (#99, contributed by @granthartley-brown), which had landed without a
    changelog entry despite being a breaking change for callers.

### Changed

- **API-key-first document folder access (JWT now an optional fallback):**
  ([#55](https://github.com/wyre-technology/itglue-mcp/issues/55),
  [msp-claude-plugins#134](https://github.com/wyre-technology/msp-claude-plugins/issues/134))
  - `search_documents` now defaults to a folder-inclusive listing when no
    `document_folder_id` is supplied: it sends
    `filter[document_folder_id]=null` (which returns ALL documents, foldered
    ones included), retries with the `filter[document_folder_id][ne]=` form if
    the tenant's API rejects that (400/422), and only then degrades to the
    legacy root-only listing — keeping the root-level-only warning for that
    case. Each returned document carries its `documentFolderId`, so folder
    membership is visible in the results. Explicit `document_folder_id`
    searches are unchanged.
  - `list_document_folders` tries the API key first (organization-relationship
    path, then the top-level `/document_folders?filter[organization_id]=` form
    if that 404s — IT Glue's public Document Folders resource is rolling out
    across tenants through 2026 and may be exposed either way). The JWT client
    is now only a fallback for tenants whose API key is rejected (401/403/404),
    with the existing 401 JWT-cache-clear behavior retained.
  - `create_document`'s name-based folder picker uses the same API-key-first,
    JWT-fallback enumeration; the URL/ID folder prompt remains the last resort.
  - Tool descriptions, error messages, and the README no longer describe the
    JWT as a requirement for folder operations — it is an optional fallback,
    only needed if your tenant's API key can't access Document Folders yet. All
    JWT plumbing (`ITGLUE_JWT`, `X-ITGlue-JWT`, runtime paste) is unchanged.
- **Publishing:** releases now publish `@wyre-technology/itglue-mcp` to the GitHub
  Packages npm registry (`npmPublish: true`; `publishConfig.registry` was already
  set to `https://npm.pkg.github.com`).

### Added

- **`update_document` and `delete_document`.** `update_document` renames a
  document with `PATCH /documents/:id` (name only). IT Glue's developer docs
  mark `document_folder_id` as not permitted on PUT/PATCH, so this tool does
  not move documents between folders or to the organization root.
  `delete_document` permanently deletes a document and its sections through
  the bulk-destroy endpoint `DELETE /documents` (JSON:API body; there is no
  `DELETE /documents/:id`). `ITGlueClient.delete` accepts an optional JSON:API
  body for that bulk-destroy shape. Prefer `archive_document` when the
  document may be needed again.
- **Interactive document card via MCP Apps (SEP-1865).** `get_document` results now
  render as an interactive card in MCP Apps hosts (Claude Desktop/web, and other
  hosts advertising the `io.modelcontextprotocol/ui` extension), instead of a wall
  of JSON. The card shows the document name, organization, folder, archive state,
  key dates, and a short plain-text preview of the document's sections. IT Glue is
  a documentation system, so the card is read-only — there is no in-card write
  round-trip. Non-App hosts are unaffected: the tool's JSON payload is unchanged
  apart from a new `_card` field.
  - The renderable tool advertises the UI via `_meta` (`ui/resourceUri`, plus the
    nested `ui.resourceUri` form) pointing at a new `ui://itglue/document-card.html`
    resource served as `text/html;profile=mcp-app`. The card HTML is a
    self-contained vite single-file bundle embedded at build time
    (`src/generated/document-card-html.ts`, committed), so it serves identically
    from stdio, Node HTTP, and the fs-less Cloudflare Workers runtime. The server
    now declares the `resources` capability and answers `resources/list` /
    `resources/read` (`src/resources.ts`).
  - The card is neutral by default (system fonts, no vendor identity, no external
    fetches) and brandable via `window.__BRAND__` injection or `MCP_BRAND_*` env
    vars (`MCP_BRAND_NAME`, `MCP_BRAND_LOGO_URL`, `MCP_BRAND_PRIMARY_COLOR`,
    `MCP_BRAND_ACCENT_COLOR`, `MCP_BRAND_BG`, `MCP_BRAND_TEXT`): at serve time the
    server replaces the card's BRAND_INJECT marker with an inline, `<`-escaped
    `window.__BRAND__` script, so self-hosters can theme the card without
    rebuilding. No brand configured = HTML served unchanged.
  - The card payload builder is best-effort: a failed section fetch degrades the
    card (or drops it) without affecting the tool result. 20 new contract tests in
    `src/__tests__/mcp-apps.test.ts` pin the `_meta` advertisement, the `ui://`
    resource wire shape, the neutral-default/brand-injection behavior, and the
    card normalization.
- **Locations tools:** `search_locations`, `get_location`, `create_location`, and
  `update_location` for IT Glue's built-in Locations entity (physical
  addresses/sites). Locations carry an organization's address fields and phone
  number, which previously could not be retrieved through the server — the only
  paths were `get_organization` (no address/phone) and `search_flexible_assets`
  (custom assets only). `search_locations` mirrors `search_configurations`
  (org-scoped, with the same "search by org name" elicitation fallback) and
  filters by name, city, region, or country; the write tools accept the full
  address/phone field set. API-key scope is sufficient — no JWT required.

### Removed

- **BREAKING: the `create_document_image` tool is gone.** It shipped in
  [#97](https://github.com/wyre-technology/itglue-mcp/pull/97) wrapping
  `POST /documents/{id}/relationships/document_images`. That path was inferred
  rather than confirmed and returns 404 against the public IT Glue API, so the
  tool could never have succeeded — every call failed. It was removed in
  [#99](https://github.com/wyre-technology/itglue-mcp/pull/99) rather than left
  advertised in `tools/list` as a tool that always errors. **If you call
  `create_document_image`, that call now returns
  `Unknown tool: create_document_image` instead of a 404.** There is no replacement: document images are a real IT Glue
  resource (the web editor creates them, storing a relative
  `/{org_id}/docs/{doc_id}/images/{image_id}` path in the section HTML that the
  renderer swaps for a signed S3 URL on read), but the editor appears to use an
  internal endpoint — no route on the documented public API creates one. Use
  `create_attachment` for file attachments, or reference externally-hosted
  images by absolute URL in document section HTML.

### Fixed

- **`search_organizations` and `search_documents` silently required an exact
  organization/document name.** IT Glue's `filter[name]` matches these two
  resources EXACTLY, not partially — unlike `search_configurations`,
  `search_locations` and `search_passwords`, whose `filter[name]` genuinely
  does a case-insensitive contains match. A caller searching for "Acme" got
  nothing back unless it supplied the organization's or document's full
  stored name, even though both tools' own descriptions promised a "partial
  match". Both handlers still send the cheap exact-match query first — the
  fast, correct answer whenever the caller already has the exact name — and
  only fall back when that comes back empty, walking a broader listing without
  the exact-name filter and matching `name` client-side as a case-insensitive
  substring (`searchByNameWithFallback()`), capped at 5 pages of 1,000 records
  so a name that matches nothing doesn't walk an entire multi-thousand-record
  account. The result carries a note whenever this fallback path was used
  (and whether it was capped). For `search_documents`, the existing
  folder-scope note (root-level vs folder-inclusive) is now derived from
  whichever attempt actually produced the fallback's data rather than the
  primary (empty) request's attempt, so it can no longer describe a folder
  scope the returned documents don't actually have.

- **`search_passwords` could hand back plaintext secrets.** The handler asks IT
  Glue not to send them (`show_password=false`), but that is a request, not a
  guarantee: it sits one refactor away from being dropped, and a tenant or API
  version that ignores the flag would spill every matched secret into the
  model's context in a single bulk listing — the blast radius of a list call,
  not a lookup. The test that claimed to cover this ("never returns a password
  value even if the API sends one") used a fixture containing no password, so it
  passed against a handler that had no redaction whatsoever. `search_passwords`
  now strips the value on the way out via `stripPasswordValues()`, regardless of
  what came back; `get_password` — the deliberate, one-id-at-a-time read path —
  still returns it, and a test now pins that asymmetry.

- **The account-wide-search warning disappeared exactly when it was needed.**
  The organization filter is applied under `if (orgId)` while the warning added
  in the previous release was gated on `orgId === undefined`. A falsy-but-present
  id fell straight through the gap — `organization_id: 0`, or the `NaN` produced
  by `Number(<non-numeric id>)` after an elicited organization lookup — dropping
  the scope *and* suppressing the warning, which is precisely the silent
  account-wide search the warning exists to prevent. Both now derive from the
  filter that actually went out, through a single `unscopedSearchNoteFor()`
  helper, so the two can no longer drift apart. Regression tests cover the
  falsy-id case for all three search tools.

- **The same warning misattributed its own cause.** It stated the client "could
  not be asked" for an organization even when the user *had* been asked, *had*
  answered, and the org-name lookup had simply matched nothing — pointing the
  reader at a gateway elicitation problem that wasn't there. The handler cannot
  distinguish "could not ask" from "asked, and nothing matched", so the note now
  says what happened without guessing why.

- **A scoped search silently became an account-wide one whenever the client
  couldn't be asked for an organization.** `search_passwords`,
  `search_configurations` and `search_locations` try to narrow themselves by
  eliciting an organization name when `organization_id` is omitted. Every
  helper in `src/utils/elicitation.ts` ends in a bare `catch {}` returning
  `null`, which collapses four distinct outcomes — no server bound, client
  doesn't support elicitation, user declined, user answered — into one. On any
  client without elicitation support, and through the MCP gateway (which does
  not proxy server-initiated requests at all), the prompt is never delivered,
  the handler drops the organization filter, and the query widens to the whole
  account. A caller asking for "the VPN password for Acme" got an arbitrary
  page drawn from every organization and reasonably reported that the entry did
  not exist — indistinguishable, from the outside, from the entry genuinely
  being absent. The query still runs (`organization_id` is legitimately
  optional, and an account-wide search is a real use case), but an unscoped
  result now carries `unscopedSearchNote()`: it states that ALL organizations
  were searched, gives the page/total counts so a 50-of-4,000 slice can't be
  mistaken for the whole picture, says explicitly that an empty result is not
  proof of absence, and points at `search_organizations` +
  `organization_id` to narrow it. Separately, the swallowed failure is now
  logged to stderr with its reason, so a dropped prompt leaves a trace instead
  of being undiagnosable — it was previously invisible at every layer.

- **The password tools had no effective test coverage — the suite was green
  because the "tests" tested their own mock.** The five cases under
  `describe("search_passwords")` / `describe("get_password")` in
  `src/__tests__/index.test.ts` mocked `fetch`, then called `fetch` *directly*
  and asserted on the payload the mock had just been handed. The
  `search_passwords` / `get_password` handlers were never executed, so nothing
  about the real request — the URL, the JSON:API filter keys, the
  `show_password` flag, error propagation — was covered, and a regression in
  either handler could ship with a fully green suite. The tell: the handler
  names appeared only as `describe()` strings, never as a call. Replaced with a
  `Password tools (round-trip)` block that drives the REAL server over an
  `InMemoryTransport` pair (the idiom already used by the locations and
  document-folder suites), covering: organization scoping and the forced
  `show_password=false` on list calls, name/username/category filter
  pass-through, `show_password` defaulting to true on `get_password` and
  honouring an explicit `false`, the missing-`id` guard, and an IT Glue 404
  surfacing as an error rather than an empty result. Eleven real tests replaced
  five hollow ones and, for the first time, gave the handlers real coverage.

- **The same hollowness ran through the rest of the suite: 14 of 25 tools had
  no test that executed them.** The pattern was uniform — mock global `fetch`,
  then call `fetch` *directly* and assert on the payload the mock had just been
  handed, so the handler never ran and the test could not fail. The purest case
  was `describe("Request Headers")`, which built a headers object, passed it to
  `fetch`, and asserted the mock had captured those same values; it never
  touched `ITGlueClient.authHeaders()`. Measured before this change: 25 tools
  defined, 11 with a real `client.callTool` round-trip test, 14 with none, and
  27 hollow tests. All 25 tools now have real round-trip coverage through the
  in-memory transport idiom, and every conversion was mutation-checked —
  deliberately breaking each handler makes its new test fail. New
  `Core tools (round-trip)` covers the organization, configuration,
  flexible-asset and health-check tools; new
  `Document section tools (round-trip)` covers the section CRUD,
  `publish_document` and archive/unarchive. `Unknown Tool Handling` asserted
  `knownTools.length === 9` against a list literal the test itself wrote while
  the server registered 25, and now drives the server instead, checking that
  every advertised tool reaches a real branch rather than the unknown-tool
  default. Tests that were purely circular were deleted outright rather than
  rewritten: a test that cannot fail is worse than no test, because it buys
  false confidence.

- **One hollow test asserted the opposite of the shipped behaviour, and nothing
  caught it.** "should include resource relationship in document section
  payload" expected `create_document_section` to send a
  `relationships.resource` binding. The handler deliberately does not: IT Glue
  stores the section kind in the `resource_type` *attribute*, and a
  relationships binding is rejected with a 400 for a missing `resource_type`
  (verified live 2026-04-23, per the handler's own comment). Because the test
  only ever inspected a payload it had constructed itself, the contradiction
  between the test's claim and the code's behaviour sat there undetected. It is
  replaced by a test that pins the real payload — `resource_type` present, no
  relationships member — for both the `heading` and `text` mappings.

- **`search_documents` no longer inlines document bodies, which made foldered
  organizations hang.** ([#55](https://github.com/wyre-technology/itglue-mcp/issues/55))
  IT Glue's documents LIST endpoint embeds each document's full sectioned body
  under `content` (~90% of the payload). After the folder-inclusive default
  landed, an org-wide `search_documents` returned *every* document — each with
  its full body — so a heavily-foldered org (e.g. 1,100+ documents) produced a
  multi-megabyte response that exceeded the MCP client's limit and appeared to
  hang with no error (subfolders enumerated fine, but viewing the documents
  inside them failed). `search_documents` now strips the body from every result
  (an 84% size reduction on a representative page) and returns metadata only —
  `name`, `documentFolderId`, `resourceUrl`, timestamps, etc. Full bodies remain
  available through `get_document` and `list_document_sections`. Applies to both
  the folder-inclusive default and explicit `document_folder_id` searches.
- **GitHub Packages auth:** `.npmrc` now reads a `read:packages` token from
  `NODE_AUTH_TOKEN`, and the README install instructions document the required
  `export NODE_AUTH_TOKEN=$(gh auth token)` step so consumers can install the
  published `@wyre-technology/itglue-mcp` package (and any `@wyre-technology/*`
  packages) without a 401 from `npm.pkg.github.com`. Note: unlike the other Wyre
  MCP servers, this one has no private runtime SDK dependency, so the one-click
  deploy buttons were never affected by the build-time 401.
- **An over-large `page_size` failed the whole call instead of being clamped.**
  Every paginated tool advertises "max 1000" in its input schema, but a schema
  description is a hint, not a constraint — nothing stopped a model from asking
  for `page_size: 5000`, which went out as `page[size]=5000` and was rejected by
  IT Glue, so the caller got an opaque API error rather than a large page.
  `page[size]` is now clamped by `clampPageSize()` at the single point where it
  is serialised onto the query string (`ITGlueClient.request`), so no call site
  can bypass it — including `create_document`'s folder picker, which hard-codes
  1000. Values above `MAX_PAGE_SIZE` (1000) clamp down to it and fractional
  values floor to an integer; values that are not a usable page size (0,
  negative, `NaN`, `Infinity`, non-numeric, absent) now omit the parameter
  entirely so IT Glue applies its own default. The previous truthiness check
  (`if (pageObj.size)`) already dropped `0` and `NaN`, but forwarded negatives,
  `Infinity`, non-numeric values, and fractional sizes verbatim. `clampPageSize`
  and `MAX_PAGE_SIZE` are exported for callers that want the same bound.
- **`list_document_folders`' undocumented second lookup path is now labelled as
  a probe.** The fallback to a top-level `GET /document_folders` is not a
  documented route — the developer docs describe the nested
  `/organizations/:id/relationships/document_folders` routes and a top-level
  bulk `PATCH`, but no top-level GET index. It is attempted only after the
  documented route 404s, and any 401/403/404 from it returns `null` so the
  caller falls through to the honest JWT-fallback message rather than surfacing
  an API error. Comment only; no behaviour change.

## [1.5.3](https://github.com/wyre-technology/itglue-mcp/compare/v1.5.2...v1.5.3) (2026-04-07)


### Bug Fixes

* **ci:** deploy :latest tag, force revision via env var bump ([22fbae2](https://github.com/wyre-technology/itglue-mcp/commit/22fbae2fe71eca8fde7cfd9944c826f6bb550189))

## [1.5.2](https://github.com/wyre-technology/itglue-mcp/compare/v1.5.1...v1.5.2) (2026-03-31)


### Bug Fixes

* **deploy:** replace node_compat with nodejs_compat for Wrangler v4 ([b9d580d](https://github.com/wyre-technology/itglue-mcp/commit/b9d580d2e2d9b0848256c0c0146e988bbb92fe95))

## [1.5.1](https://github.com/wyre-technology/itglue-mcp/compare/v1.5.0...v1.5.1) (2026-03-25)


### Bug Fixes

* **tools:** add document folder ID filter to search_documents ([747c448](https://github.com/wyre-technology/itglue-mcp/commit/747c448a027bf9d17dcb48e031a45c0122f1d035)), closes [wyre-technology/msp-claude-plugins#40](https://github.com/wyre-technology/msp-claude-plugins/issues/40)

# [1.5.0](https://github.com/wyre-technology/itglue-mcp/compare/v1.4.0...v1.5.0) (2026-03-10)


### Features

* **elicitation:** add MCP elicitation support with graceful fallback ([#2](https://github.com/wyre-technology/itglue-mcp/issues/2)) ([a134ce7](https://github.com/wyre-technology/itglue-mcp/commit/a134ce7e6c55bf7a738e14c0464f22190bfe2a24))

# [1.4.0](https://github.com/wyre-technology/itglue-mcp/compare/v1.3.0...v1.4.0) (2026-03-09)


### Features

* **tools:** add Document Sections API tools ([#1](https://github.com/wyre-technology/itglue-mcp/issues/1)) ([61c6bcf](https://github.com/wyre-technology/itglue-mcp/commit/61c6bcf14a114724b32e76185ea197f645428b3f)), closes [wyre-technology/msp-claude-plugins#34](https://github.com/wyre-technology/msp-claude-plugins/issues/34)

# [1.3.0](https://github.com/wyre-technology/itglue-mcp/compare/v1.2.8...v1.3.0) (2026-03-05)


### Features

* **tools:** add list_flexible_asset_types tool ([c0b4831](https://github.com/wyre-technology/itglue-mcp/commit/c0b4831a2e71acf28d8712e6fc49accfecc76516))

## [1.2.8](https://github.com/wyre-technology/itglue-mcp/compare/v1.2.7...v1.2.8) (2026-03-05)


### Bug Fixes

* **documents:** revert to correct /relationships/documents endpoint + 404 error guidance ([f4f973d](https://github.com/wyre-technology/itglue-mcp/commit/f4f973d3a87d65fcc80027c39250438003c763e4))

## [1.2.7](https://github.com/wyre-technology/itglue-mcp/compare/v1.2.6...v1.2.7) (2026-03-05)


### Bug Fixes

* **documents:** use top-level /documents endpoint instead of /relationships path ([09b1671](https://github.com/wyre-technology/itglue-mcp/commit/09b1671297c1d1c7ebcc20b0879a2d99209c9768))

## [1.2.6](https://github.com/wyre-technology/itglue-mcp/compare/v1.2.5...v1.2.6) (2026-03-04)


### Bug Fixes

* grant contents:write to Docker job for release asset upload ([550fdd6](https://github.com/wyre-technology/itglue-mcp/commit/550fdd6eba84a39d5dadc0647ce503a50a30dc2f))

## [1.2.5](https://github.com/wyre-technology/itglue-mcp/compare/v1.2.4...v1.2.5) (2026-03-04)


### Bug Fixes

* strip org scope from MCPB bundle filename ([66f2479](https://github.com/wyre-technology/itglue-mcp/commit/66f2479a93066d2a015e24dc3c77a37dffd41488))

## [1.2.4](https://github.com/wyre-technology/itglue-mcp/compare/v1.2.3...v1.2.4) (2026-03-04)


### Bug Fixes

* install dependencies before build in pack-mcpb.cjs ([5243ffb](https://github.com/wyre-technology/itglue-mcp/commit/5243ffb149d22ac1da64ff0b14e8b26115dc47ea))

## [1.2.3](https://github.com/wyre-technology/itglue-mcp/compare/v1.2.2...v1.2.3) (2026-03-04)


### Bug Fixes

* exclude test files from TypeScript compilation ([c5765ca](https://github.com/wyre-technology/itglue-mcp/commit/c5765cadcbfadcc9be3999f7566eea6b7982e9e9))

## [1.2.2](https://github.com/wyre-technology/itglue-mcp/compare/v1.2.1...v1.2.2) (2026-03-04)


### Bug Fixes

* correct pack-mcpb.cjs content (was corrupted in previous upload) ([889360b](https://github.com/wyre-technology/itglue-mcp/commit/889360b754b00150f4ba0cf33c0b0322d683c19b))

## [1.2.1](https://github.com/wyre-technology/itglue-mcp/compare/v1.2.0...v1.2.1) (2026-03-04)


### Bug Fixes

* remove old pack-mcpb.js (replaced by .cjs) ([20c5a85](https://github.com/wyre-technology/itglue-mcp/commit/20c5a85b9a2d6e3b3787693317cd3edc5710d378))
* rename pack-mcpb.js to .cjs for ESM compatibility ([05aff3e](https://github.com/wyre-technology/itglue-mcp/commit/05aff3ed9b6db7207943d57b4227b34cb40c0002))
* update pack:mcpb script to use .cjs extension ([cd94dff](https://github.com/wyre-technology/itglue-mcp/commit/cd94dff63a9d5f68bf82dbd2190ec7641abfd707))

# [1.2.0](https://github.com/wyre-technology/itglue-mcp/compare/v1.1.2...v1.2.0) (2026-03-04)


### Features

* **documents:** add get_document and create_document tools ([e9fab21](https://github.com/wyre-technology/itglue-mcp/commit/e9fab21500619846da44c7a59fedc92a72b411ed))

## [1.1.2](https://github.com/wyre-technology/itglue-mcp/compare/v1.1.1...v1.1.2) (2026-03-02)


### Bug Fixes

* **ci:** fix broken YAML in Discord notification step ([8764888](https://github.com/wyre-technology/itglue-mcp/commit/876488897cf293284a29d7b45f53b82bc4905b2c))
* **ci:** move Discord notification into release workflow ([679cb92](https://github.com/wyre-technology/itglue-mcp/commit/679cb9275d660bcee6140083678073148dae84ed))

## [1.1.1](https://github.com/wyre-technology/itglue-mcp/compare/v1.1.0...v1.1.1) (2026-02-23)


### Bug Fixes

* quote MCPB bundle filename to prevent shell glob expansion failure ([8047aa8](https://github.com/wyre-technology/itglue-mcp/commit/8047aa8c3e257bfdbe3d7e3cec60ea3cb666fb19))

# [1.1.0](https://github.com/wyre-technology/itglue-mcp/compare/v1.0.0...v1.1.0) (2026-02-18)


### Bug Fixes

* **ci:** deduplicate step IDs and use Node 22 for semantic-release ([ff8b086](https://github.com/wyre-technology/itglue-mcp/commit/ff8b086f7945a0194b4a0f2dc12a32e47ee420ce))
* **ci:** fix release workflow failures ([d0c4bc7](https://github.com/wyre-technology/itglue-mcp/commit/d0c4bc72b1a113b89cb4adb65bbe54ca41743dc5))
* **docker:** drop arm64 platform to fix QEMU build failures ([fd96d07](https://github.com/wyre-technology/itglue-mcp/commit/fd96d07cf79dbe5aa795a1687e06ddb68401375d))
* escape newlines in .releaserc.json message template ([741b678](https://github.com/wyre-technology/itglue-mcp/commit/741b67801d4b2020549d6afcd7580f7d96695fd0))
* use correct org-scoped endpoint for search_documents ([b1be590](https://github.com/wyre-technology/itglue-mcp/commit/b1be59043a31ed2994ff740d59e4f2b993bf67f7))
* use stateless per-request server pattern for HTTP transport ([a28d4e1](https://github.com/wyre-technology/itglue-mcp/commit/a28d4e195d47db1879f5a969d5e23fdba8fb8182))


### Features

* add HTTP transport + gateway auth mode support ([01da61f](https://github.com/wyre-technology/itglue-mcp/commit/01da61f7c55e8159224b15a35fcc3f14b701a254))
* add MCPB manifest for desktop installation ([6309e69](https://github.com/wyre-technology/itglue-mcp/commit/6309e691b3a56f447ff2a5fc3149acc6fec64a8c))
* add MCPB pack script ([d5cd1ba](https://github.com/wyre-technology/itglue-mcp/commit/d5cd1baf58af14752041e6055e0faaf926724044))
* add mcpb packaging support ([f5e7133](https://github.com/wyre-technology/itglue-mcp/commit/f5e7133b24dad56be55d308be4fda8c08cb6ca44))
* add mcpb packaging support ([bb70b62](https://github.com/wyre-technology/itglue-mcp/commit/bb70b623269ec0c5157033b8039d8362147d312a))
* add mcpb packaging support ([af26b49](https://github.com/wyre-technology/itglue-mcp/commit/af26b49335fae13091227ac148e5005828be1482))
* add mcpb packaging support ([80ee82f](https://github.com/wyre-technology/itglue-mcp/commit/80ee82fea4e75f4619c2b266f66ce98c535e23c6))
* add mcpb packaging support ([d9b36c8](https://github.com/wyre-technology/itglue-mcp/commit/d9b36c82102c98a771a359952b25de7178053f2d))

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Initial MCP server implementation
- Tool: `search_organizations` - Search organizations with filtering
- Tool: `get_organization` - Get organization by ID
- Tool: `search_configurations` - Search configurations/devices
- Tool: `get_configuration` - Get configuration by ID
- Tool: `search_passwords` - Search password entries (metadata only)
- Tool: `get_password` - Get password with actual value
- Tool: `search_documents` - Search documents
- Tool: `search_flexible_assets` - Search flexible assets by type
- Tool: `itglue_health_check` - API connectivity check
- Docker support with multi-stage build
- GitHub Actions CI/CD pipeline
- Semantic release automation
