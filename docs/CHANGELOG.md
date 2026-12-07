# Changelog

## [3.8.0] — Gated delete from ChatGPT

- **Delete selected from ChatGPT** (owner ruling 2026-10-31; the ChatGPT-aware `verify-deletable` is now live in mbrichman/scry, PR #363), mirroring the Claude flow: each selected conversation's body is fetched LIVE (sequentially, through the 429-aware gate) and sent verbatim to Scry's `verify-deletable` with `source_type: "chatgpt"`; after a confirm, ONLY ids Scry cleared are deleted. `verifyDeletableWithScry` now takes the source type (default `claude`, behaviour unchanged).
- Delete call: `PATCH backend-api/conversation/<id>` `{"is_visible": false}`. A delete counts as done only when a follow-up GET returns 404 with code `conversation_deleted`; anything else is reported as a failed delete. Ids that are not plain UUIDs (e.g. temporary `local-chatgpt:<uuid>`) are refused and reported.
- Both calls go through the one request gate under a new `delete` kind (1000 ms spacing). A 429 backs off via the shared cooldown and retries; if it persists the run stops and the remaining ids are reported as not attempted.
- `SOURCES.<s>.delete` flag drives the dashboard's delete button. +22 tests. Not yet exercised against live chatgpt.com beyond the owner's probe.
- **Re-verify right before each delete.** After the batch check and confirm, every cleared id is re-fetched live and re-verified alone with Scry immediately before its PATCH; it is deleted only if Scry clears it again. One that no longer clears goes to `changedSinceCheck` (with Scry's reasons) and is left alone. A 429 on the re-check stops the run (that id and the rest are reported not attempted).
- **Dead files get recorded.** Conversations the gate blocks only because referenced files are "not held in Scry" are re-synced through the normal ChatGPT ingest (`SOURCES.chatgpt.syncOne`: the same fetch, classification and `buildChatGptIngestPayload(body, blobs, id, fileFailures, fetchReport)` as every sync), so fetchable bytes are stored and 404 / HTTP-200 `file_not_found` files are reported in `file_failures` with reason `not_found` (a dead-at-source reason Scry accepts; `gone` for 410, `too_large` for oversize documents), then those ids are re-verified once. Rate limiting stays on the one gate; a 429 during re-sync stops further re-syncs.
- **Check selected (no delete)** (ChatGPT tab): the same fetch -> re-sync -> verify pass with no confirm and no PATCH (nothing is deleted from ChatGPT, but conversations blocked on missing files ARE re-synced to Scry first), then a report: would-delete count, blocked counts by reason category (content changed, missing in Scry, files not held, unidentifiable files, capture incomplete/fidelity, stub, fetch failed, refused id) and a per-conversation list (title, id, reasons) with a Copy button. The header checkbox selects every listed row.
- The live body is sent to Scry exactly as fetched (no pruning, mutation or added fields); a test asserts deep equality for the batch and the re-check.

## [3.7.0] — Artifact export capture (typed artifacts via Claude's own Export menu)

- New: typed artifacts made in chat (document type) load their content over a live channel inside the cross-origin frame, so the db capture sees nothing (`no_calls`). The collector now also drives **Claude's own Export menu** in the background tab: dismiss the "Duplicate this artifact" tip, open the title menu, click **Export**, read the offered formats, then click only the wanted format button(s). Markdown offered: Markdown + PDF (document type). PNG offered: PNG (whiteboard). Word is never taken.
- **Click allow-list** (`chrome/artifact_export_ui.js`, `clickAllowed`): the driver clicks only the title button (inside the "Artifact controls" banner), the menuitem named exactly `Export`, a `Markdown`/`PDF`/`PNG` button inside the export dialog, `Dismiss` inside the tip dialog and `Close` inside a dialog. Anything else (Delete, Rename, Duplicate, Share, Permissions, Word, ...) throws `blocked_click` and is never clicked. Tests assert this over a fake DOM that contains all of those items.
- **Capture** (MAIN world, armed per run by a nonce'd message from the relay, disarmed afterwards): wraps `URL.createObjectURL` to read Blobs, intercepts `<a download>` clicks (prototype `click`, dispatched click events and a capture-phase listener), reading the suggested filename and SUPPRESSING the real download, and notes `fetch` responses with `Content-Disposition: attachment`. Bytes leave as base64 to the relay, which hands them to the driver; the driver returns them to the background in its reply. Files over 25 MB are refused.
- **Tab or window**: default is the inactive tab; if a format times out (~20 s) the capture is retried ONCE in an unfocused normal window (`chrome.windows.create({focused:false})`), for the timed-out formats only. `scry.artifactsExportMode` = `tab` | `window` forces one. The tab/window is always closed; the capture scripts are unregistered after every attempt.
- **Ingest contract**: `files` gain `export/document.md` (text/markdown) and `export/document.pdf` (application/pdf), also in `manifest` with `"source": "export"` (sha256 computed here, lowercase hex). A whiteboard export goes in `png` with `origin: "export"` (the thumbnail is then not fetched; otherwise it stays `origin: "thumbnail"`). `artifact.subtype` = `document` | `whiteboard` | null. `fetch_report.export` = `{mode, formats_offered, captured[{format,bytes,content_type}], failed[{format,reason}], ms}`. Format sanity checks (PDF magic, PNG magic, UTF-8 markdown) run before sending.
- **Planner**: Scry's `GET /api/artifacts/state` rows may carry `exports` (path -> sha) and `png_origin`. A typed artifact is re-captured (`missing_export`) when it lacks both document exports and an export-origin PNG; missing `exports`/`png_origin` (old server) means unknown -> capture, but only once per `updated_at` (success memo). A failed export backs off 7 days keyed by `(id, updated_at)` (`artifactsExportTried` in storage); the rest of the artifact is still ingested.
- **Snippets**: nothing in the collector skipped `kind: "snippet"` by kind; they are captured like pages (detail, files, type = content type) and `fetch_report.snippet` = `{files, content_type, reason}` records why one produced no file (`no_files`, `download_failed`, ...). A failed detail is recorded in the run's errors as `detail_<status>`.
- **Artifacts: test capture** now also runs a dry-run export test on one document-type and one whiteboard artifact (if present), printing formats offered, mode and per-format bytes/content type or failure reason. Nothing is saved and nothing is sent to Scry.
- Review fixes: an export dialog with no Markdown/PNG button reports `no_formats_offered` (failure + 7-day backoff, never a success memo); a dialog opened on its Share pane gets only the `Export` radio of the `Share or export` radiogroup clicked (own allow-list kind `radio`); at most 10 `missing_export` recaptures per run (`ARTIFACT_EXPORT_MAX_PER_RUN`, rest next run, `export_deferred` in the summary); pngTried / too-large / export backoffs are persisted after each artifact; download suppression is per click (a reused `<a download>` is suppressed every time); partial success marks captured formats done and retries only the failed ones; `text/plain` counts as Markdown only with a `.md` filename.
- **Unverified when written** (run Artifacts: test capture): the real Export dialog's accessible names and roles beyond the probed ones, that Markdown/PDF are produced via Blob + `<a download>` (a pure navigation download cannot be intercepted), and whether an inactive tab renders enough to produce the files (hence the window fallback).

## [3.6.0] — Artifact collector

- New: captures the owner's claude.ai **artifacts** (the `/api/frame/*` surface) and pushes them to Scry (`GET /api/artifacts/state`, `POST /api/artifacts/ingest`). HTML/SVG/markdown/code pages are stored verbatim; typed artifacts (vendor "Whiteboard" etc.) are stored as their database rows plus a thumbnail PNG, never re-created. The vendor app under `artifact-type/` is listed in the manifest but its bytes are never uploaded; files over 25 MB are recorded in `fetch_report`; every file's sha256 is verified against the vendor's before sending (mismatch is not sent, and is reported).
- New `chrome/artifacts.js` (pure planner/payload/strategy helpers + the collector). Requests go through one gate (the ChatGPT gate machinery: >= 1 s apart, shared 429 cooldown, a second 429 aborts the run). Sequential; at most one background tab at a time.
- **Typed artifacts**: the extension opens the artifact's `open_url` in a background tab (inactive), and two content scripts (`artifact_capture_main.js` MAIN world, `artifact_capture_relay.js` isolated), registered dynamically with `chrome.scripting.registerContentScripts` only while a capture tab is open and unregistered afterwards (nothing is injected into claude.ai/artifact/* otherwise), record the parent page's own `/api/frame/db/*/call` query responses (collection + docs only, never the request token). The tab is always closed; capture ends after ~5 s without a db call (20 s if none arrive) or 45 s.
- **Schedule**: its own daily `chrome.alarms` alarm (`scry-artifacts`, first fire 45 min after registration, registered only if absent), skipped while a continuous-sync wake is running. **Off by default**: Options > Artifacts > "Collect artifacts once a day". A manual **Collect artifacts now** button sits beside it.
- **Artifacts: test capture** (Options > Artifacts): a dry run (list, detail, one file download per strategy, thumbnail, one typed artifact's tab capture) that pushes nothing and prints only counts, HTTP statuses, content types, byte sizes and which download strategy worked, with a Copy button.
- manifest: new host permission `https://*.frame.claudeusercontent.com/*` (no static content scripts). **Chrome/Brave asks the owner to re-approve the extension after this update.**
- **Unverified when written** (the test capture exists to settle them): how page files are downloaded (strategies tried in order: `__frame_t=<assetToken>` query, with/without cookies, `Authorization: Bearer`, `x-frame-t` header), whether the thumbnail is fetchable from the background, and whether the background-tab capture sees the db calls.

## [3.5.0] — Self-configures from a bundled scry-config.json

- The Scry installer can drop `chrome/scry-config.json` (`{"url": "...", "token": "..."}`) next to `manifest.json`. On install and on every service-worker startup, if no Scry URL and token are stored, the extension reads that file and seeds the `scry` settings (trailing slashes stripped; other `scry` keys preserved). A missing or invalid file is ignored silently (normal unbundled install).
- **Seeding rule:** first seed only when BOTH url and token are absent or empty; the seeded values are also stored as `scry.seeded`. **Token rotation:** when the file later changes and the stored url/token still equal `scry.seeded` (never hand-edited), url/token/`seeded` are updated to the file's. Hand-edited settings are never touched. Tokens shorter than 16 characters (options.js's minimum) are rejected. Seeding never calls `permissions.request`. The file is gitignored so a real token is never committed.
- The popup shows a single **Allow access to Scry** button when a URL and token are configured but host permission for that origin is not yet granted (Chrome only allows the prompt inside a click). It reuses `hasScryPermission`/`ensureScryPermission`.
- New `chrome/bundled_config.js` (pure helpers + seeding glue) with `tests/bundled_config.test.js`. Not browser-tested.

## [3.4.0] — Per-file fetch failures reach Scry

- Every ingest push now carries `file_failures[]` (one `{file_uuid, kind, reason, status, on_branch, error}` per file that could not be fetched; omitted when empty) and a `fetch_report` `{attempted, stored, failed, client_version}` whenever file capture was attempted, for both ChatGPT and Claude. Scry can now tell "dead at the vendor" from "client never tried" and "transient". The ingest response's `failures_recorded` is surfaced as `failuresRecorded`.
- `classifyFetchFailure` maps errors to `not_found | forbidden | gone | too_large | rate_limited | server_error | network | no_signed_url | other`. ChatGPT's metadata route answers dead ids with HTTP 200 `{status:'error', error_code:'file_not_found'}`; that is classed `not_found` (`user_mismatch` -> `forbidden`, other error codes stay `no_signed_url`).

## [3.1.0] — Claude is a per-source enable; ChatGPT backs off

- **Claude is now switched on/off like ChatGPT.** New **Claude.ai — enable** checkbox in Options (on by default, so existing installs keep working); "Continuous background sync for Claude" and the Organization ID controls sit beneath it. With Claude off: no Claude tab on the dashboard, no organization lookup, no listing, no reconcile status pass, no background wakes, no Claude line in the popup or dashboard footer, and the popup's *Sync this conversation* on a claude.ai tab says Claude is disabled in Options. If no source at all is enabled, the dashboard shows a plain "enable a source in Options" message and makes no network calls. The earlier "Claude always on" ruling is reversed.- **ChatGPT backs off, significantly.** The 15-minute sync was fine; the *initial* catch-up against a fresh Scry host (thousands of conversations pushed at once, 4 conversations x 3 images in parallel) was heavily rate limited. Now:
  - **One gate for every chatgpt.com request** (session, list pages, conversation bodies, image metadata and bytes): at most one in flight, with a minimum gap between starts (list 400 ms, body 1 s, image 750 ms). ChatGPT batch concurrency is 1 and the per-conversation image pool is 2.
  - **A 429 stops every lane.** The shared cooldown is the server's `Retry-After` when present, otherwise 60 s, 2 min, 4 min, 8 min, then 15 min (back to 60 s after 10 quiet minutes). Only the failing request is retried (3 times), after the cooldown. The first 429 of each cooldown logs every response header to the service-worker console (`Scry ChatGPT 429 headers: ...`) so we finally learn whether `Retry-After` is sent.
  - **Long waits keep the service worker alive** (a ping every 20 s).
  - **Catch-up in slices.** The deep reconcile pushes at most 150 conversations per pass; if more are wanted, a one-shot alarm (`continuousSync:chatgpt:catchup`) runs another pass 20 minutes later until nothing is left. The popup and dashboard footer show "ChatGPT: catching up - N remaining". Claude's deep pass is unchanged.
  - **Cooldowns carry across wakes.** A wake that ends inside a cooldown pushes `nextAllowedAt` out to it; a wake that hits 3 cooldowns stops starting new conversations.
  - **Review hardening.** The cooldown (end time and escalation level) is written to storage the moment a 429 starts it and restored at the next wake start (if the last cooldown ended under 10 minutes ago), so a recycled service worker cannot walk back into the 429. A live wake refreshes its `running` stamp every 5 minutes (and on the gate's keepalive tick), so a 15-minute cooldown wait is never mistaken for an abandoned run. Catch-up passes skip conversations that already failed in the chain (the daily deep pass retries them), so persistent failures cannot starve the slice. A Scry-side failure (reconcile or ingest) no longer re-arms the catch-up chain; the daily deep pass does. Each gated request times out after 60 s as an ordinary failure, so one hung fetch cannot block the queue.
  - Tunables are all in one block at the top of `chrome/chatgpt_adapter.js`.
- +77 tests (414 total), all with injected clocks. Not yet exercised against live chatgpt.com.

## [3.0.1] — The Synced badge is Scry's answer, not this browser's memory

- **Bug:** the dashboard's per-row Synced badge came from the browser-local `scrySyncedMap` (what *this* Chrome had pushed). On a fresh profile that map is empty, so every conversation read "missing" regardless of what Scry holds — the owner hit it after restoring Scry on another machine. The approved design always said the column comes from Scry's reconcile.
- **Fix:** after each source is enumerated (and after any sync action, or via a new **Refresh status** button), the dashboard runs a read-only reconcile against Scry and draws the badge from the answer (`badgeFromReconcile`). With the server's new per-id `buckets` (scry PR for `feat/reconcile-per-id-buckets`): missing / incomplete / stale / synced. Against an older server: "needs sync" / synced. If Scry cannot be asked at all: "?" with "no answer from Scry" — never "missing". Ids are sent in chunks of 2,000 and the reports merged. The local map is now only a tooltip ("last pushed from this browser").
- A failed status pass shows one inline line with the HTTP status, so an auth or URL problem is visible instead of masquerading as missing conversations.
- +5 tests (329). Not yet exercised in Chrome by the builder; owner's reload is the live check.

## [3.0.0] — One dashboard, two sources

- **The dashboard is now source-aware.** Tabs per enabled source (`Claude 1,204 · ChatGPT 318`, counts from enumeration); a single-source user sees one tab and no switcher; a ChatGPT tab is hidden entirely while chatgpt.com is signed out. Same table, search, sort and bulk actions for both: *Sync selected*, *Sync last N days*, *Reconcile & sync*. Per-row: sync, and open at the source. **Delete-from-source appears only in the Claude tab**, gated exactly as before; ChatGPT has no delete anywhere. Active tab is remembered.
- **Claude enumeration is off the tab relay.** The dashboard lists conversations by direct credentialed fetch (the path continuous sync has used since v2.5.0) and **auto-detects the organization id the same way** (`detectClaudeOrgId`, credentialed `GET /api/organizations`, same selection rule the content script used). No claude.ai tab needs to be open. `content.js` remains only for the in-page Claude buttons.
- **The standalone ChatGPT page is retired** (`chatgpt.html`/`chatgpt.js` deleted). The popup's *Sync this conversation → Scry* follows the active tab's site — claude.ai or chatgpt.com — and is disabled with a hint elsewhere.
- **Options restructured:** Scry connection; a **Sources** block (Claude: org id auto-detected and editable, continuous toggle; ChatGPT: enable, continuous toggle, and the one-line reason delete is not offered); Backup & restore; Model display (Claude only). **Source checkboxes now persist on change** — in 2.8.0 they only saved via the connection block's Save button, which is why enabling ChatGPT appeared to do nothing.
- **Image fixes from the bulk-push measurement:** `buildChatGptFileBlob` recovers the real image type from the data's magic bytes or the file name when chatgpt.com sends none (28 of 88 blobs had landed as `application/octet-stream`); `fetchChatGptFileBlobs` runs at most 3 fetches at once (one 36-image conversation had lost every image to a rate-limit storm). The ChatGPT sub-status ("images N/M", "rate limited — waiting Ns") is back via an `onStatus` hook through the sync core.
- **Deviations from the approved mockup (Projects removal confirmed by the owner: "I don't need it"):** the Claude **Projects** column and filter are gone (they were the last tab-relay dependency and not in the mockup); ChatGPT rows show no model (the list endpoint carries none); "Scry: connected ●" reflects configuration, not a live ping; *Sync all* is replaced by select-all + *Sync selected*.
- Fixed in passing: *Mark all as exported/new* wrote to a key nothing read (now `scrySyncedMap`); duplicate status helpers consolidated into `scry_client.js`.
- `jszip.min.js` stays only because `background.js` still injects it into claude.ai tabs; nothing calls it. Adapter export renderers remain, unreferenced, pending cleanup.
- +54 tests (323 total).

## [2.9.0] — One sync core for every caller

- **`chrome/sync_core.js`** — `syncBatch(source, ctx, scry, items, { concurrency, onProgress, signal })` and `reconcileAndSync(source, ctx, scry, conversations, { onProgress, signal, cap })` are now the only implementation of the batch loop and the reconcile-then-sync flow. The continuous engine, the Claude dashboard and the ChatGPT page all call them; the dashboard's and the ChatGPT page's private copies are gone. A fix to either flow now lands once (the v2.5.4/v2.5.5 staleness fix had to be applied twice, which is why this existed as a TODO). Progress and cancel are injected callbacks, so each caller keeps its own UI; trigger and planning (alarm-driven watermark walk vs. a button over a selection) stay per caller by design.
- **`chrome/sources.js`** — the `SOURCES` registry and the per-source pure helpers moved out of the alarm engine so pages can use a source without loading it. `SOURCES.chatgpt.syncOne` returns `{ status, filesStored, imageFailures }` and the core carries each item's result through `succeeded[].result`, which is how the ChatGPT page still reports "K image files stored" and visible-vs-regenerated-away misses.
- **Behaviour changes worth knowing:** the dashboard's manual sync now gets the same stub → Scry-reconcile → skip classification the continuous path already had (a soft-empty claude.ai stub Scry says is tombstoned or complete counts as a skip, not a failure). The dashboard's reconcile modal shows a generic "re-syncing N…" during the run and the missing/incomplete/stale breakdown in the completion toast. The ChatGPT page no longer shows the per-image "images N/M" and "rate limited — waiting Ns" sub-status mid-conversation (conversation-level progress only); restoring a status hook is on the dashboard work's list.
- Load order everywhere: `utils, scry_sync, scry_client, chatgpt_adapter, sources, sync_core, [continuous_sync — background only]`.
- +21 tests (269 total), including one proving the continuous engine and the pages resolve to the same `syncBatch`/`reconcileAndSync` functions.

## [2.8.0] — ChatGPT continuous sync; one engine, two sources; Chrome-only

- **Continuous background sync for ChatGPT**, mirroring Claude decision for decision: the same 15-minute incremental alarm and daily deep reconcile, a watermark that initialises to the newest conversation and syncs nothing on first run, reconcile-first selection against Scry, 15/30/60-minute backoff on chatgpt.com-side failures only, badge `!` after three failed wakes. Image bytes always ride along. Capture only — no delete path.
  - **One engine.** `continuous_sync.js` now holds a `SOURCES` registry (`claude`, `chatgpt`): each source supplies enumerate / syncOne / reconcile / errorDomain; every pure planning helper is reused unchanged. Sources run **sequentially** on the same alarms (`runAllContinuousSyncs`); each keeps its own state blob (`continuousSync` for Claude, unchanged, so nothing on an installed machine moves; `continuousSync:chatgpt` for ChatGPT). `reconcileWithScry(scry, items, sourceType='claude')`.
  - **Signed-out is not a failure.** If you are not signed in to chatgpt.com, the wake records "not signed in" and does nothing: no failure count, no badge, no backoff.
  - **Sources are opt-in.** Options gains **Enable ChatGPT** (default **off**, so existing installs never start hitting chatgpt.com on their own) with a nested continuous-sync toggle; a disabled source shows nothing in the popup. Claude stays on by default.
  - Popup status line shows both sources: `Claude: synced 12 min ago · ChatGPT: not signed in`.
- **Export removed.** Per the owner: the extension is sync-only for every source — Scry is the archive. The ChatGPT page loses Markdown/JSON export and the ZIP path; it is now "ChatGPT → Scry". (Pure renderers in `chatgpt_adapter.js` are retained until the page folds into the dashboard.)
- **Chrome-only.** The `firefox/` tree, frozen at the July v2.0 snapshot with none of the sync engine, is deleted. README rewritten to describe Scry Sync as it is.
- +34 tests (248 total).

## [2.7.6] — ChatGPT push: off-branch images reported softly

- Live result from v2.7.5: **2 of 3 images stored** (verified on Scry: real PNGs by magic bytes, ~2.3 MB each, linked in the view). The third was a regenerated-away attempt on a dead sibling node that chatgpt.com no longer serves (404 on every route). Failures now carry `onBranch`; the status line reports visible-image failures as errors and dead-sibling misses as "N regenerated-away image(s) no longer served by chatgpt.com, skipped". +1 test (214).

## [2.7.5] — ChatGPT push: credentialed byte fetch on chatgpt.com

- Live result from v2.7.4: a metadata route now yields a signed URL, and the bytes fetch returned **403 from chatgpt.com** — the signed URL is on chatgpt.com itself, which wants the session. `_bytesFetchOptions` now sends cookies + bearer when the download host is chatgpt.com / openai.com, and stays anonymous for the separate media host (`*.oaiusercontent.com`), which is signature-authorised. +3 tests (213).

## [2.7.4] — ChatGPT push: try files/:id/download first

- Live result from v2.7.3's status line: `files/download/:id` AND `conversation/:convId/attachment/:id/download` both returned **404** for every image_gen `sediment://` asset on a personal account. Added `files/:id/download` (the route the reference implementation's `fetchImageFromPointer` uses) as the first attempt, plus a `?conversation_id=` variant; all four are tried and every miss is reported in the status line.

## [2.7.3] — ChatGPT push: image fetch fallback + loud failures

- **Why:** the first live push with v2.7.2 stored zero image bytes and still said "Pushed ✓". Every per-image fetch failure was only `console.warn`ed. That is fixed two ways:
  - **Failures are surfaced.** `fetchChatGptFileBlobs` returns `{ blobs, failures }`; the push status now reads "Pushed N (K image files stored)" on success, or "…but images failed — 2/3 image(s) not fetched — <endpoint: HTTP status>" on failure, so the next run tells you exactly what chatgpt.com answered.
  - **Endpoint fallback.** `_fetchChatGptAsset` tries `GET backend-api/files/download/:id` and then `GET backend-api/conversation/:convId/attachment/:id/download` — the reference implementation uses both, the second for newer `sediment://` assets. A bytes-fetch that throws names the signed URL's host, so a missing `host_permissions` entry is diagnosable from the status line.
  - +3 tests with a stubbed `fetch` (fallback path, double-failure message, failures returned not swallowed). 210 total.

## [2.7.2] — ChatGPT push: image bytes travel with the conversation

- **Images now come over on push.** With the image toggle on, *Push selected → Scry* resolves every image asset in the conversation (whole tree, deduped) via `GET backend-api/files/download/:id` → signed URL → bytes, and sends them in the ingest body's `files[]` — the same contract the Claude path uses: `{ file_uuid, file_name, file_type, file_variant: 'original', data }`. Message text stays verbatim; no base64 is inlined into content or the archive.
  - **`file_uuid` is the asset id** (`sediment://file_<hex>` → `file_<hex>`, `file-service://file-<b62>` → `file-<b62>`), extracted by `chatGptAssetId` with the same "after `://`" anchoring as Scry's `extract_asset_id`, because that id is what Scry stores the bytes under and links the message's image record to. Requires the matching Scry change (scry PR #107) that keeps tool-rendered image turns and stamps image records with their asset id.
  - New pure helpers `chatGptAssetId`, `buildChatGptFileBlob`; `collectChatGptImagePointers(data, { wholeTree })`; impure `fetchChatGptFileBlobs` (per-pointer failures logged and skipped, 429-aware). Per-image progress in the status line.
  - +8 tests (57 in the ChatGPT suite, 207 total). Non-image uploads (PDFs, docs) are still not fetched — see docs/TODO.md.

## [2.7.1] — ChatGPT push: live-run hardening

- **Identity fallback.** `buildChatGptIngestPayload(body, files, fallbackConversationId)` fills `conversation_id` from the list endpoint's id when the fetched body carries none. Scry keys both the conversation row and its verbatim archive on that id; without it a push would import with no source id and skip fidelity capture entirely. A body's own id always wins.
- **Rate-limit backoff in the push loop.** New `withChatGptRateLimitRetry(fn, {maxRetries, sleep, onRetry})` waits chatgpt.com's `Retry-After` and retries (2×) on a 429 instead of failing that conversation; the page shows "Rate limited — waiting Ns". Non-429 errors propagate untouched. Body fetches in *Push selected → Scry* now go through it.
- **Copy.** The export page and the Options section no longer claim "nothing is synced to Scry"; they now say reads are read-only and nothing is ever deleted at the source.
- +7 tests (49 in the ChatGPT suite, 199 total). Image bytes are still not sent on push (known gap, see docs/TODO.md).

## [2.7.0] — Push ChatGPT conversations to Scry (Chrome)

- **The PoC page can now push selected conversations into Scry** via the same `/api/conversations/ingest` the Claude sync uses (*Push selected → Scry*). Reuses `loadScrySettings` / `ensureScryPermission` / `postToScry` from `scry_client.js`; no manifest permission change — `optional_host_permissions` already covers any Scry origin.
  - **The body goes VERBATIM.** Scry walks `current_node → root` server-side, so import and fidelity verification prune with the same code and agree by construction. `buildChatGptIngestPayload` deliberately does not reuse `normalizeChatGptConversation` (that stays for the exporters): a client-side prune would be a second branch rule in a second language, and any drift would read on the server as a permanent capture gap.
  - One conversation failing does not abort the run; failures are collected and reported per conversation.
  - **Known gap:** image bytes are not sent. The export path inlines them as data URIs into message text, which for a sync would push base64 into Scry's content and archived raw_json; they need the Claude path's separate `files[]` blob contract. Until then a pushed conversation carries its text, not its images.
  - Requires Scry's ingest to accept `mapping` bodies (scry PR #46, live). +4 tests (192 total).

## [2.6.1] — ChatGPT export: image byte capture (Chrome)

- **Images now export as real bytes, not placeholders.** The PoC resolves each ChatGPT image asset pointer (`sediment://` / `file-service://`) via `GET backend-api/files/download/:id` → signed URL → fetches the bytes → inlines them as a data URI, so uploaded images and code-interpreter plots actually render in the exported Markdown/JSON. Covers both multimodal image parts and `aggregate_result` output images.
  - New pure helper `collectChatGptImagePointers` (branch-scoped, deduped) + impure `fetchChatGptImageDataUrl` / `fetchChatGptImageDataUrls`. Image bytes are threaded through the renderers as an optional `imageMap` (no mutation of the source body); failures degrade to placeholders rather than aborting the export.
  - Export page gains a **"Fetch & embed image bytes"** toggle (on by default) with per-image progress.
  - **Manifest:** added `https://*.oaiusercontent.com/*` host permission so the extension can read the cross-origin image bytes; version 2.6.0 → 2.6.1.
  - +6 tests (38 in the ChatGPT suite, 188 total). Still read-only; still no Scry sync.
  - **Known limits:** signed URLs on hosts other than `*.oaiusercontent.com` will fall back to placeholders (add the host to permissions if OpenAI changes it); original non-image file bytes and Canvas/artifacts remain unsupported (see docs/TODO.md).

## [2.6.0] — ChatGPT export (read-only PoC, Chrome)

- **New ChatGPT source adapter (proof of concept).** Read-only export of ChatGPT conversations to Markdown or JSON, proving the data path end-to-end without touching the Scry sync pipeline or backend.
  - **`chatgpt_adapter.js`** — the ChatGPT counterpart to the Claude-specific layer (content.js + utils.js). Pure, unit-tested transforms: walk ChatGPT's `mapping` tree from `current_node` to root (the analog of Claude's `getCurrentBranch`), drop system/hidden/empty turns, extract text across content types (text, multimodal_text with image placeholders, code, execution_output), normalize to a source-agnostic `{ id, title, created_at, updated_at, model, messages[] }` shape, and render Markdown/JSON. Plus browser-side fetchers for chatgpt.com's `backend-api` (bearer-token auth via `/api/auth/session`, paginated conversation list, conversation body).
  - **`chatgpt.html` / `chatgpt.js`** — a standalone PoC page: load your ChatGPT conversation list, export any conversation (or a multi-select ZIP) to Markdown/JSON. Reachable from Options → *ChatGPT Export (Beta)*.
  - **Manifest** — added `chatgpt.com` / `chat.openai.com` host permissions and exposed `chatgpt.html` as a web-accessible resource.
  - **Tests** — 22 new unit tests (`tests/chatgpt_adapter.test.js`) covering branch reconstruction (including superseded-branch exclusion and leaf fallback), message filtering, text extraction, timestamp normalization, and rendering.
  - **Hardened against the reference implementation** (pionxzh/chatgpt-exporter). Cross-checked the adapter against their `src/api.ts` and fixed real gaps: skip messages addressed to a tool (`recipient !== 'all'`) so tool-call payloads no longer leak into exports; skip hidden `thoughts`/`reasoning_recap` and `model_editable_context`/`user_editable_context`; keep tool messages only when they render an image; send `X-Authorization` alongside `Authorization` (and plumb `Chatgpt-Account-Id` for team accounts); add `ChatGptRateLimitError` (429 + `Retry-After`); render code-interpreter images from `aggregate_result`; derive the model by scanning message `model_slug` when `default_model_slug` is absent. +10 tests (32 in the ChatGPT suite, 182 total).
  - **Scope note:** this is the *adapter + export* half only. A true ChatGPT *sync* additionally needs the Scry backend to learn `source_type: 'chatgpt'` (ingest / reconcile / verify-deletable), which lives outside this repo. Firefox mirror, image-byte capture, and team-account auto-detection are pending (Chrome-first PoC) — see docs/TODO.md.

## [2.0.1]

- **Retry transient sync failures.** A single image-heavy conversation could fail with `TypeError: Failed to fetch` when Scry's Flask dev server dropped the large POST mid-flight. The sync loop now retries each ingest POST up to 2× with linear backoff (via a new tested `withRetry` in `scry_sync.js`), retrying on a thrown network error or a 5xx — but not on 4xx/auth. Failures that still exhaust retries continue to be caught per-conversation and picked up on the next run (they're never marked synced). 5 new unit tests.

## [2.0.0] — Scry Sync

- **The extension is now "Scry Sync," not "Claude Exporter."** Its sole purpose is pushing Claude.ai conversations (with images) into Scry, so all file-export functionality has been removed — UI *and* code.
  - **Removed:** the format/artifact/zip controls, Export All / Export Selected, per-conversation file download, and the content-script export handlers. Deleted the now-unused export code from `utils.js` (`convertToMarkdown`, `convertToText`, the artifact extractors, `convertArtifactFormat`, `extractArtifactFiles`, `getFileExtension`, `isProgrammingLanguage`, `addImagesToFolder`, `downloadFile`) and their tests. `content.js` no longer injects JSZip/utils (just `content.js`).
  - **Popup** → Sync this conversation to Scry, Open Sync Dashboard, Settings.
  - **Browse page** → the Sync Dashboard: per-conversation Sync buttons, **Sync all** / **Sync last N days** (default 7), and a status column now driven by sync state (needs-sync / synced) instead of export state.
  - **Options** → *Scry Sync* section (URL + token + Test Connection) is the primary setting; org ID, backup/restore, and display prefs remain.
  - **New `scry_client.js`** holds the shared imperative sync (fetch body → fetch image bytes → POST) used by both the popup and the dashboard; pure transforms stay in `scry_sync.js` (unit-tested).
  - Kept the image/branch/model/backup helpers in `utils.js`. Test suite: 53 passing (export tests removed; sync/image/model tests retained).

## [1.11.0]

- **Sync to Scry (Chrome).** Push Claude.ai conversations — including images — directly into a [Scry](https://github.com/mbrichman/scry) instance as first-class conversations, instead of only downloading files. This is the one path that can carry image *bytes* into Scry: only the extension has the authenticated claude.ai session to fetch them.
  - **Options** gains a *Scry Sync* section: server URL + service token, with a Test Connection button. The token is stored in `chrome.storage.local`; the host permission for the configured origin is requested on save (via `optional_host_permissions`).
  - **Browse page** gains *Sync all to Scry* and *Sync last N days* (default 7) controls. Sync is a streaming pump — one conversation fetched, image bytes base64'd, POSTed, then discarded — so memory stays flat regardless of library size (no 3000-conversation blowup).
  - Incremental sync filters the conversation list by `updated_at` client-side and skips conversations already synced at their current version (tracked in `chrome.storage.local`), so re-runs are cheap and resumable.
  - Idempotent on Scry's side (keyed on `source_type='claude'`, `source_id=uuid`); images land as base64 data-URL attachments Scry renders inline, and its pipeline (embeddings/segmentation/memory) runs unchanged.
  - New tested module `chrome/scry_sync.js`: `buildIngestPayload` (prune to current branch + attach image data-URLs), `selectConversationsSince`, `filterUnsynced` — 9 unit tests. The Scry endpoint (`POST /api/conversations/ingest`) and importer changes live in the Scry repo, covered by their own pytest slices.
  - **Firefox:** not ported (Chrome-only, matching the image feature).

## [1.10.18]

- **Image extraction (Chrome).** Uploaded/pasted images (`chat_messages[].files[]` with `file_kind === 'image'`) are now exported, not just their metadata. Each image's bytes are fetched same-origin (credentialed) from its `preview_url` (full-size variant; `thumbnail_url` fallback) and saved into an `images/` folder. Asset filenames are keyed on `file_uuid` so references and saved files always agree without shared dedup state.
  - Applies to **all formats**: when a conversation contains images, a single-file export automatically becomes a `.zip` (conversation file + `images/`), mirroring how artifact extraction already forces a ZIP. No images → behavior unchanged (lone file).
  - **Markdown** references each image inline as `![name](images/<uuid>.<ext>)`. **Text** notes an `[Image: <name>]` placeholder (plain text can't embed bytes). **JSON** keeps its raw `files[]` data (preview URLs already present) and gets the local `images/` folder alongside.
  - `images/` is placed as a sibling of the conversation file in every layout: zip root (plain/nested), `Chats/images` (flat artifact export), `<conversation>/images` (nested per-conversation), and per-conversation in Export All / Export Selected.
  - New shared helpers in `utils.js`: `getImageExtension`, `imageAssetName`, `imageAssetUrl`, `getMessageImageFiles`, `collectImageFiles`, `addImagesToFolder`. Failed image fetches are logged and skipped, never aborting the rest of the export. Six regression tests added.
  - **Firefox port pending** — this shipped in `chrome/` only; `firefox/` still needs the same changes to restore Chrome/Firefox parity (per CLAUDE.md, Chrome is canonical).

## [1.10.17]

- Import Backup now asks merge-vs-replace **before** opening the file picker (was after). Click Import Backup → modal asks "Merge with current data" or "Replace all current data" + "Choose File…" → file picker opens → import runs with the chosen mode. Lets you back out before navigating filesystem, and removes the awkward two-step confirmation. The modal no longer shows file contents (snapshot/export counts, creation date), since the file isn't selected yet — file validation still happens after selection.
- `importBackup(file, onComplete)` → `importBackup(file, mode, onComplete)`; the modal helper is now `showImportModeModal(onConfirm)` and lives at the caller layer (options.js / browse.js) rather than inside `importBackup`.

## [1.10.16]

- "Export Selected" now exports every checked conversation, including ones currently hidden by the funnel filter or search. Before, the export was intersected with `filteredConversations`, silently dropping checked-but-not-visible chats. The header checkbox still operates only on visible rows (unchanged).

## [1.10.15]

- Fixed artifact extraction silently dropping all artifacts in conversations where Anthropic's `enabled_artifacts_attachments` setting is false. In that mode Claude uses the skills-runner `create_file` MCP tool instead of the legacy `artifacts` tool — same `display_content` shape (json_block with language / code / filename), different `tool_use.name`. The v1.9.1 strict allowlist (`name === 'artifacts'`) was rejecting it. Allowlist now accepts `'artifacts'` or `'create_file'`. Added two regression tests covering the create_file pattern and a negative case for non-artifact skills tools (`view`, etc.) that share the same display shape.

_Published_

## [1.10.14]

- Single-conversation export toast now includes the artifact count when applicable: `Exported: X with N artifact(s)` when artifacts were extracted, `Exported: X` otherwise. Tracked via a function-scope `artifactCount` set inside the extraction branch so the unified post-save toast can read it without restoring the old double-toast pattern.

## [1.10.13]

- Fixed duplicate toast on single-conversation export. `exportConversation` was emitting three toasts on a successful export ("Exporting X...", then a branch-specific "Exported: X with N artifact(s)" or "Exported: X (no artifacts found)", then the unified "Exported: X" at the end). Removed the branch-specific toasts in Chrome — the unified post-save toast already covers all branches. Firefox already had this pattern; Chrome had regressed.

## [1.10.12]

- Chrome/Firefox parity sync — multiple files had quietly drifted out of sync over recent edits. Brought Firefox into line with Chrome (the canonical copy per CLAUDE.md):
  - `popup.html`: removed Chrome typo `dd` after `--error-text: #ff9999;`; synced Firefox `label { margin: 6px 0 }` → `6px`
  - `browse.html`: synced Firefox `td { padding: 15px }` → `15px 20px`; removed stale `.btn-view` CSS from Firefox (cleanup missed in v1.10.9); bumped Firefox body `min-width` 1140 → 1200 and added `min-width: 1200px` to `.container` to match Chrome's recent layout tweak
  - `browse.js`: synced Firefox tooltip label `"Now using"` → `"Currently"`
  - `options.html`: synced Firefox `width: 800px` → `810px`
  - `content.js`: removed Firefox-only `[Claude Exporter]` debug `console.log` statements from the top of the file
- Two functional differences left untouched pending direction: `browse.js` toast handling in `exportConversation` differs (Chrome emits inline `showToast` calls per branch; Firefox has them removed with a `// Toast handled below after timestamp save` comment).

## [1.10.11]

- Browse table: checkbox column now `text-align: right` so the checkbox stays anchored to the right edge with consistent padding when the table grows on wider viewports (was `text-align: center`, which drifted the checkbox toward the middle of an expanding cell).
- Browse table: column headers get `white-space: nowrap` and slightly more `padding-right` (25px) so the header text always stays on one line and never collides with the sort-direction arrow.

## [1.10.10]

- Browse page `body { min-width: 1140px }` so the page itself never shrinks below the table's natural width. When the viewport is narrower, the page (not the table) scrolls horizontally — the table always displays all columns at full width, no clipping, no shrinking.

## [1.10.9]

- Removed the redundant "View" button from the browse table — the chat name in the Name column already links to the conversation. Dropped the button, its click handler, and the `.btn-view` CSS.
- Browse table no longer scrolls horizontally on its own. `.conversations-table` is back to `overflow: hidden`, so when the viewport is narrower than the table's `min-width` (now 1100px, was 1200px), the **page** scrolls horizontally instead of the table container. Cleaner — single scrollbar.

## [1.10.8]

- Narrow-viewport fix follow-up: `flex-wrap: wrap` cascaded down into `.export-controls-wrapper`, `.export-settings`, `.export-row`, and `.export-section` so the individual export-options checkboxes and dropdowns can wrap to multiple lines instead of forcing the body wider than the viewport. With the page no longer overflowing, the table's own `overflow-x: auto` scrollbar now actually does the work for the table.

## [1.10.7]

- Better narrow-viewport behavior on the browse page:
  - Header `.controls` now wrap (`flex-wrap: wrap`) so search/filter/export controls flow to multiple rows on narrow windows instead of forcing the whole page wider than the viewport
  - Table given `min-width: 1200px` so the v1.10.6 `overflow-x: auto` on `.conversations-table` actually triggers — table scrolls horizontally within its container instead of getting cramped or clipped

## [1.10.6]

- Fixed browse table being cut off on the right when the browser window is narrower than the table — `.conversations-table` was `overflow: hidden`, which clipped and suppressed any scrollbar. Now `overflow-x: auto`, so the table scrolls horizontally when needed while keeping rounded corners.

## [1.10.5]

- Slimmed the Contact & Diagnostics section: replaced the three buttons (Email developer / Generate diagnostics / Clear log) with two inline links in a single sentence. "Clear log" removed entirely — and `clearDiagnosticsLog` dropped from `utils.js` since nothing calls it.
- Added a `.section a` link style so anchors inside option sections pick up the page's `--link-color` and `--primary-hover` instead of falling back to browser defaults

## [1.10.4]

- Browse page settings dropdown (and other UI controls) are now interactive immediately on page load — `setupEventListeners()` runs right after `initTheme()` instead of waiting for `loadConversations()` to finish. The settings gear, filter funnel, search bar, and sort headers all work while conversations are still loading.

## [1.10.3]

- New Options section: **Contact & Diagnostics**
  - **Email developer** — opens a mailto with a pre-filled subject including the version and a short body template
  - **Generate diagnostics** — downloads `claude-exporter-diagnostics-YYYYMMDD-HHMMSS.json` (extension/browser version, counts of stored records, current preferences, `orgIdConfigured` boolean, and the last 50 captured errors)
  - **Clear log** — wipes the captured error ring buffer
- Each context (popup / browse / content script / options) now registers `error` and `unhandledrejection` listeners that push sanitized entries to a 50-entry ring buffer in `chrome.storage.local` (`errorLog` key, FIFO). All UUIDs are replaced with `<id>` at capture time so identifiers are never persisted.
- Privacy stance: nothing is transmitted automatically. The diagnostics file stays local until the user chooses to attach it. Org ID itself is never included (only a boolean indicating whether one is configured). No conversation content is captured.

## [1.10.2]

- Removed "Test connection" from the browse settings dropdown — it's already available in Advanced Options (next to Save Settings)
- Model column "*" bounce marker now matches the badge color per family (Sonnet/Opus/Haiku/default), full opacity
- Tooltip on bounced model cells now fires when hovering the badge or the asterisk (wrapped in a `.model-cell` with the `title` attribute)
- Popup header title is now read from `manifest.name`, so the testing branch's "Claude Exporter Beta" appears in the popup automatically. CLAUDE.md updated.

## [1.10.1]

- Browse page funnel menu: new "Search projects" option (below the existing status filters, separated by a divider). When selected, the search bar matches against project names (placeholder updates to "Search projects by name...") and the table shows conversations whose project name matches. Status filters do not apply in this mode.

## [1.9.17]

- Reverted v1.9.16's two-column Model Display layout — the original stacked layout reads cleaner, especially with the longer descriptions

## [1.9.16]

- Browse dropdown's "Edit Org ID" and "Advanced Options" now open the options page in the **same tab** instead of a new one — the browser back button returns to the browse view
- Browse page reloads itself on bfcache-restored pageshow, so preference changes (model display, date/time format) take effect after hitting Back without needing a manual refresh
- Options page: Model Display radios laid out in a two-column grid

## [1.9.15]

- Backup filename revised to `claude-exporter-backup-YYYYMMDD-HHMMSS.json` (was `claude-database-YYYY-MM-DDTHH-MM-SS.json` in v1.9.14). Matches the YYYYMMDD-HHMMSS timestamp format used by conversation/artifact exports

## [1.9.14]

- Backup filename changed from `claude-exporter-backup-(timestamp).json` to `claude-database-(timestamp).json`
- Browse table Model column display is now configurable. Defaults to **Original** (first-seen model, the v1.9.4 behavior); a new "Model Display" section in Options lets you switch to **Current** (v1.9.12 behavior)
- Bounced chats keep the `*` marker in either mode; the tooltip now shows "Originally X" when displaying current, and "Now using X" when displaying original

## [1.9.13]

- Backup/Restore renamed throughout to **Export Backup** / **Import Backup** (options page buttons + browse dropdown items)
- Import now opens a custom modal showing backup contents (counts + creation date) with two modes:
  - **Merge** (default) — adds entries not present locally; keeps your current values when they overlap (per-sub-key for UUID-keyed records like exportTimestamps / modelSnapshots)
  - **Replace all** — overwrites everything with the backup's contents (the prior behavior)
- Modal supports keyboard (Esc to cancel, Enter to import) and closes when clicking outside

## [1.9.12]

- Browse table Model column now shows the chat's **current** model (was: original/first-seen, since v1.9.4). Bounced chats — where the current model differs from the first-seen one — get a `*` asterisk marker with a "Originally X" tooltip
- Rationale: the cell now reflects what model the chat will actually use if you reopen it; the original is still discoverable via the asterisk tooltip
- Sort by Model column follows the new (current) display name

## [1.9.11]

- Options page: merged "Test Connection" into the Organization ID section (next to Save Settings) and dropped the standalone "Test Your Settings" section
- Options page: button text now vertically centered (inline-flex + line-height reset; was inheriting body's 1.6 line-height)
- Options page: Date format and Time format now sit side-by-side in a two-column grid instead of stacked
- Mirrored prior `chrome/options.html` CSS tweaks (page width 800px, button padding, `.section h3` margins) into `firefox/options.html` — Firefox copy had fallen behind

## [1.9.10]

- Popup org-ID error now reads "Failed to obtain organization ID: Please set this value in Options." with "Options" as a clickable link that opens the options page
- Lowercased "Claude.ai" → "claude.ai" in all user-facing strings (popup, browse, options) to match the actual domain

## [1.9.9]

- Removed the "Organization ID not configured" setup banner from the popup — org ID is auto-detected from claude.ai on every export action, so the banner was redundant
- Updated the fallback error message when org ID detection fails: now suggests opening the popup from a claude.ai tab instead of pointing at the removed setup link

## [1.9.8]

- Markdown export now includes the `truncated` flag in the metadata block (when present in the conversation data)
- Markdown export now shows file attachment metadata per message (`file_name`, `file_size`, `file_type`) — not just `extracted_content`. File attachments render as `### Attachment: <name> _(size, type)_`; pasted content keeps the legacy `### Pasted` label.

## [1.9.7]

- Reorganized the browse settings dropdown: Date and Time format toggles moved to the options page; their slot now holds a "Backup/Restore Database" item with a hover submenu (Backup / Restore)
- Backup & Restore logic moved into shared `utils.js` so the options page and browse dropdown use one implementation
- Options page gains a "Date & Time Format" section

## [1.9.6]

- Added an "Advanced Options" link to the browse page settings dropdown (between Time and Test connection) — opens the options page, making Backup & Restore reachable directly from the browse view

## [1.9.5]

- Added Backup & Restore to the options page — download all extension data (model snapshots, export history, preferences) to a JSON file and restore it later
- Survives uninstall/reinstall, and lets you move data between browsers, devices, or extension builds (e.g. store version ↔ GitHub build)

## [1.9.4]

- Browse table's Model column now shows each chat's original (first-seen) model from the snapshot data, falling back to the current/inferred model when no snapshot exists
- Bounced chats (original model differs from current) get a `→` marker with a tooltip showing "Originally X, now Y"
- Model column sorting follows the displayed (original) model

_Published_

## [1.9.3]

- Snapshot each conversation's current model to `chrome.storage.local` whenever the conversation list is fetched (browse page load or popup "Export All") — preserves the model before a chat gets bounced to a new one on model retirement
- Records first-seen model, current model, and a change history per conversation; only the raw API model is stored, never an inferred guess

## [1.9.2]

- Added Vitest test harness for `utils.js` (52 tests covering export logic, model name parsing, artifact extraction)
- Extracted model utilities (`formatModelName`, `getModelBadgeClass`, `DEFAULT_MODEL_TIMELINE`) out of `content.js`/`browse.js` into shared `utils.js`
- Doc-linked the Anthropic model-ID schema in code comments

## [1.9.1]

- Fixed Model column header alignment with badge text on browse page
- Single-conversation "Export All" no longer wraps the file in a ZIP
- Progress modal now resets bar/stats/text on each open instead of carrying over from the previous run
- Progress modal closes immediately on Cancel instead of waiting for the in-flight batch
- Artifact extraction now filters by `tool_use.name === 'artifacts'` so bash/web_search/repl tool calls can't slip through as fake artifacts
- Fixed model name display when version has no minor (e.g. `claude-opus-4-20250514` now renders as "Claude Opus 4" instead of "Claude Opus 4.20250514")
- Light mode contrast pass: deeper model badge colors, View button border, refined palette aligned with popup
- Click the org ID row in the browse settings dropdown to copy it to the clipboard

_Published_

## [1.9.0]

- Settings dropdown menu on browse page (replaces theme toggle button)
  - Theme toggle (light/dark)
  - Org ID display with link to edit
  - Mark all as exported / Mark all as new
  - Test connection
- Settings gear icon in popup header (opens options page)

_Published_

## [1.8.13]

- Track export timestamps per conversation in chrome.storage.local
- Green dot indicator on browse page for new/updated conversations
- Status filter dropdown (All / New+Updated / Previously exported)
- Auto-select new/updated conversations on browse page load
- Stats bar shows new/updated count
- Timestamps recorded across all export flows (popup, browse, bulk)

## [1.8.12]

- Auto-detect organization ID from Claude.ai API on every export action
- No more stale org ID issues when users switch organizations
- Correctly selects the chat org (not API org) when multiple orgs exist
- Falls back to manually configured org ID if auto-detect fails
- Export buttons no longer disabled on popup load

## [1.8.11]

- 403/404 errors now show a helpful message with a link to org ID settings

## [1.8.10]

- Replaced PNG popup header with CSS gradient header
- Removed popup-header.png dependency
- Integrated version display into gradient header

## [1.8.9]

- Added version number display centered below popup header

_Published_

## [1.8.8]

- Export All from popup now always creates a ZIP for all formats (JSON, markdown, text)
- JSON Export All now fetches full conversation data (was only exporting summary list)
- background.js now re-injects all content scripts (jszip, utils, content) on install/update
- Removed stale export_summary.json toast reference

## [1.8.7]

- Added Claude Sonnet 4.6 model to default timeline
- Replaced hardcoded MODEL_DISPLAY_NAMES with smart model name parsing
- Fixed model name regex to handle dateless model strings (e.g., `claude-sonnet-4-6`)
- Removed `plaintext` language tag from thinking/pasted quadruple-backtick blocks
- Added Chrome Web Store and Firefox Add-ons links to README

## [1.8.6]

- Published to Chrome Web Store and Firefox Add-ons
- Bumped version for store submission

## [1.8.5]

- Switched to `### Thinking` / `### Pasted` headers with quadruple-backtick code blocks
- Fixed pasted text attachments missing from markdown export
- Removed redundant bug tracking from TODO

## [1.8.2]

- Multi-level sorting with shift+click
- Skip ZIP for single-file exports
- Shortened "Last Updated" table header to "Updated"

## [1.8.0 - 1.8.1]

- Full Firefox support with Manifest V2
- Mozilla-signed .xpi for permanent installation
- Theme syncing between popup and browse window
- Local timezone support in export filenames
- Cleaner filename format (YYYYMMDD-HHMMSS)
