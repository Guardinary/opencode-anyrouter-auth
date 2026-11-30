# AnyRouter executable contracts

Maintained specification reviewed on 2026-11-25 (Asia/Shanghai). Behavior follows [project constraints](<../../CONSTRAINTS.md>) and the [specification entry](<README.md>). Historical acceptance evidence is available [here](<../validation/anyrouter-0.2.1/verification.md>).

## 1. Scope / Trigger

Credential/session storage, HTTP boundaries, host model schemas, request/response transformation, and package validation cross layers. Changes must preserve explicit contracts, not only pass current fixtures. This spec covers workspace-root runtime and tests; reference repositories are read-only sources.

## 2. Signatures

```js
readAccount(auth, provider = {}, now = Date.now())
saveAccount(account, previous = {}, now = Date.now())
patchAccountAuth(latest, patch, now = Date.now())
credentialSnapshot(auth)
restoreSession(account, now)
serializeSession(jar, now)
cookieHeader(jar, exactURL, now)
hasSession(account, now, exactURL)
createSiteClient({fetchImpl, timeoutMs, now}).openSession(account, {signal, beforeMutation})
createAccountOperations({site, client, timeoutMs, now}).run(action, getAuth, provider, signal, work)
createCatalog({site, explicit, compatibility, fetchImpl, loadRegistry})(provider, account, {signal})
explainResponse(response, {retryAfterSeconds, signal, account, protocol})
verifyTokenCountResponse(response, {signal})
readExternalCalls(op, account, {keyIds, automatic, filterSameKey, since, signal, check, now, quotaPerUnit})
auth.calls(getAuth, provider, {since, signal}) // {calls:[{rid,t,model,in,out,cache_read,cache_write,cost?}]}
prepareRequest(input, init, {portableResponses, textFilter, sessionRepair})
formatUSD(integerQuota, positiveSafeIntegerRate)
```

Coordinator work receives `{account, auth, op, persist, check, scope, signal}`; `scope()` returns the current accepted credential snapshot, including a successful owned persistence transition. Node minimum is 20.3.0 because login cancellation combines signals with `AbortSignal.any`.

Commands:

```sh
pnpm test
pnpm run check:package
pnpm run check:pack
MAGPIE_TEST_HOST=/absolute/native/host.js MAGPIE_TEST_BINARY=/absolute/native/magpie MAGPIE_TEST_BUN=/absolute/native/bun pnpm run test:host
```

Only installed runtimes are used for the last command. Windows child-process variables use native absolute paths such as `C:/...`, not MSYS `/c/...` values. Packaging may use `ANYROUTER_TEST_PNPM` with an actual absolute executable/CLI-JS path; no `.cmd`/`.bat`/PowerShell wrapper is embedded into Node argv.

## 3. Contracts

### Credential and cookie state

- Site origin is exactly `https://anyrouter.top`. The model endpoint is the official origin plus allowed model paths; arbitrary origins are out of scope.
- Outer OAuth state remains schema 2 with `provider: anyrouter` and a known mode. Model key lives in native `key` or OAuth `access`.
- New cookie state is `{version:1, origin, jar}`; jar is bounded to 128 KiB / 256 cookies. It is authoritative if present, including malformed-present states: no legacy raw-cookie fallback.
- Raw legacy headers are read-only migration inputs. Cookie retrieval uses exact request URL and fixed receipt-time expiry; last-access changes cannot extend Max-Age.
- New login gets a new generation. Full refresh/credential snapshots protect this plugin's queued work; host-only outer fields are preserved from the latest record.
- Persist may patch only `sessionState`, `lastCheckinDay`, `lastCheckin`, `username`, `email`. Explicit failed/declined saves are not automatically attempted again.
- This is best-effort in-process coordination, not cross-process CAS. An identical-value legacy ABA cannot be detected without generation.

### Login and check-in

