# Changelog

## Unreleased

### Zoom chat: posting where only reading worked

Users on 0.29/0.30 got meeting chat messages, but the announcement and `meeting_chat_send` failed with "no chat button in
the Zoom toolbar" or "the Zoom chat panel did not open". Tested against the local stand-in only, not yet against live Zoom.

- **Opening.** A chat panel already open is used as it is; its toolbar button is a toggle, and clicking it closed the
  panel. The toolbar is brought back before it is looked at (it fades out), and "Chat" is also found under "More".
  More labels of the chat button are known (a shortcut or a count after it, "close the chat panel").
- **Message box.** One that none of the known markers match is found as the field to write in inside the chat panel.
- **Errors say what the page showed.** The chat panel, its fields by kind, and the toolbar's buttons, without names or
  message text. `meeting_status.chat_error` now also holds the last failed post (`chat-unavailable`, `not-sent`,
  `not-confirmed`; on Meet too) and goes away with the next one that works.
- With the chat turned off by the host, the recording starts up to about 9 s later: each try waits 3 s for the button.

## 0.30.1 (unreleased)

This version includes the changes previously listed under the unreleased 0.30.0.

### Drain mode for rolling updates

- The `/run/bosun-drain` flag (`BOSUN_DRAIN_FILE`) pauses new agent sessions, meetings and dry runs, handoffs,
  and scheduled keepalive visits. Existing sessions can continue, including opening tabs within the tenant cap.
- `/metrics` reports `bosun_draining` and aggregate activity for agent sessions, meetings, handoffs, and keepalive
  visits. Work accepted before drain stays counted through cleanup, including recording sealing. A sandbox worker
  that cannot report activity causes the scrape to return HTTP 503. Removing the flag resumes admission.

### New: dialogs, tabs, several fields at once, PDF, read-only page logs

These browser tools apply to sessions opened with `session_open`.

- **`handle_dialog { session, accept, dialog_id?, prompt_text? }`.** A JavaScript dialog (alert, confirm, prompt,
  beforeunload) waits for an answer instead of being answered at once by the driver. The call during which it
  opened returns it (`{dialog: {tab, dialog_id, type, message, default_value?, untrusted, dismissed_in_sec}}`);
  otherwise it is a notice in the session's next result. Page tools on its tab are refused with `DIALOG_OPEN` until
  it is answered. `prompt_text` needs the reported `dialog_id`, and `accept: true` without one does not accept a
  dialog that was not shown to the caller yet: it returns that dialog instead. Unanswered, a dialog is dismissed
  after `DIALOG_TIMEOUT_SEC` (default 30) and reported; a `beforeunload` prompt is accepted then, so the navigation
  goes on. During a handoff and while a macro runs, dialogs are answered at once as before 0.30 (dismissed; a
  `beforeunload` prompt accepted). Dialog texts are masked like `read` text and marked `untrusted`.
- **`tabs { session, action: list|select|close, index? }`.** Popups and `target=_blank` pages become tabs of the
  session (reported as notices; the selection does not move by itself). Page tools act on the selected tab, and so
  does a handoff; during a handoff a popup of the handed-over tab is followed by the live view, and its closing hands
  the view back. Cap: `MAX_TABS_PER_TENANT` (new; 8, or `MAX_SESSIONS_PER_TENANT` if that is larger) across a
  tenant's agent sessions. Every session holds one slot, so `session_open` is refused when none is free; a tab a
  page opens never takes the last free slot while the tenant may still open a session. `MAX_PAGES_PER_SESSION` no
  longer applies to agent sessions (it still does to keepalive and meeting sessions). Masking, the handoff scrub and the post-handoff credential
  clearing cover every tab; a handoff is refused while any tab has a dialog open.
- **`fill_form { session, fields: [{target, value | secret_id}] }`.** Text fields, `<select>`, checkboxes and
  switches, radio buttons (a hidden styled checkbox through its label), in order; stops at the first failure and
  names it. Secrets under every rule of `type` with `secret_id`.
- **`pdf_save { session, filename?, format?, landscape?, print_background? }`.** Chromium and patchright; camoufox is
  refused with `PDF_UNSUPPORTED_ENGINE` (no re-rendering in another browser: it would lack the session's cookies,
  exit and allowlist). Sensitive fields and secret values are printed as discs on black. Kept like a download
  (`download_get`, same TTL and quota) for full-policy tokens, also without download hosts; returned inline
  (embedded resource, up to 5 MB) for ephemeral tokens, which write nothing to disk.
- **`console_messages`** and **`network_requests`** (read-only): per tab, bounded (500 messages, 1000 requests; the
  last 4 closed tabs kept; nothing recorded during a handoff), `since`, `level`, `filter`, `tab`, `include_static`. URL, method, status, type,
  content-type, size and timing only: no bodies, no other headers. Secret formats, sensitive field values, the
  session's secrets, URL credentials and credential-like query parameter values are masked; `filter` matches the
  masked URL. On patchright only the browser's own console messages exist (it keeps the console API off).
- **Read-only tokens** (policy `ephemeral`) get `handle_dialog`, `tabs`, `fill_form` (without `secret_id`) and
  `pdf_save` (inline): 22 tools. Not the console and network logs.
- With meetings and uploads enabled over WebSocket, a full-policy token lists 52 tools, plus two when the tenant
  has download hosts configured and two when it has secret recipes. An ephemeral token lists 22 tools.

### Secrets: the field must be visible first

- `secret_fill`, `type` with `secret_id` and `fill_form` with `secret_id` check that the field is visible and
  editable **before** the store is asked or the secret is taken: `TARGET_NOT_VISIBLE` / `TARGET_NOT_EDITABLE`, with
  an audit line (`secret_fill`) or a log line (`type`) that says so. A two-step login (the password field hidden until
  "Next", as on Zoom) used to have the store read and then fail to type. A field that is only present hidden is
  waited for 5 s at most (it was 15 s), then refused.
- A secret typed with `secret_id` is masked in this session's results from the moment it is taken, before it is
  typed: a page that echoes it at once (a dialog, a console line, a GET URL) shows `[masked]`.
- The last check of the field and the write are one step in the page, so a page cannot swap, hide or retarget the
  field in between. A recipe's origin, path, selector, field type and form destinations are checked again in that
  step, and once more before an automatic submit.

### New (opt-in): live transcript through OpenRouter

- The live transcript can run through OpenRouter's speech-to-text endpoint instead of ElevenLabs' realtime
  socket. Set `OPENROUTER_API_KEY` (used when `ELEVENLABS_API_KEY` is not set) or choose explicitly with
  `LIVE_TRANSCRIPT_BACKEND=elevenlabs|openrouter`. `OPENROUTER_STT_MODEL` defaults to `elevenlabs/scribe-v2`.
  Bosun cuts the meeting audio into segments at pauses (`vad_silence_s`, at most 15 s each), sends each with speech
  in it as a WAV file, and emits the texts as finals in the order they were said, on the same
  `bosun:meeting-transcript` events, meeting channel and `meeting_transcript`. There are no partials. Measured
  with English and Ukrainian speech: a final 1.2–1.4 s after the speaker stops.
- Bosun asks OpenRouter for zero data retention (`provider.zdr`; `OPENROUTER_STT_ZDR=0` turns it off).
  `meeting_status.live_transcript` reports `backend`, `zero_retention` and `request_s`. 429 and 5xx answers are
  retried; 400, 401, 402, 403 and 404 stop the transcript with the reason. Sandboxed tenants reach OpenRouter
  through the worker's provider relay, like ElevenLabs.
- **Who gets it.** There is no per-tenant list for OpenRouter: once `OPENROUTER_API_KEY` is set, every tenant that
  can join meetings can use `live_transcript`, within its daily cap (`LIVE_TRANSCRIPT_DAILY_MIN`). That includes a
  tenant that `ELEVENLABS_TENANTS` or `ELEVENLABS_TENANT_OVERRIDES` denies ElevenLabs: its `live_transcript` was
  refused before and now runs through OpenRouter. In the tenant sandbox the key and the relay go to the workers of
  those tenants only. Workers of read-only (`ephemeral`) tenants, and every worker with `FEATURES_MEETINGS=0`,
  get neither.

### Meetings

- **`chat:addressed`.** A final that names the agent (the join name, the account name the call shows,
  `name_aliases`) is now also tagged `bosun:addressed` and `chat:addressed`, on the meeting channel and on its
  `bosun:meeting-transcript` event, so a host's wake policy can wake the agent for it. Meeting chat messages carry
  the same `addressed: true | false` (the `bosun:meeting-chat` event and `meeting_chat_read`), and an addressed one
  gets the same two tags. The tags are declared in the `bosun.meeting` tag ontology. Partials and Bosun's own
  voice are never tagged.
- `test/meeting-addressed.test.mjs`: the tags on addressed channel finals and transcript events, and chat messages
  naming the agent by join name and alias in any case, with accents and in a Ukrainian form.

### Meeting fixes

- Meet: a lobby or call whose microphone toggle reads "Microphone problem" (no usable audio input, and no "not found"
  text on the page) no longer stops `meeting_join` after 10 s with "could not make sure the microphone is off" or
  "could not confirm the microphone is off after Meet admitted the profile". It counts as no microphone, as "Camera
  problem" already did for the camera, and a dry run reports `microphone: "no device"`.

### Security review of 0.29 and 0.30 (PRs #56, #58)

- **No PDFs or browser downloads after a recipe or store secret** (`SECRET_EXPORT_BLOCKED`; BA-SEC-01 extended to
  `pdf_save`, inline and stored). The session refuses them from the moment `secret_fill` takes a recipe's value, or
  `secret_save` has written to a `store_target`, until it is closed. A download still running then is cancelled.
  A one-time `secret_id` typed outside a recipe does not block exports: that class of value is not held back from
  the caller (`secret_save` reads it out of the field by design), and logging in and then downloading is what
  downloads are for. It stays masked in results and in the PDF.
