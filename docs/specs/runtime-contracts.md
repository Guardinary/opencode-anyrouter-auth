# AnyRouter PAT-only executable contracts

Maintained specification for the PAT-only main branch. OAuth/密码/RT 的完整契约归档在 `archive/oauth-login`，不属于本分支的构建或发布。

## 1. Scope / Trigger

Credential storage, site HTTP, model transport, request/response transformation, and package validation cross layers. Changes must preserve explicit contracts, not only pass current fixtures. Site requests target only `https://anyrouter.top`; model requests use only model API keys.

## 2. Signatures

```js
readAccount(auth, provider = {}, now = Date.now())
saveAccount(account, previous = {}, now = Date.now())
patchAccountAuth(latest, patch, now = Date.now())
credentialSnapshot(auth)
createLoginMethods({site, now = Date.now})
createModelClient({fetchImpl, now, getConfig, option, retryAfterSeconds, readRelays})(getAuth, provider)
createSiteClient({fetchImpl, timeoutMs, now}).openSession(account, {signal})
createAccountOperations({site, client, timeoutMs, now}).run(action, getAuth, provider, signal, work)
createCatalog({site, explicit, compatibility, fetchImpl, loadRegistry})(provider, account, {signal})
explainResponse(response, {retryAfterSeconds, signal, account, protocol})
verifyTokenCountResponse(response, {signal})
readExternalCalls(op, account, {since, signal, check, now, quotaPerUnit})
auth.calls(getAuth, provider, {since, signal}) // {calls:[{rid,t,model,in,out,cache_read,cache_write,cost?}]}
prepareRequest(input, init, {portableResponses, textFilter, sessionRepair})
formatUSD(integerQuota, positiveSafeIntegerRate)
```

Coordinator work receives `{account, auth, op, persist, check, scope, signal}`; `scope()` returns the accepted credential snapshot. Node minimum is 20.3.0 because cancellation combines signals with `AbortSignal.any`.

Commands:

```sh
pnpm test
pnpm run check:package
pnpm run check:pack
MAGPIE_TEST_HOST=/absolute/native/host.js MAGPIE_TEST_BINARY=/absolute/native/magpie MAGPIE_TEST_BUN=/absolute/native/bun pnpm run test:host
```

Only installed runtimes are used. Windows child-process variables use native absolute paths such as `C:/...`, not MSYS `/c/...` values.

## 3. Contracts

### Account and credential state

- Only PAT accounts (`mode:"access-token"`) have site capability. The PAT is stored in `browserAccessToken`; a model key is stored separately in host `key` or OAuth `access`.
- A native `type:"api"` record with a valid model key remains readable for inference only; it has no site usage or check-in capability.
- Old OAuth/password records, `session`/`legacy-session`, flat metadata and opaque system tokens are rejected locally with a reconnection message; they never become empty accounts or trigger a network request.
- New login gets a new `loginGeneration`. Persist may patch only `lastCheckinDay`, `lastCheckin`, `username` and `email`. No Cookie jar, password, OAuth RT or login refresh state is persisted.
- `credentialSnapshot` protects queued work; host-only outer fields are preserved from the latest raw auth.
- Keyless PAT login retains the existing `AnyRouter <UID>（PAT 只读）` host account identity across reconnects. This stable identifier is not a capability restriction.

### Login

- The only visible method is `PAT 连接`, type `oauth` with `method:auto`, prompt order: `accessToken`, `importModelKey`, `modelKey`, `keyId`.
- The PAT must match `^nap_[A-Za-z0-9]{43}$`. The form supports optional expected UID, optional complete model key, unique-candidate import, or explicit Key ID import.
- Login opens the official `/api/user/self`, verifies the returned UID, optionally imports one complete Key, and saves the PAT account. No password, OAuth callback, Chromium window or RT is involved.
- Login does not run check-in or imply a reward.

### Site HTTP and check-in

- All site requests use Authorization Bearer PAT. No `New-Api-User`, browser Cookie or opaque-token fallback is sent.
- Read routes are limited to `/api/user/self`, bounded `/api/log/self` consumption queries, and explicit PAT Key import. The only write paths are the one-shot check-in POST and the explicitly authorized Key reveal.
- Check-in uses `GET /api/user/checkin` then at most one `POST /api/user/checkin`; it requires `wallet:read` and `wallet:write`. Missing scope, disabled check-in, ambiguous status, wrong UID or already-checked state never cause a partial POST.
- All POSTs are single-shot. Only a known read-only `arg1` challenge may retry once; no remote JavaScript is executed.
- Site error messages collect only textual `message_key`, `message`, `error.message` and `msg`; objects and other values are ignored. Specific credential errors retain priority over incidental business-limit wording. No message field becomes executable source.
- PAT operations accept only `acw_tc`, `acw_sc__v2` and `cdn_sec_tc` edge cookies in their private in-memory jar. Domain/path, deletion, fixed receipt-time expiry and existing size limits remain enforced; jars are neither persisted nor reused across operations, and authentication cookies are excluded.
- Site 429 / explicit rate-limit responses share a bounded cooldown across console accounts and anonymous pricing; inference is not blocked. WAF/captcha backoff is ten minutes from the first failed read, scoped to a SHA-256 of PAT/UID/generation/origin and interface path, bounded to 64 entries. Repeated blocked reads do not extend it, and a log challenge cannot block a different interface. It stores no cookies or raw credentials. Usage may show only existing labeled historical samples during self backoff.
- Check-in checks cancellation before reading credentials and again before parsing the returned record or reporting an unsupported account. Cancellation at either preflight check retains the caller's abort reason and performs no site request or save.
- Usage samples are fresh for less than 15 seconds from self completion; at 15 seconds they require a new read. Credentials, daily option and Beijing date remain part of cache isolation. During cooldown, samples younger than five minutes may appear only as labeled historical text, without top-level or numeric routing balance.