- Default visible methods, in order: official browser handoff, PAT/legacy-token, and host-owned API Key. `legacyPasswordLogin:true` appends the compatibility password method. Existing GitHub/LinuxDO/password records remain readable. Email, custom headers and password saving are not login prompts; existing fields remain usable. An explicit advanced PAT choice requires a positive Key ID before network I/O. Automatic PAT import asks for no ID and still requires explicit consent.
- Password/auth-token methods use `method:auto`; browser handoff uses `method:code` and parses cURL/JSON data, never commands. The exact official `/api/data/self` and `/api/data/flow/self` paths are also accepted as browser login Bearer sources; never replay them or retain their query, cookies, or other client headers. They do not accept a PAT or fall back to legacy cookies. Verify identity separately through the exact `/api/user/self` route. Modern console reads send the validated token only to exact official GET routes: `/api/user/self` and bounded consumption-log queries (daily, or external for keyless accounts) after verified self in the same operation. The private sign-in path is an exception for an eligible login JWT after verified self, never for a PAT. Modern console auth does not send `New-Api-User` or browser Cookies. A supplied UID must match; otherwise use the positive UID returned by authenticated self. Persist the token only in OAuth refresh as `browserAccessToken`; never as a model Key. Only site-issued edge cookies may be reused within the same operation, not persisted. No session refresh or unverified console routes; legacy cookie mode stays separate. The new self `AUTH_UNAUTHORIZED` prompts re-import, not password auto-renewal or model-Key invalidation. The system-token entry also accepts official `nap_` PATs, with optional expected UID. Its default stays GET-only with a separate model credential. Old raw system tokens still require UID and the legacy request headers. Scope denial identifies the required `profile:read`, `usage:read`, `api_key:read` or `api_key:reveal`. Explicit PAT-only login is the sole full-Key read path: after verified self, read one bounded and complete metadata page or explicitly chosen ID with `api_key:read`, require a unique enabled, unexpired, funded and same-UID record, then once POST that exact ID's `/key` with `api_key:reveal`. Never read through the generic bearer API, do a bulk reveal, choose an ambiguous candidate, or create/change Key material.
- A supplied ID alone does not authorize a full Key read. In legacy auth only existing records may be selected; a specified bad ID fails. Modern browser/password login can use a manually supplied existing Key. Use the dedicated PAT import for scoped discovery, or omit a Key for a site-only account. A PAT bound during an existing site login is stored as `usagePat` only after separate authenticated self requests agree on UID. It takes precedence only for usage and external reads; those reads never patch the original login's cookies or fall back after PAT rejection. Check-in continues to use the original login credential and its expiry.
- A bounded, unverified JWT `exp` is only an upper deadline for a browser Bearer: block console requests and cached or in-flight quota publication at expiry. An opaque or future-dated token still needs upstream authentication and returned UID verification; never invalidate a separate model Key because of console expiry.
- Explicit password login sends at most one login POST. Modern status must explicitly allow plain password login without encryption or Turnstile; MFA transfers to the browser with no second POST. Require a valid Bearer AuthBundle, matching expiry and server-confirmed UID; persist no password or refresh Cookie. Login, read-only handoff, quota, sync and expiry do not run check-in or imply a reward. Modern host check-in requires a login JWT, verifies `self`, then `GET /api/user/checkin`; only a confirmed enabled/not-yet-checked state authorizes one `POST /api/user/checkin` in that operation. Already checked returns done without mutation. A claimed response requires a validated date and nonnegative integer quota; convert it using the configured quota rate. No path switching, relogin or refresh. Legacy session check-in is self then one `sign_in` POST. An opted-in saved password is usable only after an explicitly refused legacy session, not against detected modern status or after WAF/network/rate failure.
- All POSTs are single-shot. Only known-challenge read-only GET may be replayed once. No remote VM/eval/Function/worker execution.
- Only claimed/done writes completion day, taken at confirmation in Beijing time. Confirmed server success survives local persistence failure.
- Password-storage consent does not replace host check-in scheduling, and no-password does not revoke an otherwise valid cookie capability.

### Models and requests