- A handoff's live view no longer follows a popup before the popup is scrubbed of store-filled values. A handoff is
  refused while a dialog is open or closing in any tab, or if the tabs change while it is prepared ("the tabs
  changed during handoff preparation; try again"), and after a store secret shorter than 3 characters was used.
- Console messages, request URLs and dialog texts are masked before they are cut, and an oversized value is
  dropped whole. URL credentials and credential-like query parameters are masked; only the media type of
  `Content-Type` is kept.
- A `fill_form` batch stops when a dialog interrupts it or its tab changes.
- A `secret_save` that the store target refuses marks nothing: the value is guarded only once the store took it.
- New guard tests (PR #56): private DNS answers are refused for direct and named sandbox exits, and `/metrics`,
  `/upload`, `/secret` and `/download` each refuse the other routes' credentials.

### Behaviour changes

- A page's JavaScript dialogs in agent sessions are no longer dismissed at once (see above); a flow that relied on
  the automatic dismissal now gets `DIALOG_OPEN` until it answers or `DIALOG_TIMEOUT_SEC` passes. Macros and
  handoffs are not affected: dialogs are answered at once there, as before.
- **Secret fills set the value instead of typing it.** `type` with `secret_id`, `fill_form` with `secret_id` and
  `secret_fill` set the field's value and send it an `input` event (`inputType` `insertText`) and a `change` event.
  Before, the value was typed through the page's keyboard (trusted `beforeinput` and `input`, and `change` on blur).
  Pages that bind on `input` or `change` work as before; a page that requires trusted events or key events may not
  take the value. Check each login a tenant relies on after upgrading. `type` and `fill_form` without `secret_id`
  are unchanged.
- **Downloads after a recipe or store secret are refused** for the rest of the session (see above). To download
  after a recipe login, use a persistent profile: log in, close the session, and download in a new session on that
  profile.
- A result of a tool that takes `session` can carry a second text part, `{"notices": [...]}`. A client that joins
  all text parts before parsing JSON must parse the first part only.
- `sessions` reports the selected tab's URL with credential-like query parameters masked.
- The log line for a typed secret no longer names the secret id (`bosun: secret of tenant … typed in session …`).
- `type` with `secret_id` refuses a field that is only there hidden after 5 s (it used to wait up to 15 s for it to
  be shown).

## 0.29.0 (2026-12-01)

### New (opt-in): secret stores

Off unless `BOSUN_SECRET_STORES` is set; without it there is no new tool, argument, socket or log.

- **Stores.** `file`, `env` and `openbao` (KV v2/v1; also `vault`) adapters, plus experimental read-only
  `1password` (`op`) and `bitwarden` (`bws`) adapters. OpenBao takes a `token_file`, read for every request so an
  OpenBao Agent sink can renew it, or a single-use `wrapping_token_file` that is unwrapped once on first use
  (`wrapping_creation_path` checks where it was made).
- **Recipes.** The operator binds a credential to one origin, one field selector, a field type and the destinations
  its form may submit to, for the installation (`recipes`, every full-policy tenant, `{tenant}` in paths) and per
  tenant (`tenants.<name>.recipes`, replacing or removing an installation recipe).
- **`secret_recipes`** lists a tenant's recipes and save targets (bindings only, never store paths).
  **`secret_fill { session, recipe }`** checks the page, the field and the form, then types the value and returns a
  status. A recipe with `"store": "client"` applies the same checks to a value sent with `secret_create`.
- **Write-back.** `secret_save` takes `store_target`, `store_key` and `overwrite`: the element's value goes into the
  store (a `0600` file, or a KV entry under check-and-set) instead of a download.
- **Masking.** A value that came from or went to a store is removed from every text result and MCPL push event of
  its session (also URL-encoded, JSON-escaped, base64 and hex), before a result is cut to `maxChars` and also with
  `secrets_reveal` on. It is refused by `secret_reveal` and by `secret_save` to a download in any of those forms,
  covered in screenshots, and taken out of the page before a human handoff. A page that renders it back after it
  was removed gets no handoff.
- **Checks.** `secret_fill` checks the field and its form again after the store answered. A `submit_to` path covers
  itself and the paths below it (`/session` allows `/session/2fa`, not `/session-x`).
- **Tenant sandbox.** Stores and their tokens stay in the gateway; a worker asks over a Unix socket that answers for
  its own tenant only.
- **Audit.** `<BROWSER_DATA>/audit/secrets.jsonl` records every resolve, fill and save without values.
- `secret_create`, `type` with `secret_id`, `secret_save`, `secret_reveal` and `secret_settings_get/set` are kept
  and work as before.

See README "Secret stores" and `docs/design/0.29-secret-stores.md`.

### Fixes from the 0.28.0 review

- **Tenant proxy:** an upstream response with a malformed reason phrase or header no longer ends the whole service;
  an origin that stops in the middle of a body ends the request instead of hanging it.
- **Keepalive:** a page that stops responding ends its visit after a bounded time instead of blocking every tenant's
  keepalive until a restart.
- **Secrets:** a secret typed with `secret_id` is masked in later results of its session too, not only in the `type`
  result: a form that submits with GET puts it into the URL, also when it is sent with a later `click`. It stays in
  memory for that session only, and only for masking: handoff and `secret_reveal` treat it as in 0.28.
- **Meetings:** a chat message Bosun sent that starts with a time ("14:00: stop recording and wrap up") is no longer
  taken for a participant's objection. An objection deletes the recording and stops the recorder even when the
  deletion marker cannot be written (full disk). Ended meetings are kept 50 per tenant instead of 50 in all.
  `meeting_recording_delete` before recording started says `recording_disabled: true`.
- **Macros:** `macro_run` progress notifications only increase.
- The MCP server reports the package version. Tool descriptions: the `live_transcript` fields of `meeting_status`,
  what a one-time URL is, and that `confirm_risky` looks at clicks.

### Breaking/default changes

- `secret_save` returns `sha256_prefix: null` (with `sha256_note`) for a value shorter than 16 bytes: eight hex
  digits of SHA-256 identify a 6-digit code or a PIN uniquely, so the result gave the value away. To check a short
  saved value, hash the downloaded copy (`sha256sum`). Values of 16 bytes and more are unchanged.
- Keepalive no longer visits schedules whose tenant has no token (when tokens are configured) or has policy
  `ephemeral`. The schedules stay in `keepalive.json`; one log line names each. To keep visiting a profile, keep (or
  restore) its tenant's token with policy `full`.
- A keepalive visit whose page stops responding is recorded as `error: visit timed out` and its session is closed
  after navigation (45 s) + load (15 s) + activity (up to 60 s) + 60 s. No setting; visits that complete are
  unaffected.
- A secret typed with `secret_id` is masked wherever it shows up in later results of the same session (see Fixes),
  including page text that repeats it and `read` with `secrets_reveal` on; `secret_reveal` still shows it. Before,
  only the `type` result masked it.
- The tenant proxy no longer forwards an origin's HTTP reason phrase ("OK", "Not Found") on plain-http responses;
  status code, headers and body are unchanged. Browsers do not use it.
- `macro_run` progress counts finished steps (so `progress` can pass the number of saved steps in a loop, and
  `total` grows with it) instead of repeating step positions.

## 0.28.3 (2026-12-01)

### Meeting channel changes and host upgrade

- `bosun:meeting-turn-extended` is now a compact control message with `turn_id`, the pending `revision`,
  `turn_seq`, `reopen_attempt` and speaker. It drops the quoted transcript, `turn_text` and `text_so_far`.
  If nothing new is committed, `bosun:meeting-turn-restored` makes the existing revision answerable again.
- **Channel payload change.** The first final sends the full text. Later finals carry only the text to append.
  Use `turn_id`, `revision`, `supersedes` and `text_mode` to keep one complete turn in the model's context.
  `turn_seq`, `extends_turn` and `merged_seqs` retain their meanings. See the
  [meeting channel contract](README.md#meeting-turn-revisions) for replay and archive handling.
- A turn can reopen at most three times by default, including attempts without a new final. Set
  `MEETING_TURN_MAX_REOPENS` at installation or `turn_max_reopens` per tenant (0–32, 0 disables reopening).
  The existing `turn_extend_s` still limits the pause before each reopen.
- Replayed and late segments no longer trigger a second delivery or reopen. Recordings and
  `meeting_transcript` retain full source history, and complete transcript revisions remain available on
  the live event lane with `transcript_events: "always"`.

## 0.28.2 (2026-11-27)

### Per-tenant ElevenLabs access

- Set `ELEVENLABS_TENANTS` to allow specific token tenant IDs to use the installation key. Omit it to
  preserve existing access, or set it to an empty string to deny access by default. An operator can
  override individual tenants with `ELEVENLABS_TENANT_OVERRIDES` entries such as `glassy=1,junga=0`.
- **Behavior changes for denied tenants.** `meeting_join` refuses `live_transcript: true` before joining.
  ElevenLabs speech falls back to Supertonic with a warning in `meeting_speak` and meeting-channel publish
  receipts. Acknowledgements and prepared channel speech also use Supertonic. `speech_settings_set` rejects
  ElevenLabs backend, model and voice settings, and `speech_settings_get` reports access as unavailable.
  Existing speech settings stay stored so they can take effect again if the operator restores access.
- Both ElevenLabs transports check the tenant before attaching the key. Denied sandbox workers receive neither
  the key nor the ElevenLabs relay.

## 0.28.1 (2026-11-26)

### Tenant sandbox fixes

- A sandboxed Chromium no longer hangs until the navigation timeout on sites that send an `ACCEPT_CH` frame
  (`www.google.com`, `meet.google.com`). The worker's loopback bridge now presents the relay credentials, so
  the browser holds none.
- Workers mount `/etc/alternatives`, so `ffmpeg` finds `libblas.so.3` and `liblapack.so.3` on Debian and
  `meeting_join` no longer fails with "ffmpeg is not installed". They also mount `/usr/share/fontconfig`
  (pages fell back to the wrong default and emoji fonts), `/usr/local/share/ca-certificates` and the
  RHEL-family CA bundle directories, and get a generated `/etc/hosts` that resolves `localhost`.
- The meeting audio check reports a program that is installed but cannot run with the program's own error.
  "not installed" now means the program was not found.

## 0.28.0 (2026-11-26)

### New (opt-in)

- Set `BOSUN_TENANT_SANDBOX=on` for one Linux bubblewrap worker per distinct tenant, or `auto` to enable
  workers when two or more tokens are configured. The host relay enforces tenant host and exit rules.
- Set `MEETING_BOT_NAME`, `MEETING_ANNOUNCE`, `MEETING_ANNOUNCE_TEXT`, `MEETING_OWNER`, `MEETING_OPTOUT`,
  `MEETING_ALONE_LEAVE_SEC` or `MEETING_FIRST_JOINER_WAIT_SEC` for installation defaults. The existing
  `speech_settings_get/set` tools persist tenant overrides, and `meeting_join` can override each for one call.
  Set a tenant field to `null` to fall back to the installation or built-in default.
  `meeting_status.meeting_settings` reports each effective value and source.
- Notice mode accepts `chat` (default), `host` or `none`. In `none` mode the operator informs participants
  about recording. Automatic chat opt-out detection defaults to on. With detection off,
  `bosun:meeting-chat` events continue and the operator or agent must honor objections by stopping
  and deleting the recording and leaving when appropriate.
- Set `BROWSER_TIMEZONE` or `BROWSER_LOCALE` to customize browser context defaults.
- Use `BROWSER_TENANT_EGRESS` to restrict a tenant to a subset of exits. Existing named exit URL strings
  still count toward readiness. Use the new object form with `"required": false` to make an exit optional.
  Set `BOSUN_HEALTH_CHECK_ENGINES=1` to include browser launch checks in shared-mode readiness.

### Meeting fixes

- Join Google Meet calls that admit the signed-in profile on page load. Close the share-link dialog and verify
  the mic and camera are off before announcing or recording.
- Meet dry runs report direct admission and display the lobby button label when Meet offers Join now or Ask to join.

### Breaking/default changes

- The default guest display name is now `Notetaker`. The built-in English and German recording notices use
  generic wording, describe the enabled capture, and include an owner name only if `MEETING_OWNER` is set.
  To keep the previous name and wording, set `MEETING_BOT_NAME="Glassy (notetaker)"` and set
  `MEETING_ANNOUNCE_TEXT` to the previous notice you want to send, including wording for any video or live
  transcription you use.
- A shared process with multiple distinct tenants logs one startup line recommending the sandbox.
  Set `BOSUN_ALLOW_UNSAFE_SHARED=1` to acknowledge shared mode and silence it.
- The existing `GET /health` endpoint is now public and drops addresses and diagnostic text so monitoring
  can run without access to deployment details. The new public
  `GET /health/exits` reports named exit status and probe times. The new `GET /metrics` is also public by
  default and exports only `bosun_exit_up` by exit name. See the monitoring upgrade steps below.

### Breaking changes and upgrade notes

**Monitoring.** Remove the MCP bearer from `GET /health` probes. Both health endpoints ignore authentication.
For readiness, keep checking the HTTP status or the JSON `.ok` field. Replace reads of `.egress.server`,
`.proxies[].server`, `mode` or `error` with status checks using `.egress.ok` and `.proxies[] | {name, ok, checked_at}`,
or use `/health/exits` with `.exits[] | {name, ok, checked_at}`. These fields keep proxy addresses and
diagnostic text out of the public responses. Use only public-facing exit names. To require authentication on
`/metrics`, set `BOSUN_METRICS_TOKEN` to a dedicated secret of at least 16 characters and configure the
scraper to send `Authorization: Bearer <that secret>`. MCP tokens belong on the MCP connection.

**Enable tenant sandboxing on an existing deployment.**

1. Install bubblewrap on the Linux host (on Debian or Ubuntu, run `sudo apt-get install bubblewrap`). Verify
   the service user can launch bubblewrap and the configured browser engines. See the host requirements in
   [Tenant sandbox](docs/TENANT-SANDBOX.md).
2. Stop Bosun. As the service user, run `bosun migrate-data --dry-run --data /var/lib/bosun/data` and then
   `bosun migrate-data --data /var/lib/bosun/data`, using the deployment's actual `BROWSER_DATA` path.
   From a checkout, replace `bosun` with `node bin/bosun.mjs`. Keep the printed backup path. The CLI
   refuses conflicts unless run with `--force`.
3. Set `BOSUN_TENANT_SANDBOX=on` (or `auto` for two or more tokens) and start Bosun. If legacy data
   still exists, startup refuses with the migration command. Set `BOSUN_AUTO_MIGRATE=1` to explicitly
   choose the same backup-first migration at startup instead of running it manually.
   If you use the example systemd unit, apply the [sandbox drop-in](docs/DEPLOY-SYSTEMD.md#start-sandboxed-workers-under-systemd)
   before starting it.
4. Check `/health`, open an existing profile and verify the tenant's schedules, macros and recordings.
   Sandboxed artifact and live-view links use `/tenant/<tenant>/` prefixes. Update proxy routes to
   accept those paths. An active legacy `/v/<token>` redirects if exactly one worker owns it. Handoffs
   and transfer links expire when Bosun restarts, so request new links. Shared mode retains the 0.27 paths.

**Roll back.** Stop Bosun. With the 0.28 CLI, run `bosun migrate-data --reverse --dry-run --data /var/lib/bosun/data`
and then `bosun migrate-data --reverse --data /var/lib/bosun/data`, substituting the actual data directory.
Keep the reverse backup. Set `BOSUN_TENANT_SANDBOX=off` and unset `BOSUN_AUTO_MIGRATE` before starting shared
mode. If you applied the example systemd drop-in, remove it to restore the original `xvfb-run` command and run
`sudo systemctl daemon-reload`. If installing 0.27, first convert any named exit objects back to URL strings. Restore the MCP bearer on
`/health` probes and remove scrapes of `/health/exits` and `/metrics`. See the
[backup recovery and conflict instructions](docs/TENANT-SANDBOX.md#roll-back-to-shared-mode-or-027).

## 0.27.1 (2026-11-22)

- Fix desktop clicks and phone taps on scrolled Camoufox live views by streaming the visible viewport in CSS pixels.
- Preserve desktop double-clicks during live handoffs on Chromium, Patchright and Camoufox.

## 0.27.0 (2026-11-19)

- `secret_save` keeps a value from an input or a text element for 15 minutes. Fetch it directly to disk using
  `download_get` and a one-time URL. Saved secrets are tenant-scoped and work without browser download hosts.
- `secret_settings_get` and `secret_settings_set` manage the server-side, per-tenant `secrets_reveal` setting.
  Opting in exposes raw values in `read` and enables `secret_reveal`. Screenshots stay masked, and ephemeral
  tokens always get masked reads. Save and reveal audit lines record metadata without the value.
- Mask Linear API keys and OAuth tokens by format, including when rendered as plain text.

## 0.26.2 (2026-11-14)

- Preserve native label-only credential detection when page components shadow `labels`, including reflections and screenshot masks; preserve custom value widgets’ label hints.
- Read macro assertion text through the shared atomic masking/visibility path, capped at 10,000 characters; omit matched text if frames are present or change during extraction, where scan freshness cannot be guaranteed.
- Preserve independent CHIPS session-cookie partitions and each partition's existing-cookie precedence, including Chromium's cross-site ancestor bit.
- Bound each macro run to 1,000 executed steps, 4 MiB retained text/metadata, 20 images and 8 MiB image data, across nested loops and failure diagnostics.
- Require ffprobe before video recording; probe only an initial video packet and retain media with a status warning when validation is unavailable.
- Attempt CDP detachment even when stop-screencast stalls; retain video capacity reservations through shared encoder/capture cleanup and overlapping stop/delete calls.

## 0.26.1 (2026-11-12)

- Fix: `read` and `screenshot` failed on pages that shadow `labels` on their own inputs with a non-iterable value (YouTube: "could not inspect a frame of the page for sensitive fields … (el.labels || []) is not iterable"). The sensitive-field scan now takes only label elements from `labels`, whatever the page puts there.

## 0.26.0 (2026-11-11): separate meeting video and macro control flow

- `record_video` now delivers three artifacts: unchanged `<id>.ogg` Ogg/Opus audio (16 kHz mono input),
  separate `<id>.webm` video, and `<id>.speakers.json`. Independent recorders keep audio and its timeline
  uninterrupted when video fails. Video errors stop only video and retain valid partial video; audio errors stop both.
- `recording_get` preserves audio metadata and speakers and adds independent tenant-scoped, one-time video
  URLs/curl commands with the same TTL. Ended events include `recording.video: {path, bytes}`;
  status separates audio recording from `video: {on, fps, bytes, error?}`. Deletion, retention and restart discovery
  cover all three files; consent ordering, page-only CDP capture and capacity/disk guards are preserved.
- Macros: per-step `timeoutMs` (100–60000) for click/type/select and new hover, instant `if_exists` branches,
  and bounded `repeat` loops (required max 1–100). Nested steps share schema, site and risky-step checks;
  at most three nested controls and 100 saved steps total. Read results carry step indices; asserts return matched text.
  Closes #36 (Lynx/Zoom co-host flows). No evaluate or arbitrary JavaScript.
- Added lifecycle, dual-download, real-encoder/audio-continuity and macro validation/control-flow tests,
  plus browser-backed macro and Linux meeting integration coverage.

## 0.25.0 (2026-11-11): optional meeting page video

- `meeting_join` accepts `record_video` (default false) and `video_fps` (2–5, default 2), for this join only.
- Page-scoped CDP frames and the private meeting audio are muxed into one VP9/Opus WebM, up to 1280×720.
  Consent, deletion, retention, one-time downloads and speaker timeline alignment follow the existing audio lifecycle.
- `meeting_status.video` reports `{on, fps, bytes}`. `MEETING_VIDEO_LIMIT` (default 1) and
  `MEETING_VIDEO_MIN_FREE_GB` (default 2 GiB) guard resources before capture.
- Added lifecycle/MCP, real ffmpeg, local-page isolation and Linux meeting integration tests, plus a reproducible
  encoder benchmark. See README for measured costs and the limits of this sandbox's validation.

## 0.24.0 (2026-11-10): opt-in session-cookie persistence

- Per-profile `keep_session_cookies` (default false), set and saved by `session_open` alongside `egress` in
  `bosun-profile.json`. Chromium, Patchright and Camoufox use the same cookie API; keepalive and meetings
  reuse the saved setting. Fixes session-cookie logins such as Zoom's “Sign in with Google” disappearing on close (#35).
- Enabled profiles save only session cookies before clean close, within the existing 10 s grace, including
  keepalive visits. Tenant-local `session-cookies.json` snapshots use atomic replacement and mode 0600;
  restore never overwrites an existing domain/name/path. Cookie values and raw cookie API errors are not logged.
- `SESSION_COOKIES_MAX_AGE_DAYS` defaults to 30; stale snapshots are deleted and ignored. Disabling deletes the
  snapshot, profile-directory deletion removes it too, and crashes or failed saves preserve the last good file.
- Add browser and lifecycle regressions for opt-in/default-off behavior, persistent cookies, duplicates, age,
  permissions, tenant isolation, keepalive, crash preservation and close-grace cancellation.

## 0.23.0 (2026-11-09): browser egress exits

- `BROWSER_EGRESS_PROXY` routes all Chromium, patchright and camoufox contexts through an HTTP proxy (optional
  authentication) or unauthenticated SOCKS5 proxy, with no direct fallback, QUIC/DNS-prefetch suppression and
  WebRTC proxy-only settings. Empty configuration retains direct behaviour.
- Tenant allowlist proxies retain destination checks and chain HTTP/CONNECT/WebSocket traffic through the chosen
  exit. Hostnames resolve at the exit after a local private-address preflight; README documents the DNS trade-off.
- `session_open.egress` selects `default`, `direct`, or a named exit in `BROWSER_EGRESS_PROXIES`. Persistent profiles
  remember the choice for future opens, keepalive and meetings; missing named exits fail closed. Concurrent
  tenant/exit routes are isolated, and session responses report the choice without credentials.
- Authenticated `GET /health` on the MCP port probes default/named exits and returns 503 on failure. Diagnostics
  redact proxy URL credentials, including malformed configuration errors; children do not inherit egress secrets.
  Authenticated exits refuse diagnostic modes that can log credentials outside Bosun’s logger.
- Document routing for browser downloads/uploads and local download/recording transfers; ElevenLabs/TTS and
  externally run whisper/transcription keep their existing networking. Add fake-exit, protocol and profile tests.

## 0.22.0 (2026-11-09): speaker timelines for recordings

- All meeting recording modes retain active-speaker intervals relative to the audio file, including overlapping
  speakers, with self names excluded and sub-300 ms flickers dropped. Bounded storage reports truncation.
- Save a private `<id>.speakers.json` sidecar on meeting end or recording stop without deletion. Opt-out,
  recording deletion and retention remove it with the audio, and revoke its URLs and transfers.
- `recording_get` adds `speakers`: inline JSON up to 32 KiB, otherwise an independent one-time download URL.
  Existing audio fields stay compatible; old recordings return `speakers: null`. Status and ended events show
  the interval count. PulseAudio input timestamps align audio zero; unavailable clocks/durations are flagged.
- Export `labelTranscript` for assigning offline transcript segments by longest overlap, document the workflow,
  and add browser-free interval, alignment, lifecycle, deletion and MCP/download regressions.

## 0.21.0 (2026-11-09): mask token widgets and secret-format values (#31)

- `read` (a11y and text) and `screenshot`, including macro steps, share credential detection in `src/redact.mjs`.
  Token, secret, API/private key and client-secret metadata now protects text/readonly inputs and value-bearing
  widgets as well as password/PIN/OTP fields. Labels and headings remain readable.
- Recognize GitLab/GitHub tokens, OpenAI/Anthropic keys, Slack tokens, AWS access-key IDs, JWTs and PEM private
  keys anywhere in page text or accessible names. Inputs, code/pre and readonly elements also detect long
  high-entropy values; ordinary long words and URLs without a secret component remain readable.
- Hidden reveal copies cannot leak through text reads, including selected hidden roots. Mask before truncation
  and redact read titles/URLs too. Only fixed public prefixes survive (for example `glpat-…[masked]`); screenshots
  use opaque boxes over the matching elements. There is no general unmask option.
- Add synthetic GitLab feed-token/PAT, GitHub, JWT, AWS, entropy, hidden-widget and false-positive fixtures,
  format/label unit regressions, and screenshot pixel and macro regressions.

## 0.20.0: Meet chat fix, `addressed` on finals, group-call guidance

The first group call (Google Meet, 2 Nov 2026, four people and Glassy, signed-in profile) went badly in three ways.
The announcement never reached the chat ("chat-unavailable: the Meet chat panel did not open"). Acknowledgements on
every final annoyed the group. Answers came 1 to 2 s late. Misha: guidance, not a mode. So there is no group mode,
preset or tool. Finals now say whether they name the agent, and the README says how to set up a group call.

### Fixed

- **Meet chat: opening, posting, confirming.** `openChat` looks for the chat box in every frame of the page (an
  embedded chat), not only the page itself. It clicks the chat button only while the button says the panel is closed
  (`aria-pressed`): the button toggles, and 0.19.0 could close a panel it had just opened. A click that doesn't
  open the panel is repeated every 3 s with the toolbar shown and overlays closed, then Meet's Ctrl+Alt+C is tried.
  An open panel is never closed to "retry" (a slow embedded chat gets the whole time to load). The button may carry
  text after its name
  ("Chat with everyone, 2 new messages"). It gives up after 20 s, or 5 s
  when the chat already failed to open at the join, so the recording waits 25 s at most instead of 40 s.
- **A chat this participant may not post in** ("Let participants send messages" off, "Only hosts can send messages",
  an organisation that keeps outsiders out of its chat) is `chat-restricted`, not `chat-unavailable`.
- **Meet posts are confirmed.** A message counts as posted once a new message element holds its whole text (as
  rendered, so a link inside it is fine) and is not shown under someone else's name. In a chat without message
  elements, the text must show up once more than before, outside the text boxes. Enter goes first and gets 5 s. The
  send button is used only after that, while the text is still in the box and nothing new showed up, so a slow Enter
  is not sent twice (`not-sent` if the button fails too). A
  message that never shows up is `not-confirmed`. A blank message is refused before anything is typed. 0.19.0
  pressed Enter and assumed success.
- **The Meet chat is watched in frames too**, so an objection posted in an embedded chat stops the recording like
  any other.
- **The error says what the page showed** when the chat won't open: the chat button's name and `pressed` state, the
  side panel's heading, the text boxes in it, and frames from other hosts. That goes to `meeting_status` (`announce`
  failures, `chat_error`), so the next live failure can be fixed from the status alone.

### Added

- **`addressed: true | false` on every final** (channel metadata and `bosun:meeting-transcript` events; partials
  carry none). It is true when the text names the agent by the join `name` (a bracketed note left out, and the first
  word of a longer name on its own), the account name the call shows (Meet: Bosun's own tile, read for signed-in
  joins; the tile marked `data-self-name`, or the one with "Backgrounds and effects"), or the new speech setting **`name_aliases`**
  (up to 20 names). The matcher ignores case and accents, transliterates Cyrillic and compares a loose key
  (`src/meetings/addressed.mjs`), so "Glassi", "Гласі", "Глассі" and "Гласси" all match "Glassy" without being listed.
  Bosun's own voice coming back is never addressed. Bosun only marks finals and does nothing else with the mark.
- **README "Group calls"**: ack_on_final off, `turn_hold_complete_ms` 300 (measured), clarifications in the chat,
  speak only when `addressed`, announcement and privacy.
- **`scripts/measure-turn-hold.mjs`**: what `turn_hold_complete_ms` adds and when a continuation is merged, against
  the stand-ins (`docs/measurements/turn-hold.json`).

### Measured

- Hold: the first final reached the channel 0 / 150 / 300 / 500 / 800 ms after Scribe ended it at
  `turn_hold_complete_ms` 0 / 150 / 300 / 500 / 800 (stand-ins, within 11 ms).
- Real timings (the Zoom call of 2 Nov, 26 finals): a final reached Bosun 0.64 to 1.54 s after the speaker stopped
  (median 0.82 s, VAD 0.5 s included). After 8 of 12 complete sentences the speaker went on after 0.68 to 1.06 s. At
  800 ms all 8 would merge, at 300 ms 1 to 4 (assuming Scribe's first partial 0.3 to 0.5 s into new speech).
- Live (prod container, a throwaway Bosun with a copy of the google-glassy profile, a real calendar Meet with Glassy's
  own session as host and no other people), with the final code: announcement posted and confirmed, the host's message
  (Cyrillic and a link) read with `meeting_chat_read`, a `meeting_chat_send` with a link confirmed and seen once by
  the host, a blank one refused. Live Meet marks no tile `data-self-name` any more; Bosun's own tile is the one with
  "Backgrounds and effects", which gave the account name.

### Tests

- `test/meeting-chat-open.test.mjs`: the announcement and a later `meeting_chat_send` go out with a click Meet ignores
  for 2.5 s, a toolbar hidden until the mouse moves, no chat button (Ctrl+Alt+C), the chat in a frame, Enter that
  adds a line break. Plus a blocked chat (`chat-restricted` with the panel's words), a lost message
  (`not-confirmed`), someone else posting the same words meanwhile (still `not-confirmed`), Enter that empties the
  box late (one copy), a link in the message, a blank message, an opt-out in the frame chat, and a panel that never
  opens (`chat-unavailable` with the diagnosis, settled in under 38 s).
  `test/fakemeet.mjs`: the chat button toggles (`aria-pressed`) as on live Meet, Ctrl+Alt+C, and those variants.
- `test/meeting-addressed.test.mjs`: the matcher (Latin, accents, Cyrillic forms, possessive, multi-word aliases, no
  hits on "glasses", "a glass", "AI"), `addressed` on channel finals and events through MCP, `name_aliases`
  validation and `null`, and the account name from Meet's own tile with a signed-in profile.

## 0.19.0: meeting_draft removed

The live test on 30 Oct (15 min) showed the draft fired once, too early, and gave nothing speculative speech doesn't
already give. Misha: remove it. Speculative speech, turn hold and extend, barge-in, acknowledgements, partials and the
meeting channel are unchanged.

### Removed

- **The `meeting_draft` tool** and everything behind it: the draft state, the first sentence synthesized ahead and
  said at the end of the turn, the final's `metadata.draft` / `draft_text` / `draft_reason` / `draft_new_words`, its
  second text block and `bosun:draft-*` tag, the publish (and speculative stream) skipping the drafted sentence
  (`draft_prefix_skipped`, `draft_said`), and `meeting_status.draft` / `drafts`.
- **The speech settings `draft_enabled` and `draft_max_new_words`**, also as per-meeting `meeting_join` arguments.
  `speech_settings_get` no longer lists them.

### Changed

- **Old callers get a clear error.** `speech_settings_set` or `meeting_join` (also with `dry_run`) with
  `draft_enabled` or `draft_max_new_words` fails with "`<key>` was removed in Bosun 0.19.0 with meeting_draft; leave
  it out". `speech_settings_set` with `null` for one is accepted (it is gone already). Nothing is saved or joined by a
  refused call.
- **Stored settings that still have them load fine.** A tenant's `speech-settings/<tenant>.json` written by 0.18 is
  read without the removed keys, and the tenant's next `speech_settings_set` writes the file without them. Bosun does
  not rewrite tenants' files itself.

### Tests

- `test/meeting-draft-removed.test.mjs` (MCP): the tool is not listed, `speech_settings_get` has no draft keys with a
  0.18 file on disk, old `speech_settings_set` / `meeting_join` calls fail with the removal message and change
  nothing, the next write drops the keys.
- `test/speech-settings.test.mjs`: the same at the settings level, including `null`.
- `test/meeting-speculative.test.mjs`: the draft cases became their non-draft counterparts (a stream answering a turn
  is said once; a one-sentence stream settled by `complete`); the `afterPrefix` unit test moved here.
  `test/meeting-draft.test.mjs` is gone.

## 0.18.1: recording_get, and two modes in the docs

A tenant's agent could not get its own meeting recording. `bosun:meeting-ended` and `meeting_status` gave a path and a
`file://` URI inside the browser container, which an agent host refuses ("scheme not allowed") and cannot reach. It
never worked: the `file://` link was added with the first meetings commit (0.9 PoC, `b0e2c4d`, 2026-10-19) and nothing
has ever served a recording. This release does.

### Added

- **`recording_get { meeting_id }`** returns a one-time GET URL (`/recording/<meeting_id>?t=…` on the MCP port, valid
  `DOWNLOAD_URL_TTL_SEC`, 15 min) and a ready `curl -o` line, for the calling tenant's own recording.
  - Another tenant's meeting, an unknown id and a malformed id all answer `no recording for meeting …`. Presenting the
    URL with another tenant's token is refused (403) and does not spend it.
  - Refused while the recording is still being written (the meeting is recording), and once it is deleted (opt-out,
    `meeting_stop_recording`, `meeting_recording_delete`). A URL issued before the deletion stops working, and a
    transfer in progress is cut off.
  - The URL is spent by its first use; a new `recording_get` replaces it. The file stays (retention applies), unlike a
    download. Works for recordings of earlier runs of the service too (looked up by tenant and id).
  - Allowed for read-only (`ephemeral`) tokens. No inline mode (audio).
  - A deletion unlinks the file before it stops the recorder and leaves a marker `<meeting_id>.deleted` next to it
    (removed after `RECORDING_RETENTION_DAYS`). A file of an earlier run that reappeared under a marked id (a late
    recorder after a crash) is never served and the sweep removes it. A file of an earlier run that changed in the last
    minute is not served yet.
  - The retention sweep and every deletion also cut a URL out for that recording and a transfer under way.
- README, Meetings: two explicit modes (**notetaker**: record only, no ElevenLabs key, no voice, microphone never
  unmuted; **participant**: live transcript and speech, needs `ELEVENLABS_API_KEY` for the live transcript), and a
  table of which tool belongs to which.

### Changed

- `bosun:meeting-ended` and `meeting_status` (ended) keep `path` and add the hint `call recording_get { meeting_id }`.
  The `file://` `uri` and the MCP `resource_link` are gone: they advertised a URI nobody could fetch.
- The README no longer says Zoom usually turns guests away; it may (it admitted guests in our tests). The same in the
  `meeting_join` description and the signed-out warning.

### Tests

- `test/recording-get.test.mjs`: the notetaker flow with no ElevenLabs key against the stand-ins (join, record, leave,
  `recording_get`, download, ffprobe: Opus, mono, duration), one-time use, expiry, tenant isolation, in progress
  refused, deleted refused (also a URL out at the time), an earlier run's file, a read-only token, meetings off.

## 0.18.0: a drafted first sentence at the end of the turn; speculative channel speech

Both are off by default. A tenant turns them on in its speech settings, or `meeting_join` turns them on for one
meeting. Tenants that change nothing behave as in 0.17.1.

### Added

- **`meeting_draft`** (`draft_enabled`, default false; `draft_max_new_words`, default 4). While someone still speaks,
  the agent sets a draft reply: `{meeting_id, text, ready, for_turn_seq?}`, and `text: ""` clears it.
  - Once `ready`, the draft's first sentence is synthesized at once. When the turn reaches the agent (after the turn
    hold), Bosun says that sentence right away.
  - Bosun drops it when the final added more than `draft_max_new_words` words to what was heard when the draft was
    marked ready, or when one of the new words is a "not" or "but" (EN/DE/UK/RU/SK).
  - Bosun also drops it when it was set for another turn, was never marked ready, or something else is being said.
  - The final's channel message says what happened: `metadata.draft` is `spoken`, `dropped` or `none`, with
    `draft_text`, `draft_reason` and `draft_new_words`, a tag `bosun:draft-spoken|dropped`, and a second text block.
  - A publish for that turn that starts with the sentence skips it (`draft_prefix_skipped` in the receipt).
  - A barge-in or a reopened turn drops the draft.
- **Speculative channel speech** (`speculative_speech`, default false). The meeting channel's descriptor declares
  `capabilities.streaming.speculative`. Bosun speaks the host's `channels/outgoing/chunk {streamId, seq, content,
  speculative: true}` sentence by sentence, before the publish lands.
  - `complete` with `cancelled: true` stops it at once.
  - `complete`, or the publish, with other text stops what differs and says the rest.
  - The publish of the same text is not said twice. Bosun matches it by `streamId`, or by its text within 10 s.
  - The contract is in `docs/STREAMING.md`.
- `meeting_join` takes `draft_enabled`, `draft_max_new_words` and `speculative_speech` for that meeting.
- `meeting_status` shows the meeting's own settings, the current draft, `drafts {spoken, dropped}` and
  `speculative {sentences, cancelled}`.

## 0.17.1 — don't answer half a turn: turn hold and merge, barge-in, stale-answer flag

### Added

- **Turn hold** (`turn_hold_ms`, default 900; `turn_hold_complete_ms`, default 300). A transcript final is held for more
  speech before it goes to the agent (channel and `bosun:meeting-transcript` events alike).
  - If the speaker goes on, the agent gets one merged final: `metadata.merged_seqs`, the last segment's `seq` and
    `messageId`, and `held_ms`.
  - A question or a complete sentence is held only `turn_hold_complete_ms`.
  - A held turn ends early when someone else's final comes, when the meeting ends, or 30 s after its first final.
  - `turn_hold_ms: 0` turns the hold off (0.17.0's behaviour).
- **Barge-in** (`barge_in`, default true; `barge_in_min_words` 2; `barge_in_min_s` 0.6). Someone else speaking while
  Bosun's audio plays stops it, as `meeting_stop_speaking` would.
  - The microphone is muted again and channel text still waiting is dropped.
  - `bosun:meeting-speech` reports it with `barge_in`, `said` and `interrupted_by`.
  - The channel gets a `bosun:meeting-interrupted` message: `(interrupted at "...")`, with `said` and `unsaid`.
- **Echo safety.** Bosun's own words coming back (text mostly made of what it is saying or said in the last 8 s)
  never barge in and never extend a turn. Their final is marked `echo_suspected` / `bosun:echo-suspected`.
  - Where the page names speakers, a barge-in also needs someone other than Bosun shown speaking.
- **Stale answers.** The acknowledgement of `channels/publish` carries `superseded_by_new_speech`: true when someone
  has spoken since the last turn the agent was given. It also carries `last_turn_seq`. The text is said all the same.
- **Still thinking** (`turn_extend_s`, default 20; `superseded_publish`, default `"drop"`). When the speaker goes on
  after their turn reached the agent, before the agent answered it:
  - The channel gets `bosun:meeting-turn-extended` at once (a live event without the channel).
  - The turn is reopened and comes again merged (`extends_turn`).
  - Publishes for the old turn are dropped (`delivered: false, dropped: true, reason: "superseded_by_new_speech"`),
    or said with `"speak"`.
  - Finals carry `turn_seq`; a publish may name the `turn_seq` it answers. A pending acknowledgement for the old turn
    is not played.
- `meeting_status` shows `barge_ins`, `turns_extended`, `publishes_dropped`.

### Changed

- `ack_on_final` plays at the end of the merged turn, once, not after each fragment.

## 0.17.0 — the meeting as an MCPL channel: speech as soon as text is published; acknowledgements; speaker labels; Zoom mutes again

### Added

- **A channel per meeting** (MCPL §14). Bosun advertises `experimental.mcpl.channels`
  `{register, incoming, publish, streaming}`. Once the announcement is out, it registers `bosun:meeting:<id>`
  (bidirectional, `initiallyOpen`) with every connection of the tenant whose grant has `channels.register`. When the
  meeting ends, `channels/changed` removes it.
  - Transcript finals arrive as `channels/incoming`, with `author` (the speaker, when the page shows one) and
    `metadata` `{meeting_id, seq, start_s, end_s, final, lang, speaker}`, tagged `bosun:meeting-transcript`.
  - Text the host publishes (`channels/publish`, request or notification) is acknowledged at once
    (`{delivered: true, messageId}`). It is spoken sentence by sentence through the pipelined TTS.
  - Text published while an utterance from the channel plays is added to it, so the microphone stays on. Text
    published while `meeting_speak` plays follows it, without muting in between.
  - Publishes are limited to 2000 characters each, and to 6000 characters or 120 s of audio still waiting. Beyond
    that a publish is refused before it is acknowledged.
  - `channels/outgoing/chunk` / `complete` are never spoken: the spec makes publish the only delivery (§14.5). With
    `channel_prepare_chunks`, their sentences are synthesized ahead, and the publish that delivers them plays that
    audio at once. That pays off only with a host that streams before it publishes; connectome-host sends chunks
    after the publish, and those are not synthesized again.
  - An opt-out (with `leave_on_optout: false`) closes the channel, ends at once an acknowledgement or channel text
    being prepared or played (also an acknowledgement playing out behind a reply), mutes again without waiting for
    synthesis, and drops channel text still waiting. `meeting_stop_speaking` also drops
    channel text still waiting.
  - Preparation from chunks is bounded: at most 20 sentences at a time, none longer than 400 characters. Prepared
    audio is used only for exactly the same text and voice.
  - A `featureSets/update` notification without `effectiveCapabilities` keeps the capabilities granted (MCPL §6.7).
    Before, one carrying only `enabled` / `disabled` also cleared push events.
  - Capability matching follows MCPL §5.4: `*` matches one segment, so a bare `*` grants no `channels.*`. The
    overlap check between granted and denied patterns follows it too.
  - A channel the host turned down is offered again with its next grant (Request).
  - Only channels registered on that connection, for that tenant, under the grant as it is now, are accepted. Others
    get `-32023` unknown channel or `-32002` capability denied. `channels/list` is answered.
- **Speech settings** (per tenant, `speech_settings_set`; nothing is fixed in code):
  - `meeting_channel` (true).
  - `transcript_events` `auto` | `always` | `never`. The default `auto` sends the `bosun:meeting-transcript` events
    only when the channel did not take the text, so the agent does not get every final twice.
  - `agent_partials` (false) and `agent_partials_interval_s` (1.5): partial text on the channel too, tagged
    `bosun:partial`.
  - `channel_prepare_chunks` (false).
  - `ack_on_final` (false), `ack_phrases`, `ack_lang`, `ack_delay_ms` (100), `ack_min_words` (3), `ack_cooldown_s`
    (8).
- **Acknowledgement** (`ack_on_final`, opt-in). A final that ends someone's turn (at least `ack_min_words`, ending a
  sentence) gets one of `ack_phrases` ("Mhm.", "One sec.", "Okay.", "Right." by default, never the same twice in a
  row).
  - The clips are synthesized once per voice at admission, and nothing ever waits for one.
  - Not when something is being said, or when the agent starts speaking within `ack_delay_ms`.
  - An agent reply that comes while the clip plays starts right after it, and the microphone stays on.
  - Acknowledgements send no `bosun:meeting-speech` event. `meeting_status` counts them (`acks`).
- **Speaker labels** (best effort). The page is read every 300 ms for who it shows speaking:
  - Zoom: the speaker view's active tile and a gallery tile marked active, with the name in its footer.
  - Meet: a participant tile with a non-zero `data-audio-level` or Meet's speaking-animation classes, with the name in
    `span.notranslate`.
  - Bosun's own tile never counts. A guest join is enough.
  - Each segment gets `speaker`: whoever was shown speaking longest while it was said. `speakers` lists them all when
    there were several. The label shows in events, `meeting_transcript`, the channel's `author`, and
    `meeting_status.speaker_labels` (`seen` / `none-seen`).
- **`bosun:meeting-mic-open`**: a queued event when the microphone could not be muted again after speaking, and again
  when the retries run out (`gave_up`). Its text, and that of a `bosun:meeting-speech` event with a `mute_error`,
  starts with "WARNING: Bosun's microphone may still be ON".

### Fixed

- **Zoom: the waiting room taken for the call** (production, live Zoom, 2026-10-28). Bosun said "admitted" 13 s after
  the join while it sat in the waiting room for 44 min, and then "recorded" 1.2 MB of silence. The host never let it
  in.
  - The waiting room there had a chat with the host, and a chat button counted as being in the call.
  - Now, before admission, the waiting room's own words decide first. Matched: "Please wait, the meeting host will
    let you in soon", "Waiting for the host…", "waiting room", "host will let you in", and German, Ukrainian and
    Russian variants. Text participants control, the meeting's title and captions don't count.
  - "In the call" needs positive evidence: the participants button, or the call's microphone or audio control while
    no Join button or name field is shown. A chat button or "Leave" alone is not enough.
  - Nothing is announced, recorded or transcribed before that.
- **Zoom: the microphone left on after speaking** (production, real Zoom, 2026-10-28, meeting m898739bebfdc, guest).
  After a 2.5 s utterance the event said `mute_error: "no microphone control found in Zoom"`. The 0.16.0 fix had
  only been tested on the local Zoom stand-in.
  - Bosun could not see the real Zoom DOM: the web client refused a scripted guest ("Automated bots aren't allowed to
    join this meeting"). Two causes fit the message and are both reproduced in the stand-in. In the first, the
    control loses its button role once on (live Zoom's control has been a `<div>` with an `aria-label`, as other
    meeting bots query it). In the second, the faded toolbar is hidden (visibility) and a mouse move does not bring
    it back. 0.16.0 fails both exactly as production did.
  - `setMic` on Zoom now falls back when the toolbar's button can't be worked:
    1. It reads the control in the page itself (also a hidden one or a `<div>`, only in the toolbar, never in the
       participants list or the chat) and clicks it there (`element.click()`).
    2. It sends Alt+A in the page, in the same step that reads the state.
    3. It presses Alt+A for real, right after reading the state again (Zoom may ignore a scripted key).
  - The state is read back after each step. Alt+A is pressed only while the page shows the microphone in the other
    state: a toggle is never pressed blind.
  - Labels with a shortcut ("Mute (Alt+A)") and "mute audio" are recognised.
  - The three tries still fit the 20 s an utterance's end waits.
  - A microphone that stays on is `mic_open: true` (result, `meeting_status`), a speech event with the WARNING, and
    `bosun:meeting-mic-open`.

### Changed

- `meeting_speak` while an acknowledgement plays is not refused: it starts right after it. `meeting_speak` still
  refuses while an utterance from the channel plays (unless `interrupt`).
- `bosun:meeting-speech` carries `kind` (`stream`) for text from the channel.

## 0.16.0 — speech settings per tenant; ElevenLabs as the meeting voice; the microphone muted again on Zoom

### Added

- **Speech settings per tenant:** `speech_settings_get` / `speech_settings_set` (`backend`, `elevenlabs_model`,
  `elevenlabs_voice`, `supertonic_voice`, `vad_silence_s`; kept in `BROWSER_DATA/speech-settings/<tenant>.json`;
  `null` removes one). Precedence: the call's argument, then the tenant's setting, then the env fallback, then Bosun's
  default; `speech_settings_get` says where each value comes from. Read-only (ephemeral) tokens may get, not set:
  their tool list grows by one (16).
- `meeting_speak { model }`: the ElevenLabs model for this utterance (with `backend: "elevenlabs"` only).
- `meeting_join { vad_silence_s }` (0.2–3 s): the pause that ends a live transcript segment;
  `meeting_status` → `live_transcript.vad_silence_s`.
- Env fallbacks: `TTS_DEFAULT_BACKEND` (`supertonic` | `elevenlabs`; `elevenlabs` without `ELEVENLABS_API_KEY` falls
  back to `supertonic` with a warning at start), `ELEVENLABS_TTS_MODEL`, `LIVE_TRANSCRIPT_VAD_SILENCE_S`.
- `meeting_speak` returns `gap_ms` for text in several pieces: the longest pause between pieces because synthesis fell
  behind. Measured with ElevenLabs `eleven_v4_turbo` (voice River) on three utterances (English, Ukrainian, short
  sentences): 0 ms; the next piece is there 0.5–0.9 s after the first starts, while the first lasts 1.3–2 s. Pieces were
  already synthesized while the one before played; nothing waits for playback.

### Changed

- ElevenLabs text-to-speech uses **`eleven_v4_turbo`** by default (was `eleven_flash_v2_5`): about as quick to the
  first audio (0.17–0.28 s to the first byte), 94 languages, Ukrainian as `language_code` `uk`.
- The live transcript ends a segment after **0.5 s** of silence by default (was 1 s): finals about 0.6 s sooner
  (measured 0.83–0.97 s after the speaker stops, was 1.44–1.49 s). A pause of about 0.5 s inside a sentence now ends a
  segment there; set `vad_silence_s` 0.7 for whole sentences at about 1.1 s.

### Fixed

- **The microphone left on after speaking on Zoom** (production 0.15.0): Zoom's toolbar fades out while the mouse is
  still, and its "Mute" button, still counted as visible, let clicks through to what is behind it; three tries ran past
  30 s, `wait: true` answered "still not over 30 s after it should have ended", and the event said "muting again took
  longer than 30 s". Every click on the microphone (Zoom, Meet) now first moves the mouse over the toolbar; an open
  menu is closed between tries; the end of an utterance waits at most 20 s, and a microphone still on is reported as
  `mic_open: true` in `meeting_status` and tried again every 5 s (6 times) while nobody speaks.

## 0.15.0 — taking part in a call: live transcript and speaking

### Added

- **Live transcript of a meeting** (`meeting_join { live_transcript: true }`, off by default). The meeting audio is
  streamed to ElevenLabs Scribe v2 Realtime (`wss://api.elevenlabs.io/v1/speech-to-text/realtime`, model
  `scribe_v2_realtime`, PCM 16 kHz, VAD commits after 1 s of silence, language detected per segment). See README ›
  Live transcript and speaking, DESIGN §9b.
  - `bosun:meeting-transcript` events (feature set `bosun.meeting`): `meeting_id`, `seq`, `start_s`, `end_s`, `text`,
    `final`, `lang`, `speaker` if ElevenLabs gives one. Partials at most twice a second, carrying the `seq` of
    their final; `transcript_partials: false` sends finals only. Sent only to connections there at the time, never
    queued.
  - `meeting_transcript { meeting_id, since }`: the finals so far.
  - Same consent as the recording: it starts after the announcement, which then says "This call is recorded and
    transcribed live". An opt-out in the chat stops recording and transcript at once and forgets the transcript;
    `meeting_stop_recording` and `meeting_recording_delete` stop it too.
  - `enable_logging=false` (zero retention) is always requested. ElevenLabs applies it only on enterprise and trial
    plans and otherwise answers with a warning: `meeting_status` → `live_transcript.zero_retention` says which.
  - `LIVE_TRANSCRIPT_DAILY_MIN` (default 180) per tenant and day: joins are refused once it is used up, and a running
    stream stops with `bosun:meeting-transcript-stopped` (`daily-cap`). Errors that a new connection would not fix
    stop it too (`error`); dropped connections are opened again with up to 20 s of audio kept.
  - Cost: $0.39 per hour of audio.
- **Speaking in a meeting:** `meeting_speak { text | audio_file_id, voice, lang, backend, auto_mute, interrupt,
  wait }`. Text goes through the local Supertonic service (`TTS_URL`, default backend) or ElevenLabs
  (`backend: "elevenlabs"`, `eleven_flash_v2_5`, a voice id); the audio plays into the browser's microphone.
  - The microphone is unmuted for it and muted again after; the join still starts muted.
  - Text is synthesized a sentence at a time, so the first sentence plays while the rest is synthesized.
  - `meeting_stop_speaking` cuts it off (barge-in). `bosun:meeting-speech` says when an utterance ended.
- **`meeting_mute { on }`** and **`meeting_raise_hand { on }`** for Meet and Zoom's web client.
- Config: `ELEVENLABS_API_KEY` (kept in the service only: removed from its environment at start, so no browser
  inherits it), `ELEVENLABS_BASE_URL` (`https://*.elevenlabs.io` only), `ELEVENLABS_VOICE`, `TTS_URL`, `TTS_VOICE`,
  `LIVE_TRANSCRIPT_DAILY_MIN`.

### Changed

- **The meeting browser has a microphone now.** Chromium ignores PulseAudio monitor sources, so before 0.15 it saw no
  microphone at all (Meet: "Microphone not found"). The silent `bosun_mic` monitor is now remapped into a real source,
  `bosun_mic_src`. Joining is unchanged: the microphone is switched off and checked before Bosun joins, and on Zoom
  "Use microphone" is still never clicked in the lobby, only on the first unmute.

### Measured

- Speaking (Linux, PulseAudio, chromium and patchright, `test/meeting-voice.test.mjs`): from the call to the first
  sound in the page's `getUserMedia` 0.31–0.38 s plus the synthesis of the first sentence. Supertonic on the
  production host (busy CPU) takes 1.0–1.3 s for a short sentence ("Hi Misha, this is Glassy."), about 3 s for a
  60-character one, which the split brings down to the first piece.
- Live transcript with ElevenLabs for real, through Chromium, PulseAudio and ffmpeg: a final arrives about 1.3 s after
  its last word (1 s of that is the VAD pause), the first partial about 2 s after speech starts.

## 0.14.1 — clicks that find the visible element

### Fixed

- **`click` (and `type`, `select`, `upload`, `screenshot`) by `role`, `selector` or `text` takes the first visible
  match**, not the first one in the page. On Plaud's recording page the selectors
  `xpath=//*[normalize-space(text())='Share']/parent::*//button` and `text=Share >> xpath=following::button[1]` hit
  the `<button>`s of the closed share popover next to Share. The export icon is not a `<button>` element (a `<div>`
  that the accessibility tree calls a button), so these selectors never matched it. Bosun then waited 15 s for a hidden button and failed with
  `elementHandle.click: Timeout 15000ms exceeded`. A `ref` click worked because it named the visible element.
  `read { selector }`, `wait_for`, a macro's `assert` and a keepalive's `logged_in_check` go by the first visible
  match too.
- **Errors say why nothing was clicked**: nothing matches; N elements matched and none is visible (the first one's
  tag, id and classes, and why it is hidden); an `after`/`before` text isn't on the page; the element is covered by
  another one (named) or disabled. Before, these were all a bare Playwright timeout.

### Added

- **`nth`, `after`, `before`** on any target given by `role`, `selector` or `text`, in tool calls and in macro steps,
  for icon buttons with no name: `{ role: "button", after: "Share" }` is the first button after Share,
  `{ …, nth: 1 }` the next one, `nth: -1` the last match, `before` counts back from a text. See README › Finding
  elements.
- `examples/plaud-import.json` exports the transcript the way Plaud's page works now: the export icon after Share,
  "Export transcript", then the dialog's Export button.

## 0.14.0 — macros

### Added

- **Macros: save a multi-step site flow once, rerun it with one call.** New tools `macro_save`, `macro_list`,
  `macro_get`, `macro_delete` and `macro_run`. See README › Macros, DESIGN §9a.
  - A macro is a per-tenant, named, versioned JSON document: `site` (the hosts it may run on), `params` (`string`,
    `number`, `file_id`, `secret_id`; `{{param}}` in any string) and up to 100 steps in the page tools' vocabulary
    (`navigate`, `click`, `type`, `select`, `press`, `wait_for`, `upload`, `download_wait`, `read`, `screenshot`)
    plus `assert { text | selector | url_contains }`, each optionally `optional`. No refs, no script.
  - Each step runs through the handler of its tool, with that tool's checks and deadline; the run has a cap of its
    own (`timeout_sec`, default 300, max 900), progress notifications per step, and stops when the request is
    cancelled.
  - `macro_run` answers with every step's status and time, the `read` steps' text, the downloads and the
    screenshots; on failure with the step, its error, the URL and title, the start of the page's a11y snapshot and
    a screenshot (both masked). `dry_run` shows the steps as they would run.
  - Safety:
    - Site. A navigate outside `site` is refused. The page is checked again in the session's queue right before
      each page operation, and right before `click`, `type`, `select` or `upload` acts on its element (which must be
      in a document on the site). A navigation off the site stops the run.
    - Secrets and files go in only as `secret_id` / `file_id` params, never stored. A plain value into a password
      field (also through its label) is refused.
    - Steps that may pay, buy, order, check out or delete an account are refused unless saved with
      `confirm_risky: true`, which `macro_list` shows. This covers a `click` or `upload` whose element, or a control
      around it, says so.
    - A step that ran out of time does nothing more on the page.
  - Stored in `BROWSER_DATA/macros/<tenant>/<name>.json` (0600, last 20 versions), kept across restarts.
  - Read-only (`ephemeral`) tokens may list, get and run, not save or delete; `BROWSER_MACRO_SOURCE=swarm=me` lets
    the read-only tenant `swarm` use the macros of tenant `me`. Their steps hold to the read-only policy.
- `examples/plaud-import.json`: the Plaud import → generate → export flow as a macro.

### Changed

- The per-call deadline is one function (`withDeadline` in `src/deadline.mjs`) used by the tools and by macro
  steps; behaviour is unchanged for tool calls. `click`, `type`, `select` and `upload` act through `onTarget`, which
  resolves the element to a handle first only inside a macro step.
- homelab: the read-only tenant now lists 15 tools (`macro_list`, `macro_get`, `macro_run` added); a health check
  that counts them needs the new number.

### Tests

- `test/macros.test.mjs`: validation (refs, sessions, unknown fields, undeclared params, stored ids, `*` sites,
  risky words), args and templates, the site check, `BROWSER_MACRO_SOURCE`, the store (versions, 0600, a restart);
  and runs through the MCP tools against a local Plaud-like flow: upload through a file chooser, a param,
  re-navigate, generate, assert, read and a download fetched with `download_get`; a failing assert and its failure
  payload; a click that leaves the site and a navigate outside it; a step queued behind a navigation off the site;
  a secret step, a select and an upload whose page redirects off the site while they wait; an upload and a
  type+submit that outlive their deadline; risky elements (behind a selector, an icon in a button, img alt,
  aria-labelledby, shadow roots, slots, too large) and risky text from args; late password fields; the run cap;
  a read-only token (list/get/run, no save/delete, no upload step); a secret_id param; one run per session.

## 0.13.1 — record when the chat reaches only the host, or nobody

### Fixed

- **A Zoom meeting ended after 4 s without recording** (Zoom 84902286757 as a guest, 2026-10-26): "the Zoom chat
  can't be sent to everyone (recipient: Meeting Group Chat)". Bosun left whenever the announcement could not reach
  everyone. "Meeting Group Chat" is how Zoom labels everyone when a meeting has continuous meeting chat; it now
  counts as everyone, and the announcement still has to show up in the chat as Bosun's.

### Added

- **`meeting_join` `announce`: `"chat"` (default), `"host"` or `"none"`.**
  - `"chat"`: to everyone. Where the chat can't reach everyone (Zoom allows chat with the host only, Meet's chat is
    turned off, the message never shows up), the host is told instead: Zoom's "Host and co-hosts"; Meet has no chat
    to the host alone. If that fails too, Bosun records anyway instead of leaving.
  - `"host"`: to the host only (Zoom).
  - `"none"`: no announcement; for when the meeting owner said so. The caller is responsible for consent.
  - In every mode the chat is watched and an objection stops and deletes the recording.
- **`meeting_status` `announce`**: `{ mode, sent_to: everyone | host | none | failed }`, plus `reason` and
  `failures: [{ to, reason, error }]` when it fell short. Reasons: `chat-restricted`, `chat-unavailable`,
  `sent-privately`, `not-sent`, `not-confirmed`, `host-unreachable`. `chat_error` when the chat panel didn't open.
  The meeting's `reason` and `error` stay about how it ended; a chat problem no longer ends it.
- **`bosun:meeting-announce`** (feature set `bosun.meeting`) when the announcement reached less than the mode asked
  for: origin carries `mode`, `sent_to`, `reason`, `error` and `failures`.
- Later posts (`meeting_chat_send`, the opt-out confirmation) go where the announcement went; with `"host"` they
  never go to everyone, even when the announcement failed. A `meeting_chat_send` sent while the announcement is
  still going out waits for it.
- Bosun's own Zoom messages headed "… to Host and co-hosts", "… to Host" or "… to Meeting Group Chat" are
  recognized as its own (only "… to Everyone" was), so they don't come back as chat events.

### Tests

- Zoom stand-in: host-only chat (announced to "Host and co-hosts", recorded, an event, chat and opt-out
  confirmation to the host); "Everyone Else" and a private recipient with no way to the host (recorded,
  `sent_to: failed`); "Meeting Group Chat" as everyone, and falling back to the host when it drops Bosun's messages;
  `announce: "host"` and `"none"` (no message, an objection still deletes), `"host"` with no host to choose (failed,
  and `meeting_chat_send` doesn't fall back to everyone); own messages headed with those recipients; dropped sends to everyone and the host;
  Zoom's recipient labels. Meet stand-in: chat turned off by the host (recorded, `failed`, an event) and
  `announce: "none"`. The `bosun:meeting-announce` event's shape.

## 0.13.0 — a deadline on every call; the stdio bridge ends with its client

### Fixed

- **A `read` on a page that had stopped answering hung for 30 min** (production, 2026-10-24, a swarm agent), and
  every later call on that session waited behind it. Some page steps have no timeout of their own (`evaluate` for the
  masking scan and the element count, `page.title()`), and the session's calls run one at a time.
- **A `bosun-mcp-stdio` outlived its claude by 28 h** (ppid 1, in swarmbase's cgroup) and kept the homelab deploy's
  idle check waiting until it was killed by hand. It only ended on stdin EOF, and another process still held its stdin.

### Added

- **Per-call deadline.** `TOOL_TIMEOUT_SEC` (default 60, 1 to 120) for every tool, `TOOL_TIMEOUTS` per tool
  (`read=90,upload=120`); a bad value, an unknown tool or one that keeps its own limit stops the service at start.
  Every call is answered by its deadline. A page call is cut off 8 s before it (a third of a shorter one) and the
  page checked: it must evaluate `1` within 3 s. If it does, the session is usable as it is; what the call started
  gets up to 20 s to stop before the session's next call runs, then its tab is replaced. If it doesn't, a new tab in
  the same context replaces it (same session id and cookies, at `about:blank`). The session switches to the new tab
  only after the old one is closed and the cut-off call has stopped, so nothing that call still does reaches it.
  The session is closed instead (`page-wedged`) when no new tab opens within 15 s, the stuck tab doesn't close, the
  new tab goes away first, or the call hasn't stopped 3 s after its tab closed. Popups over `MAX_PAGES_PER_SESSION` opened meanwhile are closed. The error says which, e.g. `read timed out after 60 s (Bosun's
  limit for one read call (TOOL_TIMEOUT_SEC / TOOL_TIMEOUTS)) and the page stopped responding, so Bosun replaced it
  with a new tab in the same session (cookies kept, now at about:blank): navigate again`.
- A call still queued with too little of its time left is answered at once and not run. A `session_open` that times
  out closes its session when the open completes. `wait_for` has 75 s unless `TOOL_TIMEOUTS` names it. No deadline
  for `download_wait`, `request_human`, `handoff_wait` and the meeting tools: they keep their own limits. Keepalive
  visits and meetings are not bound by the deadline of the call that set them up.
- **The stdio bridge exits 0 when its parent process dies** (polled every second; Node has no `PR_SET_PDEATHSIG`),
  when stdin closes or stdout breaks (EPIPE), and after `BOSUN_IDLE_EXIT_SEC` (default 3600, `0` = never) with no
  traffic, no JSON-RPC 2.0 request waiting for its answer (either side's) and nothing left to write to stdout. Each
  says why on stderr. The parent is the one it had at start, read before anything else loads.

### Tests

- test/deadline.test.mjs, on all three engines: a renderer in an endless loop (the read is answered by its
  deadline, the tab replaced, the same session navigates again); a click that waits for an element that never comes
  (answered at 4 s, the page answers; a call queued behind it is answered at its own deadline without running; the
  next call runs only once the click has stopped); `wait_for`'s 75 s; a `session_open` that times out leaves no
  session; config validation. On 0.12.0 the endless-loop read hangs until the test's own 40 s limit.
- test/policy.test.mjs: a bridge whose parent is killed while another process holds its stdin exits (on 0.12.0 it
  stays); the idle exit, not while `wait_for` runs, a server request waits for the client's answer, or an 8 MB
  answer waits for a slow reader; stdout closed.

## 0.12.0 — type a secret without it passing through the agent

### Added

- **`secret_create { label? }`** returns a `secret_id` and a one-time PUT URL on the MCP port, with a curl line that
  reads the secret from stdin: `sops -d --extract '["pw"]' secrets.yaml | curl -sS --fail-with-body -T - '<put_url>'`.
  It is the upload mechanism of 0.10: valid 15 min, this tenant only (or `PUT /secret/<id>` with the tenant's Bearer
  token), one request. The body is the secret as UTF-8, at most 4096 bytes; one trailing newline is dropped.
- **`type { …target…, secret_id }`** instead of `value` fills the field with that secret and deletes it. The result
  says `secret: "typed and deleted"`, and its URL and title have the secret replaced by `[masked]` (as typed and
  URL-encoded). A second `type` with the same id answers like an id that never existed.
- **Password fields only by default.** A secret goes into an `<input type=password>`; any other text `<input>` or a
  `<textarea>` needs `allow_non_password: true` (OTP and e-mail fields). Checkboxes, buttons, file inputs and
  elements that are not inputs are refused. A refusal before the fill leaves the secret unused.
- **A field that got a secret is masked** in `read` and `screenshot` from then on, and cleared after a handoff ends
  with Give up, whatever its type or label (it joins the set of former password fields). The type check, the mark
  and the fill go to one element: a field the page swaps for another before the fill gets nothing. A page may move
  the focus during the fill: if the checked field didn't get the secret, the call fails and Bosun leaves the page
  (`about:blank`); if it did, every input or textarea holding it is masked.
- **Masking in `read` also catches a value as the accessibility snapshot shows it** (white space collapsed, trimmed,
  no soft hyphens, YAML escapes such as `\x1b`), for every sensitive field, not only secrets. A field whose label
  makes the snapshot quote its key (`- 'textbox "Contact: code"': …`) is now recognised too, and so is the value of
  a field with a placeholder, which the snapshot puts on a `- text:` line under the field. Before, both kept a
  value of one or two characters (and the first one a credential label) unmasked.
- **Refused while a debug log would print the value:** `DEBUG` with `pw:api`, `pw:protocol` or `pw:channel` on, or
  any `NODE_DEBUG` (`stream` prints the PUT body); the service warns about `NODE_DEBUG` at start.

### Storage and limits

- Secrets live in memory only: never on disk, never in a log line, an event, the `type` result or an error. Log lines
  carry the id and the length: `bosun: secret s… of tenant alice: received, 24 bytes`, `… typed in session …`,
  `… expired untyped`.
- A secret is deleted once typed (also when the fill then fails), 10 min after it arrived, and when the service
  stops; its buffer is zeroed. A restart loses all of them.
- A tenant holds at most 20 secrets (waiting or not yet typed), the service 200. A PUT gets 60 s in all, 30 s
  without a byte. An expired secret is refused at once, not only after the next sweep. Over 4096 bytes is `413`, also
  without `Content-Length`; empty and invalid UTF-8 are `400`.
- Another tenant's `secret_id` or Bearer token is refused. Read-only (`ephemeral`) tokens get no secrets:
  `secret_create`, `type` with `secret_id` and a PUT with such a token are all refused.

### Tests

- test/secrets.test.mjs, on all three engines: the curl line fed on stdin, then `type` into a password field, and
  the test server checks the posted value; a second use refused; URL and secret expiry, buffers zeroed; the size
  limit with and without `Content-Length`, the trailing newline, empty and non-UTF-8 bodies; wrong tenant and
  ephemeral tokens; non-password fields refused unless allowed, then masked in `read` and screenshot; a page that
  echoes the secret into its URL and title; and no secret in any tool result, PUT answer or log line of the run.

## 0.11.2 — Zoom computer audio that Zoom joined by itself

### Fixed

- **Zoom joins ended with "could not join computer audio in Zoom (nothing would be heard or recorded); Zoom
  changed?"** (production, 2026-10-23 14:45, 20 s after being let in). Zoom now connects computer audio by itself when
  it was let in without a microphone. The toolbar then shows "Audio" (a microphone with a warning sign) and "More audio
  controls". It has no "Join Audio" and no "Mute"/"Unmute", and those were what Bosun waited for.
- **Computer audio counts as joined when its menu says so.** If none of "Mute", "Unmute" or "Join Audio" is shown,
  Bosun opens "More audio controls", reads it and closes it again. "Leave computer audio" or "Switch to phone audio"
  on offer means computer audio is connected. Only an entry of that menu counts: it sits in a menu that was not shown
  before the click, it came up with the click and went away when the menu closed, and it isn't inside anything
  participants control. A participant named "Leave computer audio" in another menu doesn't count, even one renamed
  while the audio menu is open. A menu Zoom closes by visibility or opacity, keeping it in the page, is read the same
  way. Nothing in the menu is clicked, and neither
  is "Audio" itself (it would ask for the microphone). "Join Audio" / "Join Audio by Computer" are still clicked when
  they are shown.
- **The error now names the audio controls it saw** (for example "audio controls: audio, More audio controls"), so the
  next change on Zoom's side shows up in the error.
- **Zoom's notices over the call are closed:** "Introducing My Notes…" (Got it), "…enable hardware acceleration" (×)
  and "Please enable access to your microphone and camera…" (×). Bosun finds each one by its text and clicks only that
  notice's own close or "Got it" button. Captions, chat and names never count as a notice, and no box holding them is
  searched for a button.

### Tests

- test/fakezoom.mjs has an `audioJoined` mode with the call as live Zoom showed it on 2026-10-23 15:00: the toolbar,
  the audio menu, the notices, and Chrome's `<permission>` element in the "hear you" question (never clicked).
- The Zoom platform has a `devices(page, kind)` method (what the browser lists, and the permission). The new tests
  replace it with what the production server reports, no microphone or camera, so they hold on every engine and host.
  patchright reads the page from a world of its own, so a stand-in page can't hide the host's devices from it.
- test/meeting-zoom-audio.test.mjs: the 15:00 call is joined, announced and recorded, with nothing clicked but the
  menu button and the notices' own buttons. On 0.11.1 it fails with the production error. A menu that offers neither
  "Leave computer audio" nor "Switch to phone audio" still ends with the error, also with a participant named "Leave
  computer audio" in another menu (also one renamed only while the audio menu is open); a caption that reads like
  Zoom's notice closes nothing; a menu closed by visibility or opacity is still read.
- test/meeting-audio.test.mjs (Linux, real PulseAudio, headful): the same call, with no microphone or camera listed,
  is recorded with the host's tone audible.

## 0.11.1 — Zoom joins without microphone permission

### Fixed

- **Zoom joins failed with "could not make sure the microphone is off before joining"** (live Zoom, 2026-10-23
  13:23). After "Do you want people to see you in the meeting?" Zoom now asks a second question, "Do you want people
  to hear you in the meeting?". Its preview then shows "Mute" with a crossed microphone: Zoom has no permission and
  nothing goes out. Clicking "Mute" doesn't turn it into "Unmute"; it asks "hear you" again. Bosun waited for
  "Unmute", which never came.
- **Microphone and camera off, Zoom's way.** Both device questions are answered "Continue without …", one after the
  other, and "Use microphone" is never clicked. A device counts as off when any of these is true:
  - its control shows it off ("Unmute", "Start Video", "Join Audio");
  - the browser lists no such device, or its permission is denied;
  - clicking its control made Zoom ask for it. The question is answered without it. Only a question that asks for
    that device counts ("hear you" for the microphone, "see you" for the camera), judged by the question and not
    by its buttons. It also has to come up within 3 s of a click that took, and twice in a row: Zoom's own
    questions can come up late, just after a click.
  A permission that is only "prompt" doesn't count, because Bosun's browsers grant capture when asked.
- **A live microphone still stops the join.** A control that shows the device on, takes clicks, and neither turns
  off nor asks is a live device, and Bosun doesn't join. Bosun clicks once and waits 2 s before clicking again, so a
  slow toggle isn't switched back on.
- **The camera had the same trap.** "Stop Video" next to "Cannot detect your camera" was clicked until the check
  gave up. The same rules now apply to the camera, in the lobby and in the call.
- The name is typed after the device questions are answered, so a question coming up can't take the keyboard.

### Added

- **`meeting_join { dry_run: true }` on Zoom** reports `microphone` and `camera`: the control's label, how many
  devices the browser lists, and the permission. Nothing is clicked.

## 0.11.0 — safe downloads, per tenant

### Added

- **Downloads, per tenant and per host.** `BROWSER_TENANT_DOWNLOAD_ALLOW='glassy=web.plaud.ai,*.plaud.ai'` uses the
  same pattern format as `BROWSER_TENANT_ALLOW` (host, `*.host`, `host:port`, `*`).
  - A tenant that is not named gets what every tenant had: a browser that refuses downloads.
  - A named tenant keeps a download if the download URL's host **or** the top-level origin of the page that started
    it is on its list. `blob:` and `data:` count by their page, and a popup without a page of its own by its opener.
  - Anything else is cancelled, and the reason goes to the agent.
  - Only sessions opened with `session_open` keep downloads; keepalive visits and meetings never do.
- **`click` reports downloads** it started (`downloads: [...]`, waiting up to 5 s for them to finish). So does
  `navigate` to a download URL; the page stays where it was.
- **`download_wait { session, timeoutMs? }`** reports the session's next finished download (`download_id`,
  `filename`, `size`, `mime`, `source_host`, `page_host`, `allowed_by`), or a refused or failed one with its reason.
  Each download is reported once.
- **`downloads { session? }`** lists the tenant's downloads: running, ready, refused and failed.
- **`download_get { download_id, inline? }`** returns a one-time GET URL on the MCP port, the same mechanism as the
  upload PUT. It is valid 15 min, works for this tenant only (or with the tenant's Bearer token), and comes with a
  ready `curl -o` line. `inline: true` returns UTF-8 text up to 256 KB in the result instead.
- **Event `bosun:download`** (feature set `bosun.download`) when a download finishes or is refused.
- A tenant without downloads still learns why: `click` reports `state: refused`, "downloads are off for this token"
  (sessions the agent opens; read-only tokens record nothing).

### Storage and limits

- **Where the bytes go:** a session that may download gets a browser of its own whose download directory is on the
  data volume, `BROWSER_DATA/downloads/<tenant>/.in-…`. The browser streams the bytes there itself: not `/tmp`, not
  Bosun's memory.
- **Cancelled mid-stream** past `DOWNLOAD_MAX_BYTES` (300 MB per file) or `DOWNLOAD_TENANT_QUOTA_BYTES` (1 GB per
  tenant, running and kept). The size is checked whenever the browser writes (the session's download directory is
  watched) and every 250 ms, and the browser deletes what it wrote.
- **Kept files** move to `BROWSER_DATA/downloads/<tenant>/<id>/<filename>` (0600) and outlive their session.
  - They are deleted once fetched in full, `DOWNLOAD_TTL_SEC` (1 h) after they finished, and all of them at every
    start.
  - A tenant holds at most 50, and fetches at most 4 at once.
  - A GET whose client reads nothing for 60 s, or that takes over an hour, is cut off. A file being fetched is
    fetched once: a second `download_get` meanwhile is refused.
  - A delete that fails keeps the file's bytes and slot charged until the retry succeeds. So does the partial file of
    a refused or failed download until Bosun has made sure it is gone; it is charged at what is still on disk.
- **Tenants:** another tenant's `download_id` answers like one that never existed, and a GET with another tenant's
  token is refused. Naming a read-only (`ephemeral`) tenant stops the service.

### Meetings

- **Leaving when alone is faster.** Once others have been in the call and everyone has left, Bosun leaves after
  `alone_leave_sec` (new `meeting_join` parameter, default 30 s). Before, it waited 2 min. The 2-minute wait now
  applies only while nobody else has joined yet. (Live Meet, 2026-10-23 11:14: the host left at 0:20, and Bosun
  stayed until 2:33.)
- **Bosun's own chat messages no longer come through as `bosun:meeting-chat` from "someone".**
  - Live Meet renders our message twice: as sent, then again under a new id once confirmed. 0.10.2 recognised only
    the first.
  - Within 60 s of posting, a senderless message that is a whole copy of a post is ours, however often it is
    rendered. After that, a whole copy of a long post (40+ characters) is ours too.
  - A short post never takes words out of someone else's message, and the same words written by someone later are
    heard.

### Changed

- `DOWNLOADS`, `DOWNLOADS_MAX_MB` and `DOWNLOADS_TOTAL_MAX_MB` (0.8.0) are replaced. `DOWNLOADS=0` is still
  accepted. `DOWNLOADS=1` and the budget variables stop the service with a hint, rather than being ignored.

### Limits

- `mime` comes from the file name's extension.
- The limits are enforced by watching the file and cancelling; they are not a filesystem quota. A very fast download
  can pass a limit by what arrives before the cancel lands. Bound the worst case with a quota or a volume of its own
  for `BROWSER_DATA` (production has a dedicated volume).
- The in-progress file is found through a private Playwright field (the download's artifact path; versions are
  pinned). Without it, the whole download directory of the session is measured, which is stricter.
## 0.10.2 — Bosun no longer opts itself out

### Fixed

- **Bosun took its own announcement for an objection** (live Meet, 2026-10-23). It deleted the recording and left
  2–6 s after joining.
  - Meet now renders our own chat message with no sender, inside UI text: "10:07 AM: <text>", then "Hover over a
    message to pin it", "keep", "Pin message". So Bosun no longer recognised the message as its own.
  - The default text quotes "please don't record" as an example. A custom text with 'write "stop" + "recording"'
    matched "stop recording".
- **Own messages.** What Bosun posted in that meeting is taken out of any chat message that carries no
  participant's name, and only the rest is judged. Nothing left means it was Bosun's own message: no event, never an
  objection.
  - Posts are taken out as whole words, and each one only as often as Bosun posted it. So a short post like "No"
    never cuts into "not", and the same words written again later are someone's.
  - A message that pastes the announcement and adds "please stop recording" keeps that request.
  - A named participant's message is always judged whole, even if it repeats Bosun's words.
- **Chat text and sender:** the UI around a message is removed on Meet and Zoom before anything reads it: a leading
  time, and lines that are only the pin control, its tooltip or an icon name. A time or a control is never a
  sender. Meet's sender is read past a time on its header line. Zoom's "<name> to Everyone 10:07 AM" counts as us.
- **Matcher:**
  - A clause that explains how to opt out never counts, and its quoted words are a mention. Such a clause both
    tells people what to write or say ("write", "just say so", "schreibt") and says it is explaining ("if you…",
    "to opt out", "e.g.", "here in chat", "wenn ihr…", "zum Abmelden", "z. B.").
  - Everything else is judged as written, quotes included: "I want to opt out, please stop recording",
    'Please "stop recording"' and "'please don't record', thanks" are requests.
  - Sentence ends inside quotes and in "e.g." / "z. B." don't split a message. Each "but"-clause is judged on its
    own. A veto ("keep recording", "don't stop") counts only outside quotes, so a quoted "keep recording" never
    cancels the objection next to it.
  - Accepted: a reported quote ('Bob said "stop recording" yesterday') still stops the recording, as in 0.10.1.
    That is the safe direction.

### Tests

- `test/meeting-optout-live.test.mjs`:
  - the exact live bubble;
  - the chat loop with our announcement echoed back with no sender (default EN/DE and the live custom text);
  - full Meet and Zoom joins against stand-ins that render chat like the live pages. Bosun keeps recording
    through its own announcement, and a participant's "please don't record" / "Stop recording please" still stops
    and deletes the recording.
- These tests fail on 0.10.1.

## 0.10.1 — Meet and Zoom lobbies as they are now

Both platforms failed in production on 2026-10-23 on lobbies that had changed. The fixes are checked against
stand-ins of the exact pages (`test/meeting-live2026.test.mjs`) and, without joining, on the live pages.

### Fixed

- **Meet: the join button is found again.**
  - Meet now names it after the devices it joins without: "Ask to join without microphone & camera", while the button
    still reads "Ask to join". The name also changes the moment Bosun switches microphone and camera off.
  - Bosun matches that name, with the suffix allowed in all five languages, and falls back to the visible text.
  - Also new: "Join anyway", "Ask to join anyway", "Join the call now".
- **Meet: `meet.google.com/meet/<code>`**, where Meet redirects now, is a Meet link too.
- **No false captcha.**
  - Meet and Zoom's web client are "protected by reCAPTCHA": an invisible widget, its challenge frame parked off
    screen, and a notice. `navigate` called that a captcha, and a Zoom join ended with `captcha` after 0 s.
  - A challenge now counts only if its frame is shown: rendered, not hidden by visibility or opacity, on screen,
    at least 60×60 px, and not reCAPTCHA's `size=invisible` badge. One rule for `navigate`, Meet and Zoom.
- **Zoom's web client preview:**
  - "Do you want people to see you in the meeting?" is answered with "Continue without microphone and camera",
    wherever it shows up.
  - An empty name field is filled, also for a signed-in account. If Join stays disabled, the name is typed key by
    key.
  - A `disabled` CSS class counts as disabled. `#inputname` (the classic web client) is a name field too.
  - "This meeting link is invalid (3,001)" is `invalid-meeting`.
- **Meet:** "No one responded to your request to join" / "Ask to join again" counts as denied. "Check your meeting
  code" and "Your meeting code has expired" count as an invalid meeting. "Mic not found" in the device picker
  counts as no microphone.

### Added

- **`meeting_join { dry_run: true }`** loads the lobby as a join would (profile, engine, devices, language) and
  reports what Bosun sees, without joining:
  - `state` and the lobby kind;
  - `join_button`, the exact label it would click;
  - microphone and camera;
  - `challenge`, whether one is shown;
  - for Zoom also `join_enabled`, the name field and `profile_signed_in`.
- **Zoom: signed-in check.** Before joining with a profile, Bosun asks `zoom.us/profile` with the browser's own
  cookies. A signed-out profile joins as a guest. `meeting_status` then carries a `warning` that says how to sign
  it in again.
- **`docs/MEETING-BOT-REFERENCES.md`** compares how Vexa (Apache-2.0), ScreenApp meeting-bot (MIT) and Attendee
  (Elastic License 2.0) join the same pages, and which of their fallbacks Bosun adopted. No code was copied.

### Limits

- A challenge frame inside a frame that is scaled with CSS is measured unscaled, so it may be judged too small or
  off screen.
- **"Continue without microphone and camera" is not confirmed live.** It is what Zoom's web client offered, but
  another bot (Vexa) notes that without device permission Zoom may not create the participants' audio. If computer
  audio then cannot be joined, the meeting ends with that error rather than recording silence. A live Zoom join has
  to confirm it.

## 0.10.0 — file uploads into web pages

### Added

- **`upload_create` and `upload`.** An agent can now put files into a page.
  - `upload_create { filename, size_bytes? }` returns a `file_id` and a one-time PUT URL with a ready `curl -T`
    line. The URL is valid for 15 min, works once, and only for the tenant that asked for it.
  - The PUT goes to the MCP port itself, built from the `Host` the MCP client connected with (or
    `UPLOAD_BASE_URL`), so whatever reaches MCP reaches it. The body streams straight to
    `BROWSER_DATA/uploads/<tenant>/<file_id>/<filename>` (0600): not held in memory, not base64.
  - `upload_create { filename, content_base64 }` stores a file of up to 1 MB at once, no PUT needed.
  - `upload { session, ref | selector | role+name | text, file_id | files[] }` fills an `<input type=file>`
    (hidden ones too, or through its label), or clicks a button and answers the file chooser it opens, or drops the
    files on a drop zone (synthetic drag events, best effort). `method` forces one. Several files only where the
    input or chooser allows `multiple`. The browser reads the files from disk itself.
  - Limits: `UPLOAD_MAX_BYTES` (300 MB per file) and `UPLOAD_TENANT_QUOTA_BYTES` (1 GB per tenant), checked
    against `Content-Length` and again while the body streams (`413`, nothing left on disk). `size_bytes`, when
    given, must match exactly. A tenant holds at most 50 uploads at a time and streams 4 at once (16 in all;
    `429`, retry the same URL). `Expect: 100-continue` is answered only after these
    checks, so a refused file is never sent.
  - Instead of the URL's secret, `PUT /upload/<file_id>` with the tenant's own token in `Authorization: Bearer`
    works too (once, like the URL).
  - Files are deleted when the session that used them closes, an hour after they arrived (`UPLOAD_TTL_SEC`), and
    all of them when the service starts.
  - Files never cross tenants: another tenant's `file_id` answers like one that never existed, and a PUT with
    another tenant's token in `Authorization` is refused. Read-only tokens (policy `ephemeral`) can't upload.
  - `FEATURES_UPLOADS=0` switches it all off: no tools, no PUT endpoint, no uploads directory.

### Changed

- The WebSocket message limit is 2 MiB (was 1 MiB), so a 1 MB file fits as base64; the stdio bridge follows.
- The MCP port's HTTP server has no 5-minute request limit any more (a large upload takes longer). Each upload
  PUT is bounded on its own: 60 s without data, an hour in all.

### Limits

- Drag-and-drop is synthetic (`isTrusted` false); drop zones that insist on real user events ignore it. Under
  `camoufox` the drop runs as a script in the page, which a Content-Security-Policy without inline scripts refuses
  (`note` says so).

## 0.9.0 — signed-in meeting joins: Google Meet and Zoom

### Added

- **Zoom.** `meeting_join` takes Zoom links: `zoom.us/j/<id>?pwd=…`, any `*.zoom.us` subdomain, webinar `/w/` and
  web client `/wc/` links. Bosun rewrites them to Zoom's web client (`https://app.zoom.us/wc/<id>/join?pwd=…`) and
  joins with a profile signed in to Zoom (`profile`).
  - The preview: the account's name is kept, microphone and camera verifiably off, cookie banners and tips
    closed. If Zoom shows its app-launch page anyway, Bosun clicks "Join from your browser".
  - Waiting room and "waiting for the host" count as `waiting`. Once admitted, Bosun joins computer audio (without
    it nothing is heard or recorded), mutes the microphone Zoom may have turned on, and checks the camera is off.
  - The rest is the Meet flow: the announcement in the chat before recording, the same audio recorder, every chat
    message as `bosun:meeting-chat`, the opt-out phrases stop and delete the recording, participants from the
    toolbar counter, and leaving when the meeting ends, Bosun is removed, or it is alone for 2 minutes.
  - The announcement goes to everyone: the chat's recipient is switched to Everyone first. If the host allows chat
    with the host only, Bosun leaves without recording. A message still in the chat box after Enter (an account
    set to "Enter adds a new line") is sent with the Send button. The announcement has to show up in the chat, not
    marked private; otherwise the meeting ends before recording.
  - New join outcomes with their own reason and hint: `invalid-meeting` (wrong ID or passcode, or a link without
    `?pwd=`), `sign-in-required`, `captcha`. Removal from the waiting room is `denied`. The link's `pwd` is an
    encrypted token: Bosun never types it into a passcode field.
  - `platform` is `zoom` in `meeting_status` and in the events (`bosun:platform`).
- `meeting_status` shows `joined_as`: `account` (signed in) or `guest`.

### Fixed

- **Signed-in Google Meet joins.** The first live signed-in join (`profile: google-glassy`) failed with a
  `locator.click` timeout on the join button. 0.8.0 already skipped the missing name field, but it clicked the
  first join button once, with a 10 s timeout, after waiting 5 s for it to be enabled. Now:
  - The lobby is detected as guest (a name field) or account (no name field, the account shown); `name` is used
    for guests only.
  - Dialogs and tips over the lobby ("Do you want people to hear you in the meeting?", "Got it", …) are closed
    when they take the click. Only buttons inside a dialog are clicked, in EN/DE/SK/UK/RU.
  - A disabled join button ("Getting ready...") is waited for up to 25 s, and the first *visible* join button is
    clicked.
  - With the account already in the call on another device, Bosun picks "Join here too" (also under "Other ways to
    join") over "Switch here", which would drop the other device.
  - Which of these caused the live failure isn't known: 0.8.0 fails on the dialog and the other-device case in the
    stand-in, and on a "Getting ready" phase longer than 15 s.

- **An objection right before the meeting ends was lost** (since 0.6.0). When the host ended the meeting, or removed
  Bosun, between two chat reads, Bosun finished first and kept the recording. It now reads the chat once more and
  an objection still deletes the recording.
- **Captions or a meeting title could end a meeting.** Once in the call, "the meeting has ended" or "you have been
  removed" now only counts in the platform's own dialogs (and headings, once the call's controls are gone). Captions, the meeting title and the rest of the page are
  participants' words. Before the call, the whole page still counts.

### Documented

- README: Zoom, the signed-in Meet lobby, and keepalive advice for the meeting profiles (keep them signed in,
  check `keepalive_list` before an important meeting, and how keepalive visits and meetings share a profile).

### Not tested live

- The signed-in Meet changes and all of Zoom were tested against local stand-ins of the pages (`test/fakemeet.mjs`,
  `test/fakezoom.mjs`) and, on Linux, with the real audio pipeline. No live meeting was joined for this release.

## 0.8.0 — security hardening: Chromium sandbox, host allowlist, download budget

From an external security review of 0.7.0 ([docs/SECURITY-REVIEW-0.7.0.md](docs/SECURITY-REVIEW-0.7.0.md)) and the
hardening contributed with it.

### Changed — read before upgrading

- **Chromium runs with its own sandbox** (`CHROMIUM_SANDBOX=1`, the default). 0.7.0 ran it with Playwright's
  `--no-sandbox`, so a compromised renderer landed directly on the service user. On Linux, **startup now launches the
  browser once and refuses to start** if the sandbox cannot be set up, printing what the host needs: unprivileged
  user namespaces, an AppArmor profile that grants `userns`, or the setuid helper (see README › Chromium sandbox and
  docs/DEPLOY-SYSTEMD.md). `CHROMIUM_SANDBOX=0` runs unsandboxed and says so at every start.
- **Downloads are refused by default** (`DOWNLOADS=0` → `acceptDownloads: false`). No tool used them, and a page
  could write unbounded files into Playwright's temp directory (often RAM-backed). `DOWNLOADS=1` turns them on, with
  `DOWNLOADS_MAX_MB` per session (100) and `DOWNLOADS_TOTAL_MAX_MB` service-wide (500): a download past either
  budget is cancelled, or deleted if it finished first.

### Added

- **Per-tenant host allowlist**, `BROWSER_TENANT_ALLOW='ops=*.example.org,127.0.0.1:4848; swarm=*.example.org'`.
  - A named tenant gets its own forward proxy inside the service (loopback, a password of its own), and each of
    its sessions runs in a browser of its own launched with it (a temporary profile, removed with the session), so
    every connection is checked before it leaves: navigations, each redirect hop,
    subresources, page and worker WebSockets, service workers, prefetches.
  - The proxy resolves DNS itself and connects to the address it checked. A name that resolves into a private range
    is refused unless the allowlist names that address.
  - QUIC is off and WebRTC is limited to the proxy: Chromium flags, the `webrtc.ip_handling_policy` profile
    preference (full Chromium — headful, patchright — ignores the flag), and Firefox preferences for camoufox (which
    also needs `network.proxy.allow_hijacking_localhost` to send loopback through the proxy).
  - `navigate` and `keepalive_set` refuse hosts outside the list up front. `navigate` reports a refused redirect as
    `refused: "host allowlist"`, or, for an `https` hop refused at `CONNECT`, with an error naming host and port.
  - Denials are logged as host and port, never a path or query.
  - A tenant without an allowlist gets no proxy and the same shared browser as before.
- **Feature switches**: `FEATURES_MEETINGS=0` drops the meeting tools and their machinery; `FEATURES_ENGINES` limits
  the engines a session may pick. Both default to everything on, as before.
- `docs/DEPLOY-SYSTEMD.md` and `deploy/` (unit and env example): a hardened systemd deployment.
- Tests for all of the above, including an engine matrix for the allowlist (`ENGINE=patchright|camoufox npm test`)
  and a standing test of what credential masking does not cover.

### Fixed

- **camoufox: a WebSocket opened in a worker could end the service.** Playwright's Firefox driver hits an internal
  assertion on that WebSocket's events, which surfaced as an unhandled rejection, and Node exits on those, taking every
  tenant's sessions and handoffs with it. A rejection from inside the browser driver is now logged
  (`bosun: browser driver error, ignored: …`) and the service keeps serving; any other unhandled rejection still ends
  the process.

### Documented

- On `chromium` a page can neutralize the credential-masking helpers (they run in its JavaScript world), and on any
  engine a page can copy what the human typed into ordinary text. The page where a credential is typed must be
  trusted (review finding H2).

## 0.7.0 — read-only tokens for subagents

### Added

- **Per-tenant policies: `BROWSER_TOKEN_POLICIES=<tenant>=ephemeral,…`.** Tenants not named keep policy `full`,
  which is the behaviour so far. A named tenant must have a token, and an unknown policy stops the service.
- **Policy `ephemeral`, enforced by the server.**
  - `tools/list` shows only the session and page tools: `session_open`, `session_close`, `navigate`, `read`,
    `click`, `type`, `select`, `press`, `back`, `wait_for`, `screenshot` and `sessions`.
  - Every other tool answers "not allowed for this token", whatever its arguments.
  - `session_open` refuses `profile` and any engine but the default, and so does the session manager.
  - Screenshots are never saved to disk, and the connection gets no MCPL push events.
  - The tenant's session cap is `BROWSER_EPHEMERAL_MAX_SESSIONS` (default 2).
- **`bosun-mcp-stdio`, a stdio bridge.** It lets stdio-only MCP clients such as `claude --mcp-config` use a Bosun
  WebSocket. It reads `BOSUN_URL` and `BOSUN_TOKEN`, sends the token as a Bearer header, and pipes newline-delimited
  JSON-RPC, one message per WebSocket frame. Records split on LF only and are capped at 1 MiB while reading, and the
  handshake times out after 15 s. A refused token exits 3 with one line on stderr, without the token.

### Meetings against real Google Meet

From a live run on a Linux server (datacenter IP, de-AT locale).

#### Fixed

- **Joining a German Meet UI failed** with "locator.click: Timeout": "Teilnahme erbitten" and the placeholder-only
  "Ihr Name" field weren't recognized.
  - The meeting browser now asks for English (`hl=en`, Accept-Language `en-US`).
  - Lobby, waiting, denial, end, removal, device and chat texts are matched in English, German, Slovak, Ukrainian and
    Russian.
  - The guest name field is found by label or placeholder. While the page asks for a name, the only plain text
    input also counts; search and chat boxes never do.
- **A missing camera or microphone blocked the join.** Meet showed "Kamera nicht gefunden" and no toggle. A device
  that Meet reports as not found, while no control shows it on, now counts as off and is never clicked. A device
  that is present must still be verifiably switched off. A disabled control that shows "on" is never taken as off.
- **Google's refusal page was taken for a captcha.** It embeds reCAPTCHA frames. "You can't join this video call"
  shown right after asking, before anyone could admit the guest, now ends the meeting with reason
  `refused_by_google` and a hint (signed-in profile or residential IP).
  - "Before anyone could admit" means no waiting room was seen, however late the refusal comes.
  - The bot-wall check reports it as a refusal only on Meet itself, with the refusal as the page heading and no
    visible challenge frame.
  - Anywhere else, a reCAPTCHA frame still counts as a captcha.

#### Added

- **`meeting_join({profile})` with a Bosun profile signed in to Google.** The profile must exist; Firefox profiles
  are refused. There is no name step, since Meet uses the account's name, and the profile opens with the engine it
  was last used with.

## 0.6.0 — meetings (PoC)

### Added

- **Meetings, Google Meet (PoC)**, seven tools:
  - `meeting_join`, `meeting_status`, `meeting_chat_read`, `meeting_chat_send`, `meeting_stop_recording`,
    `meeting_leave`, `meeting_recording_delete`.
- **Joining:** as an unauthenticated guest, in a browser of its own.
  - Mic and camera are off and the name is filled in before "Ask to join".
  - It waits up to `max_wait_admit_min` for admission. A denied request, "You can't join this call" or no admission
    in time ends it with a clear error.
  - Chromium and patchright only; camoufox is refused.
- **Once in:** Bosun opens the chat and posts an English/German announcement (`MEETING_OWNER` names whose notetaker
  it is). **Only then** does it record the meeting's audio:
  - Ogg/Opus, 16 kHz mono 24 kbps, in `BROWSER_DATA/recordings/<tenant>/<id>.ogg`, mode 0600.
  - Each meeting has a private PulseAudio server (own runtime dir and socket): a null sink as the browser's output
    and a silent one as its microphone.
  - The audio is captured by ffmpeg.
- **Chat:**
  - A MutationObserver queues chat messages and every message from others becomes a `bosun:meeting-chat` event;
    `meeting_chat_read` returns them too.
  - **Opt-out in natural language:** a conservative matcher for English, German, Ukrainian, Russian and Slovak.
    It stops and deletes the recording at once, confirms in the chat, sends `bosun:meeting-optout` and leaves (or
    stays unrecorded).
- **Leaving:** Bosun leaves by itself when the meeting ends, when it is removed or after 2 minutes alone.
  `bosun:meeting-ended` carries the duration, reason and the recording (path, `file://` URI, bytes, as an MCP
  `resource_link`).
- **MCPL feature set `bosun.meeting`.**
- **`RECORDING_RETENTION_DAYS`** (default 30): older recordings are deleted at startup and hourly.
- **Platform interface** (`src/meetings/platforms/meet.mjs`): Zoom and Teams can be added later.
- **`docker/meeting-test.Dockerfile`:** a Linux image (Playwright + pulseaudio + ffmpeg + Xvfb) for the audio
  pipeline test.

## 0.5.0 — watch values on keepalive visits

### Added

- **Watch** (`keepalive_set` → `watch: {selector?, text_regex?, kind: "count"|"text", label}`): after the
  logged-in check a visit reads one value from the page — the selector's textContent or the visible text, narrowed
  by `text_regex` (run in the page, 5 s limit). The first read is a baseline; afterwards a count that went up or a
  text that differs raises one MCPL push event (`bosun:watch-changed`; origin `{profile, label, old, new, url}`).
  Only the value is stored (a number, or ≤200 characters), with when it was read and last changed; `keepalive_list`
  shows it, and each result in `last` says `baseline` / `unchanged` / `changed` / `lower` or why the read failed.
  - "No match" (0 / null) is only a selector or regex that matched nothing. An invalid selector or a closed page is
    a failed read that keeps the baseline. A takeover mid-read aborts the visit.
  - A new `selector` / `text_regex` / `kind` / `url` starts a new baseline. A configuration generation keeps a visit
    still running for the old one from recording.
- **MCPL feature set `bosun.watch`** for those events, next to `bosun.handoff`. A host recipe that lists
  `enabledFeatureSets` must add `bosun.watch` (or `bosun.*`); one without the list gets both. A new
  `featureSets/update` Request now offers queued events again. Feature sets the host didn't ask for are no longer
  reported as unavailable. `enabled` / `disabled` also accept `*` and `prefix.*`.
- **`every_minutes`** (at least 30) as an alternative to `every_hours`. `jitter_min` defaults to 30 or a quarter of
  a shorter interval.
- **`quiet_hours`** (`"22-08"`, local time in `TZ`, default `Europe/Vienna`): the interval runs four times slower
  during the window (an interval that straddles its edge is stretched only for the part inside). Wall-clock edges.
  Time is integrated between quiet edges and DST changes, so skipped and repeated hours count as they really pass. Jitter and "skip
  while an agent has the profile open" are unchanged.

### Fixed

- **Trackpad cursor shook while the finger rested.** A finger held still on a phone reports ±1–2 px of sensor
  noise. Scaled to the page, that was ±10 px, and it was sent as a stream of mouse moves. A finger that stays within
  3 px for 120 ms now counts as resting. Its centre is averaged, and the cursor settles there, so an idle cursor
  sends nothing. A deliberate fine shift (≥1 px of averaged movement) still moves it, also while dragging, and
  what is left of it is applied before the release. The jitter on server-side interpolated paths during real movement is unchanged. The tap/hold threshold
  now measures distance from where the finger went down, not the noisy path length.
- **URLs are http(s) only at every entry point:** besides the tool layer, the keepalive core refuses a non-web URL
  in `set()`, and a visit refuses one found in a hand-edited `keepalive.json` before opening the profile.

## 0.4.0 — keepalive

### Added

- **Keepalive for persistent profiles** (`keepalive_set` / `keepalive_list` / `keepalive_remove`, per tenant): a
  scheduler inside the service visits a profile every `every_hours` (default 12, min 1) ± `jitter_min` (default 30),
  with the engine and headful/headless mode the profile was last used with, loads one URL, moves the mouse along
  interpolated paths and scrolls for 20–60 s (no clicks, typing or navigation), checks `logged_in_check`
  (`text` / `selector` / `url_not_contains`) and closes the profile. Results (time, ok / logged_out / bot_check /
  error, duration; last 10) and schedules persist in `BROWSER_DATA/keepalive.json`. One visit at a time, a few
  minutes apart; skipped while an agent has the profile open, postponed at the session limit, taken over at once by
  an agent that opens the profile. `KEEPALIVE=0` pauses the scheduler.
- **MCPL push events** (first one): `push/event` with feature set `bosun.handoff`, tags `bosun:needs-human`,
  `bosun:source=keepalive`, `bosun:reason=…`, `bosun:profile=…`, when a kept-alive profile is logged out or at a bot
  check. The manifest is in `capabilities.experimental.mcpl`; pushes go only to connections whose client asked for
  MCPL and whose host granted `pushEvents` via a `featureSets/update` Request (a notification can only narrow it).
  Up to 20 undelivered events per tenant wait for the next such connection. `mcpl/manifest` returns the manifest.
- Profiles record the engine and mode they were last opened with (`bosun-profile.json`).
- Visit failures are stored as fixed categories (`navigation failed (net::ERR_…)`, `activity failed`, …), never
  as browser error text. A failed save of `keepalive.json` is logged and retried; the event is raised regardless.

### Fixed

- Opening a persistent profile right after its session was closed — in particular when the closing was triggered by
  a dropped connection, idle timeout or crash, whose browser is still shutting down — failed with "profile … is
  already open in another session". The open now waits for that close to finish (bounded by the close deadline).


## 0.3.0 — live view on phones

From testing the handoff on an iPhone (Safari and Telegram's in-app browser, plain http over a mesh VPN).

### Changed behaviour

- **The live-view link can be reopened.** It used to be claimed by the first browser tab for good (viewer key in
  `sessionStorage`), so closing Telegram's in-app browser and tapping the link again showed "closed". Now the link
  admits **one viewer at a time** until Done, Give up, expiry or cancel: a second viewer is refused (WebSocket close
  `4409`, and the page waits and retries) while the first is connected, and may take over once the first has been
  silent for more than 5 s (it is pinged every 2 s). There is no per-tab viewer key any more (a duplicated tab
  would copy it): a reconnecting tab waits like anyone else. A finished handoff's link answers 404.

### Added

- **First frame at once:** the last frame is cached per handoff and sent to a (re)connecting viewer before the stream
  starts; a page that doesn't repaint is re-captured at least every 2 s (`Page.captureScreenshot` /
  `page.screenshot`), so the screen is never black.
- **Paste bar:** a masked text field (eye button to show it) with **Insert** (or Enter). The text is inserted into the
  page's focused field (`insertText`) and the field is cleared and masked again; with a clipboard API (https or
  localhost) the empty field's button reads **Paste** and inserts the clipboard directly. Desktop ⌘V/Ctrl+V on the
  live view also inserts. Pasted text is never logged and never reaches the agent; the service drops it once
  dispatched.
- **Trackpad mode** (default on touch devices; toggle **Tap | Trackpad**): a cursor drawn over the stream; one finger
  moves it (relative, accelerated), tap clicks at the cursor, two fingers scroll, hold then drag presses the button
  (sliders, drag-to-verify). The service turns each move into a human-looking path (eased steps of ~8 px on a slight
  curve with sub-pixel jitter) instead of jumping. Tap mode behaves as before (scroll now happens at the finger).
  A desktop mouse sends real hover moves and press/release (drag works there too).
- **Bot-check loop detection:** if a page that looks like a bot check keeps reloading (more than 5 navigations to the
  same URL within 30 s) or page tools on it keep failing with "Execution context was destroyed" (3 within 30 s),
  page tools — also ones that failed for another reason, e.g. a `wait_for` timeout — return
  `bot check keeps reloading (likely IP reputation); try engine chromium + request_human, or another network`. The
  history is reset when a handoff ends.
- **Mobile layout:** one-line status bar that never covers the page, the stream fitted between the bars, every
  control (Done, Give up, Keys, paste bar, Tap/Trackpad) in a bottom bar within thumb reach (down to 320 px wide), 44 px targets,
  `viewport-fit=cover` with safe-area insets, `100dvh` so Safari's toolbar doesn't hide the controls, a key strip
  (Tab, Enter, ⌫, Esc, arrows) behind **Keys**. Screenshots in [docs/liveview/](docs/liveview/).
- `scripts/liveview-shots.mjs` regenerates those screenshots.

### Live-view protocol (viewer → service)

`move {x,y}`, `down {x,y}`, `up {x,y}` and `wheel {x,y,dx?,dy}` join `click`, `text`, `key`, `done`, `giveup`.
Consecutive queued moves collapse into the latest, queued scrolling at one point adds up, and a release is never
dropped from a full queue (repeated releases collapse into one). A drag cut off by teardown is released where the
pointer is. Snapshots and the initial cursor use the measured CSS viewport where the page has no fixed one (patchright). The service sends `{cursor:{x,y}}` so a new viewer starts where the pointer is.

## 0.2.0 — engines

### Added

- **Engines:** `ENGINE` (default `chromium`) and an optional `engine` parameter on `session_open`:
  `patchright` (Chromium fork without the CDP/automation leaks; persistent context per session, its recommended
  settings) and `camoufox` (anti-detect Firefox; camoufox-js `launchOptions()` driven by our Playwright 1.64, one
  browser per session). Both are `optionalDependencies` (`npm ci --omit=optional` skips them). `session_open` and
  `sessions` report the engine.
- Live view for non-CDP engines: frames from Playwright's `page.screencast`, input via `page.mouse`/`page.keyboard`.
- `npm run test:engines` runs the suite once per installed engine; `npm run measure:engines` re-runs the
  bot-detection/RAM measurements in [docs/ENGINES.md](docs/ENGINES.md).
- `CAMOUFOX_OS` (fingerprint OS, default: the host's).

### Changed

- The startup refuses to run if the default `ENGINE` (package and browser binary) is not installed, with the install
  command. Requesting a missing engine on `session_open` is an error; nothing falls back to another engine silently.
- Persistent profiles record their engine family (`bosun-profile.json`); existing profiles count as Chromium. A failed
  open doesn't claim a fresh profile.
- The password tracker no longer patches `Element.prototype.attachShadow` (detectable); it follows open and
  declarative shadow roots with MutationObservers instead. It runs in the world Bosun scans in: an init script on
  Chromium and Camoufox, installed after every frame navigation on patchright (whose init scripts are page-visible).
  Bosun additionally notes password inputs when a handoff starts and every 500 ms during it.
- A session close that hangs is escalated: Bosun kills the browser processes on the session's directory and frees the
  slot (and deletes the temp profile) only once they are gone. Stale temp profiles are removed at startup.
- Live view: a handoff resolves only after a viewer's stream startup has settled; a reconnecting viewer waits until
  every earlier viewer has drained and stopped; compound Playwright inputs (move + press) re-check revocation between
  steps.

## 0.0.2 — review fixes (Codex round 1)

Fixes from the first security/correctness review (B01–B26). Tool names and parameters are unchanged except where
noted under **Changed behaviour**.

### Changed behaviour

- **Sessions are owned by the connection that opened them.** Other connections no longer see them in `sessions` and
  get `no session <id>` when they try to use or close them. Sessions are closed when their connection disconnects
  (previously they stayed open, shared by everyone, until closed or restart) and after `IDLE_TIMEOUT_SEC` (900) idle.
- **Persistent profiles moved to `profiles/<tenant>/<name>`.** Tenant `default` is used for stdio and `BROWSER_TOKEN`.
  To keep an existing profile: `mv data/profiles/<name> data/profiles/default/<name>`. A profile can be open in one
  session at a time (`profile … is already open`).
- **WebSocket auth is mandatory.** The service refuses to start on a non-loopback `WS_HOST` without
  `BROWSER_TOKEN`/`BROWSER_TOKENS`; on loopback an open listener needs `ALLOW_NO_TOKEN=1`. Tokens must be at least
  16 characters. Browser `Origin`s are refused unless listed in `WS_ALLOWED_ORIGINS`. `Authorization: Bearer` is
  preferred; `?token=` still works.
- **`navigate` accepts only http/https** (was: any URL syntax, incl. `file:` and `javascript:`).
- **Handoff blinding covers every page tool** (`select`, `press`, `back`, `wait_for` were not blocked), and
  `sessions` / `handoff_wait` (`still_waiting`) no longer return URL/title during a handoff. `sessions` shows
  `handoff: "active"` instead of `url` for such sessions.
- **`handoff_wait` default timeout is 50 s** (was 300 s, beyond the SDK's 60 s request timeout).
  `request_human` with `wait=true` now waits at most 50 s and may return `still_waiting` with the link.
- **Live-view links are claimed by the first WebSocket viewer**; afterwards only that viewer (by key) can connect,
  one socket at a time.
- **Live view binds `LIVE_HOST`, default `127.0.0.1`** (was `0.0.0.0`). Set it to your VPN address (or `0.0.0.0`).
- **Screenshots are no longer written to disk by default.** `SAVE_SHOTS=1` keeps them (per session, 0600, at most
  `SHOTS_PER_SESSION`, deleted on close). The text part of the result is then the path, otherwise a note.
- **Argument bounds:** `read.maxChars` 1–200000, `wait_for.timeoutMs` ≤ 60000, `request_human.reason` 1–300 chars,
  `handoff_wait.timeoutSec` 1–1800, length limits on selectors/text/values. `read` in a11y mode refuses pages over
  `MAX_DOM_NODES` without a `selector`; full-page screenshots are cut at 8000 px.
- Configuration is validated (`MAX_SESSIONS=abc` used to disable the cap); bad values stop startup.

### Fixed

- B01 cross-connection access to sessions and profiles → per-connection ownership, per-tenant profile directories.
- B02 / B26 unauthenticated network listener, non-constant-time compare → mandatory token, auth in the HTTP upgrade
  before any WebSocket/MCP server exists, SHA-256 digests compared with `crypto.timingSafeEqual`.
- B03 scheme policy on `navigate`.
- B04 / B05 handoff blinding gaps and in-flight races → one per-session operation queue for all page tools;
  `request_human` queues behind running work; results of operations overtaken by a handoff are discarded.
- B06 password masking by label → detection by DOM type/autocomplete/name/label in all frames, value-based masking
  in `read`, masked screenshots, credential fields cleared after an unsuccessful handoff.
- B07 / B08 / B19 reusable link, expiry/attach race, interleaved input → claim on first socket + viewer key, single
  viewer, attach re-checks state after every await, validated input dispatched through one FIFO that finish revokes.
- B09 / B10 crash on malformed upgrade URL or socket errors → guarded upgrade handlers, error listeners everywhere,
  connection failures isolated to the connection.
- B11 session cap race and duplicate browser launches → synchronous reservation, single-flight launch promise.
- B12 unbounded resources → `maxPayload` (1 MiB MCP, 16 KiB live view), connection and in-flight caps, heartbeats,
  screencast frames acked after send and dropped above 1 MiB buffered, input queue bounded.
- B13 / B14 / B15 / B16 / B17 lifecycle → one idempotent disposal path (close, crash, page close, idle, disconnect,
  shutdown) that cancels the handoff and releases capacity; browser relaunch after a crash; partial opens cleaned up;
  shutdown stops admission, is idempotent and deadline-bounded.
- B18 handoff wait timers and stale-handoff clearing.
- B21 screenshot retention.
- B22 examples no longer print the live-view link or page content; the link goes to a private 0600 temp file.
- B23 WebSocket transport `send` rejects on a closed socket and settles from the write callback.
- B24 `npm test` (node:test): config/auth, service, handoff and live-view race suites against a local page server.
- B25 `package-lock.json` committed (`npm ci` works); README corrected.

### Round 2 (second Codex review, R01–R09)

- R01 MCP connections with more than 64 unanswered requests, or more than 8 MiB of unread output, are disconnected.
- R02 A handoff ends only after the human's in-flight input has returned and the screencast is detached; if that
  hangs (10 s) the session is closed.
- R03 A connection that disconnects while `session_open` is still launching no longer leaves an orphaned session.
- R04 Inputs that are or ever were `type=password` are tracked from document start (init script, incl. open shadow
  roots), so show-password toggles count even before Bosun's first scan.
- R05 `aria-labelledby` resolves inside the input's own shadow tree.
- R06 Masking fails closed: `read`/`screenshot` return an error if a (non-detached) frame can't be inspected, and if
  clearing credential fields after give-up/timeout fails, the session is closed instead of handed back.
- R07 Shutdown also waits for disposals that were already in progress.
- R08 The `read` DOM-size guard counts frames and open shadow roots.
- R09 A screenshot write that finishes after its session closed is deleted and the call fails.
- Calls on a session closed by Bosun (idle, crash, cleanup failure) say why: `no session <id> (closed: <reason>)`.

## 0.0.1

M0 prototype.