### Model transport

- `inference-relay` defaults off and requires literal `true`. Never read relay configuration for disabled, keyless or native API-only accounts or non-generation routes. A valid UID map without a matching entry keeps the official route. An unreadable/invalid file or invalid matching entry (including extra fields) fails locally with `400 anyrouter_relay_config`.
- Only the same generation POST before and after official URL validation and adaptation can use the relay: Responses, Chat Completions, Messages or native Gemini generate/streamGenerateContent. Normalize Gemini versions, strip its query key and allow only its `alt=sse` or Messages' `beta=true`. A model detail ending in `responses` or `messages` is not generation.
- The only external credential exception is a dedicated key from the local UID rule sent to its canonical HTTPS origin. Build a fresh request with protocol-specific headers, adapted body, caller signal and omitted ambient credentials. Never copy account authentication; recheck the account and consent before the single dispatch. Do not follow redirects or retry via another transport. Include the dedicated key in per-request diagnostic redaction, never in persisted account state.
- Relay authentication failures belong to the dedicated key, never the official account: set `x-magpie-sign-in: kept` on every relay response (override any relay-supplied value) before the diagnostics switch, preserving status, body and stream. Official account state is unchanged.
- Model requests use only the model API key; PAT/Cookie/`New-Api-User` never enter model traffic.
- Loader blocks site-only accounts with `anyrouter_missing_api_key`; changed credentials return 409; exactly one upstream fetch per request and no internal retry.
- Responses, Messages and Gemini routes use their declared SDK/base and official model paths; unknown paths/origins and URL credentials are rejected before fetch. Native Gemini compatibility uses Antigravity CLI headers, while cc-format metadata defaults to Anthropic and is excluded from Antigravity identity. User SDK overrides remain authoritative; separate `send-codex-headers` (Responses) and `send-antigravity-headers` (native Gemini) switches disable only their own injected client headers.
- Plain native Gemini generation JSON may normalize known numeric constraints under tool and structured-output schema roots; data keywords and contents/signatures are never traversed. The existing 4 MiB/2-second request bound applies; depth 32 and 10000 schema nodes prevent partial/unbounded traversal. Unsafe integers, invalid numbers and encoded/unknown bodies stay unchanged.
- Complete custom_tool_call/output and additional_tools items may be inlined; unknown fields and pure server {id} references remain protected. Compact uses the same bounded history handling without injecting store. Required cleanup is restricted to non-strict, non-dynamic declared tool schemas and does not walk data keywords. Unregistered responses/input_tokens stays blocked.
- Bounded diagnostics may unwrap one outer array containing one explicit `error` object, including JSON delivered under SSE headers. Normal, nested and multi-element arrays, semantic output and business failures retain their original bytes. Existing 64 KiB/2-second JSON and 64 KiB/15-second SSE inspection limits, cancellation, pending-read replay and upstream wait precedence remain unchanged. No model identity inspection, complete-success buffering or automatic retry is added. Explicit unauthorized-client 401 errors may become a bounded 400 with sign-in kept; genuine authentication tags, mixed business reasons, unknown wrappers and partial output veto the change. After an independent transient verdict, misleading body-cap phrases move from generated diagnostics to a redacted, URL-encoded x-anyrouter-upstream-error header (256 codepoints); real 413 and business errors retain their original bytes.

### Package and host

- The package entry is `index.mjs` with one provider id `anyrouter` and one PAT login method.
- The package graph, published file list and no-network import are checked by `scripts/check-package.mjs`; the archive fixture separately checks copied dependencies and private-file exclusion.

## 4. Good / Base / Bad Cases

- Good: PAT self verifies UID; quota uses bounded consume logs; check-in uses PAT once and never replays the POST.
- Base: unconnected provider displays declarations; model-key-only native record has inference but no console capability; old OAuth record fails locally with no request.
- Bad: use a Cookie or opaque token after PAT rejection; send a model key to a site route; retry a check-in POST or import a key without explicit consent.