- Config uses `model.provider.{npm,api}`, top-level reasoning/attachment/tool_call/modalities. Runtime uses `model.api.{id,npm,url}` and capabilities.
- Successful account lists, including empty lists, are authoritative. Public registry/pricing and manual-only IDs never grant account access.
- Keyless account returns zero models and sends no model request. Preview/failure fallback comes from plugin declarations and explicit settings, not arbitrary host catalog union.
- Claude/cc-format defaults to Messages; GPT/Codex to Responses; Gemini defaults to native Google (`@ai-sdk/google`, official `/v1beta`). Native actions are exactly `generateContent`, `streamGenerateContent`, and `countTokens`; official v1/trailing-slash variants normalize to `/v1beta`. Counting accepts only HTTP200 JSON with a safe nonnegative integer `totalTokens` and no candidate/error envelope; incompatible success shapes yield an explicit native 502 without estimates or retries. Non-200 count responses stay intact. Model discovery remains `/v1/models`. Explicit model SDK/recognized endpoint metadata overrides family defaults; it does not prove upstream availability.
- Native Gemini sends only the account `x-goog-api-key`, never a gateway `key` query parameter or site credentials. Signed contents are not normalized as Codex input; redirects are blocked and each loader fetch sends at most one upstream request.
- Claude and Codex switches are independent. Keep unknown/signed/opaque input items intact; never invent reasoning effort.
- Lossy repair is explicitly off by default. Detached tool results require an earlier retained call of the same kind/ID; otherwise fail before fetch.
- User `cost` is USD per million tokens; valid explicit zeros survive and unspecified fields remain unknown. Public quotes require explicit `provider.anyrouter.pricingGroup`, a current valid group_ratio and an eligible token-billed row. Input is model_ratio × 2 × group_ratio; completion/cache ratios apply only when explicitly valid. Unknown groups, duplicate rows, fixed-request pricing, overflow/underflow and maker/host-placeholder prices never become free. Quotes do not assert actual account billing or a Magpie `rate`; only anonymous pricing is read.

- Anonymous public pricing is a single 15-minute sample per catalog instance; concurrent readers share an independently cancellable request. Failure/malformed responses suppress another attempt for 60 seconds, retain unknown prices and never revive an expired successful quote. Current explicit group/user overrides apply after cache lookup; pricing does not cache model permissions or contain account credentials. Synchronous/last-subscriber cancellation cannot seed the cache.

### Responses, amounts and package

- JSON clone: 64 KiB / 2 seconds. SSE prelude: 64 KiB / 15 seconds. Request clone: 4 MiB / 2 seconds. Site body: 2 MiB within operation budget. Anonymous registry: 32 MiB / private metadata deadline.
- Unknown/semantic/signed state, excessive proof depth or invalid SSE UTF-8 releases original bytes; only proven empty typed metadata can be skipped/repackaged. Preserve backpressure and the in-flight read.
- Generated diagnostics redact known credential echoes and do not copy structured unknown error codes. Raw model output/headers are not universally scrubbed. Rebuilt body headers must drop stale digests/length/encoding.
- Canonical Google RESOURCE_EXHAUSTED/UNAVAILABLE and exact Chinese load-capacity wording may diagnose early empty JSON/SSE errors. Business authentication/permission/quota/balance markers win. HTTP500/503 require explicit meaningful detail and retain the transport status; unknown/detail-less/semantic responses stay original. HTTP400/429 behavior is unchanged. Only generated native failures receive numeric `error.code`/canonical `error.status`; SSE media-type parameters never turn raw replay into JSON. When HTTP200 SSE headers carry a plain JSON document from the first non-whitespace character, only complete valid JSON at EOF within the existing 64 KiB/15-second prelude budget may diagnose an explicit error without semantic output. Partial/invalid/oversize/deadline/unknown/business cases replay original bytes with the pending read retained. Explicit Chinese load capacity is shown in the primary error message; empty output without such evidence never becomes a guessed capacity/rate failure.
- Use the same validated quota rate for display and numeric values. Nonstandard rates are truncated at 18 decimal places; nonzero single quota cannot display zero at any allowed safe-integer rate.
- Provider usage reads balance/cumulative usage from self. For a valid stored PAT, the GUI `site-pat-today-spend` option defaults on and its explicit false disables the today window. Non-PAT accounts require explicit `site-today-spend` enablement. PATs are not exempt from site cooldown; missing `usage:read` leaves balance available and explains the unavailable today window. The low-level readUsage helper retains its historical default for compatibility and accepts todaySpend:false. Legacy mode prefers stat and falls back to complete, consistent, nonduplicated log pages. Browser Bearer mode skips stat: after verified self in the same operation, allow only the bounded type-2 query starting at Beijing midnight, at most 20 pages of 100. Modern logs require explicit page fields, exact page lengths, stable totals, unique positive numeric IDs, the verified UID, and type-2 rows within the requested time. Cancellation, rate limit, failure or invalid pages never return a partial sum or trigger another fallback; a later log failure leaves the verified balance available and the daily window unknown.
- Usage reads merge only for the same credential snapshot, effective account endpoint/mode and daily option/Beijing date. Each subscriber has independent cancellation/deadline; the last departing subscriber aborts the owned job. Successful samples cache for less than 60 seconds, at most 64 credential scopes, with the actual self completion time displayed on reuse. Owned cookie persistence rekeys to the accepted snapshot; new credentials, login generation, expired sessions, failed reads/saves and daily midnight cannot reuse a fresh sample. During console cooldown, expired samples younger than five minutes are historical text only: no top balance or numeric wallet fields. Cache/cooldown are per plugin instance, not cross-process.
- All fixed-origin console sessions and anonymous pricing share HTTP429/Tengine http_ratelimit/explicit business rate-limit cooldown. Default/minimum is 60 seconds, longer Retry-After is respected and bounded to 24 hours; HTTP dates use the injected clock. Known header limits cancel the unread response body and do not replay a challenge GET. Business credential/permission/challenge failures keep their classification; ordinary path WAF does not start a global cooldown. Cooldown stops console GET/POST before sending and never blocks model inference or authorizes password renewal.
- Known WAF/404/405 failure of GET /api/log/self/stat skips only that path for 15 minutes per site-client instance, then permits a new attempt. Ordinary network/auth/limit failures do not become a blocked-stat entry; shared 429 cooldown still takes precedence. Successful stats clear the entry. Daily log fallback keeps its complete-page validation.
- External `auth.calls` is no-network/empty by default. GUI site-external-usage explicitly enables automatic current-Key exclusion: self must match UID, a stored ID must match the actual model Key/optional token UID, or a complete bounded token list must uniquely identify that Key. Failure never guesses provenance. Keyless balance accounts read all logs; identified model-Key accounts read other Key IDs. Advanced externalUsageKeyIds declares up to ten unique external-only IDs and takes priority even when GUI is off; explicit empty arrays disable reading. Advanced metadata must still prove ID/optional UID and a usable Key different from the current model Key. No mode creates/rotates keys or exports temporary key values. GUI activation warns that other Keys/accounts may be used by another Magpie process/device, so automatic import is not exact provenance or zero-duplication. Current-Key rows remain excluded by default. Complete 100-row pages/20-page maximum, consistent totals, stable UID-scoped normalized log IDs, required row UID/type/time/token_id and valid cache counts are mandatory. Modern automatic sync is keyless only. A zero cursor still starts with a rolling 24-hour window. An existing cursor up to seven days old is covered by disjoint inclusive second-resolution windows, each spanning at most 24 hours and collectively consuming at most 20 log page reads. The original millisecond cursor remains the output cutoff; verify `self` once in the same operation. All windows, including empty ones, must complete before returning any call. Reject a cursor more than seven days old before network I/O; never clamp it forward. `rid` hashes the stable `request_id`; reject absent or duplicate request identities across the entire operation. Reject suspected modern display IDs even when they arrive via legacy auth. Legacy cache accounting keeps its explicit Claude marker. Modern Anthropic input is exclusive; inclusive prompts deduct cache reads and creation, flooring documented overlapping prefix counts at zero. Split writes must agree with the normalized write total; ambiguous or malformed metadata fails closed. Invalid/ambiguous fields, duplicate/incomplete pages, cancellation and failed persistence throw, never partial/empty success. Export only rid/t/model/in/out/cache_read/cache_write/cost?, never content/credentials/unknown other fields. Cost uses the selected quotaPerUnit; missing cost stays missing.
- GUI site-external-same-key is default-off and effective only with automatic external sync, never with advanced IDs. Its journal is in-memory, at most 64 login/Key scopes and 512 fingerprints, cookie-rotation independent but new-login/Key isolated. Only current-key logs after this instance starts tracking and within the rolling hour are candidates. Matching uses exact model/ordinary-input/output/cache counts and the local start/end interval with 5-second tolerance; only mutually unique pairs are excluded, without claiming exact provenance. Activation explicitly warns about duplicate/omitted calls from collisions, restart, unknown counts and incomplete observation. Successful complete HTTP200 JSON or known terminal SSE can seed validated numeric counts; failures, cancellation, invalid UTF-8, incomplete/truncated streams and missing cache counts cannot. No tee/eager drain/background reader/replay: bytes and transport fields remain unchanged, cancellation forwards promptly, per-frame buffer is 64 KiB and total observation is 4 MiB. Oversize/unknown observation fails open without altering model output; never persist/export request or response bodies. Filtering happens only after complete validated log pages; it does not consume a fingerprint across cursor retries.
- Runtime publish allowlist is explicit docs/assets plus `lib/*.mjs`; optional private JSON is not published. Packer fixture injects private sentinels into its own source copy and verifies absence in actual decompressed tarball before import.
- Archive smoke copies the already-installed dependency closure; it is not a fresh online installation test. Do not run lifecycle scripts or publish from checks.

## 4. Validation & Error Matrix

| Condition | Required outcome |
| --- | --- |
| Foreign site/base, URL credentials, unknown model path | fixed local config/destination failure before credentials leave |
| Invalid new jar/null/bad date/foreign domain | visible reconnect error, never raw-cookie fallback |
| Wrong UID candidate | reject identity; no POST or candidate persistence |
| Changed login/logout before mutation | AccountChangedError/local failure; preserve newer record |
| Missing inference Key | HTTP 400 anyrouter_missing_api_key; zero fetch |
| Model redirect | HTTP 502 anyrouter_upstream_redirect; no following fetch |
| Console session refusal | unavailable console data, signIn kept; do not expire independent model Key |
| Caller aborted | AbortError/abort reason; stop paging/POST, not another caller's work |
| Orphan tool result after enabled repair | local anyrouter_session_repair_opaque_tool; zero fetch |
| Opaque/partial output or invalid SSE encoding | original status/body bytes, no plugin replay |
| Duplicate/incomplete daily pages | unknown daily window, not zero/partial sum |
| Missing CLI fence marker | stop integration before credential-bearing CLI steps |
| Private file in pack report/payload | failed package check, no publish |

## 5. Good / Base / Bad Cases

- Good: self rotates session, sign-in uses rotated cookie once, latest outer metadata survives the saved jar.
- Base: unconnected provider displays declarations; valid-cookie account without Key displays no account models but may read usage.
- Bad: state has null jar plus old raw Cookie; never revive it to make a fixture pass.
- Good: successful empty account model list remains empty even with manual/registry models.
- Bad: unknown start block or signed metadata followed by an error is rewritten as an empty response.
- Good: unusual rate greater than 10^12 still displays nonzero single quota; inconsistent pages stay unknown.
- Bad: isolated HOME without verified fetch preload is assumed safe for a fake-key quota probe.

## 6. Tests Required (assertion points)

- Cookie hardening: malicious arg1 script never executes; domain/path/prefix/deletion/fixed expiry/restoration; no deleted-cookie revival.
- Lifecycle: fresh-cookie usage/check-in queue, same-UID relogin/logout, host fields, one failed save attempt, midnight confirmation, cancellation.
- Key/model hardening: specified ID and ambiguity, masked/exhausted/expired data, config/runtime SDK/capabilities, explicit false, authoritative empty/keyless lists.
- Protocol/response hardening: signed tools, unknown fields, semantic start events, JSON partial output, four switch combinations, foreign URLs/redirects, malformed UTF-8 and content-digest removal.
- Amounts: standard/extreme rates, negative/single quota, duplicate IDs/pages, wrong total/UID/time, cancellation at stat and paging.
- Installed host: actual RPC and CLI normalization/prompt/rotation/missing-key/one-fetch assertions. Fence must prove preload and storage ownership.
- Package: syntax/import graph, declared dependency, no lifecycle requirements, real tarball private-sentinel exclusion and borrowed-dependency offline import.

## 7. Wrong vs Correct

```js
// Wrong: revives old values, ignores scope/expiry, or writes an old whole record.
const cookie = mergeRawHeaders(oldCookie, response.headers);
await client.auth.set({path:{id:"anyrouter"}, body:oldAuth});

// Correct: session operation owns an exact-URL jar; coordinator reads/guards
// the latest record and patches owned state through its persist helper.
await op.self();
await check();
const result = await op.signIn(); // never replay this POST
await persist({lastCheckinDay:confirmationDay, lastCheckin:confirmedResult});
```

Never weaken the generation guard, scope validation or semantic proof simply to restore old fixture expectations. Stable test auth must keep one login generation between reads. A green configured matrix is not execution evidence until that matrix actually ran.
