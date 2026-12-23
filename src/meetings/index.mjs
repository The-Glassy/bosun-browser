// Meetings (PoC): Bosun joins a video meeting as a notetaker (a guest, or with a signed-in profile), can announce it in chat, records the
// meeting's audio to a file and leaves again. With live_transcript the audio is also transcribed as it is spoken
// (transcript.mjs, ElevenLabs realtime), under the same consent as the recording: it starts and stops with it. The agent
// can speak into the call (speech.mjs: text to speech, or an uploaded file, played into the browser's microphone),
// unmute and mute, and raise a hand; when to do any of that is the agent's call, never Bosun's. Consent: the chat is told before recording starts (announce: everyone, else the host where the host allows
// chat with the host only; or the host only or nobody, as configured for the installation, tenant or call), every chat message reaches the agent
// as an event. With opt-out detection on, a clear request not to be recorded (any of five languages, see optout.mjs)
// stops the recording and deletes it at once, whatever the announcement mode.
//
// A meeting runs in a session of its own (owner meeting:<id>, so it outlives the agent's connection), in a browser
// process of its own whose audio goes to a private PulseAudio server (audio.mjs). Platforms (platforms/*.mjs) hold
// everything site-specific: Google Meet (meet.mjs) and Zoom's web client (zoom.mjs).
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { httpUrl } from '../sessions.mjs';
import { assertAdmission } from '../drain.mjs';
import { readProfileMeta } from '../engines.mjs';
import { TENANT_RE } from '../auth.mjs';
import { matchOptOut, normalize } from './optout.mjs';
import { cleanChatText, cleanSender } from './platforms/common.mjs';
import { meet } from './platforms/meet.mjs';
import { zoom } from './platforms/zoom.mjs';
import { pulseAudio } from './audio.mjs';
import { LiveTranscript, TranscriptUsage } from './transcript.mjs';
import { OpenRouterTranscript, NODE_DEBUG_REFUSED as OPENROUTER_NODE_DEBUG_REFUSED } from './transcript-openrouter.mjs';
import { nodeDebugOn } from '../secrets.mjs';
import { ELEVENLABS_DENIED, ELEVENLABS_FALLBACK, NODE_DEBUG_REFUSED, elevenLabsAllowed } from './elevenlabs.mjs';
import { synthesizeWav, splitSpeech, takeSentences, probeSeconds, audioFormat } from './speech.mjs';
import { SpeechSettings, SETTINGS, PER_CALL, REMOVED, removedSetting, DEFAULTS, MEETING_DEFAULTS } from './settings.mjs';
import { ADDRESSED_TAGS, CHANNEL_PREFIX } from '../events.mjs';
import { aliasKeys, isAddressed } from './addressed.mjs';
import { RecordingLinks } from './recording-links.mjs';
import { SpeakerTimeline, speakerFile } from './speaker-timeline.mjs';
import { validateVideo, videoCapacity, validVideo } from './video.mjs';

const LIVE_TRANSCRIPT_DENIED = `live_transcript is refused: ${ELEVENLABS_DENIED}; join without it`;
const recordingBase = (file) => file.replace(/\.(?:ogg|webm)$/, '');
export const recordingMime = (file) => file.endsWith('.webm') ? 'video/webm' : 'audio/ogg';

export const ID_RE = /^m[0-9a-f]{12}$/;
const ORPHAN_QUIET_MS = 60_000; // a file of an earlier run changed this recently may still be growing
export const PLATFORMS = [meet, zoom];
const POLL_MS = 1000;
const ECHO_MS = 60_000; // after posting, senderless copies of the post are ours however often the panel renders them
const ECHO_LONG = 40; // a senderless exact copy of a post at least this long (normalized) is ours at any time
const JOIN_REPLY_MS = 60_000; // meeting_join answers once the join request is out (or after this)
const MAX_CHAT = 500; // kept per meeting
const MEDIA_ARGS = ['--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
const SELF_SENDERS = /^(?:you|du|sie|ich|me|myself)$/i; // how a chat UI labels our own messages
const MAX_STARTING = 50; // meetings still setting up, across tenants
const SPEECH_TAIL_MS = 400; // the microphone stays on this long after the audio ends (what is still on its way)
const SPEECH_GRACE_MS = 15_000; // playback still going this long after the audio should have ended is cut off
// Muting again after an utterance: how long its end waits for it; a microphone still on then is tried again every
// MUTE_RETRY_MS, MUTE_RETRIES times more.
const MUTE_WAIT_MS = 20_000;
const MUTE_RETRY_MS = 5000;
const MUTE_RETRIES = 6;
const STREAM_IDLE_MS = 300; // an utterance from the channel waits this long after its audio for more text
const SPEAKER_POLL_MS = 500; // who the page shows as speaking is read this often (the page logs changes every 200 ms)
const SPEAKER_LOG_MS = 600_000; // and kept this long
const PREPARED_MS = 60_000; // a sentence synthesized ahead from chunks is kept this long for its publish
const PREPARED_MAX = 20; // and this many at most per meeting (synthesized or still synthesizing)
const PREPARE_SENTENCE_MAX = 400; // a longer sentence is not synthesized ahead (its publish synthesizes it)
const PUBLISH_MAX = 2000; // characters in one publish to the channel (as meeting_speak's text)
const CHANNEL_BACKLOG = 6000; // characters from the channel waiting to be synthesized, at most
const CHANNEL_AHEAD_S = 120; // and seconds of its audio written but not played yet
const CHUNK_BUF_MAX = 2000; // characters of an open chunk sentence kept
const ACK_CACHE = 64; // acknowledgement clips kept (per voice and phrase)
const ACK_RETRY_MS = 60_000; // a clip that could not be synthesized is tried again after this
const TURN_END = /[.!?…]["'”»)]*$/u; // a final ending like this ends someone's turn
const TURN_QUESTION = /\?["'”»)]*$/u;
const TRAILING_OFF = /(?:…|\.\.\.)["'”»)]*$/u;
// A final ending in one of these words ends no sentence, whatever its full stop ("... and.", "... що."): held turn_hold_ms.
const TRAILING_WORD = /(?:^|[\s,])(?:and|or|but|so|because|the|a|an|to|of|for|with|that|if|when|then|i|і|й|та|а|але|що|бо|чи|и|но|что|или|und|oder|aber|weil|dass|der|die|das|ale|že|lebo|alebo|aj)\s*[.!]*["'”»)]*$/iu;
const TURN_PARTIAL_WAIT_MS = 2500; // new speech in a held turn (partials) whose final doesn't come: the turn goes this long after the pause (vad_silence_s)
const TURN_MAX_MS = 30_000; // a turn held this long since its first final goes at the next final, however much more comes
const STALE_HEARD_MS = 5000; // speech heard this long ago that never became a turn (Scribe committed nothing) supersedes nothing
const SAID_ECHO_MS = 8000; // what Bosun said counts as its own voice coming back this long after it ended
const ECHO_SHARE = 0.6; // text that is at least this share words Bosun is saying (or just said) is its own voice
const LABEL_FRESH_MS = 120_000; // speaker labels count as working this long after the page last named someone
// Words that never count towards barge_in_min_words (someone agreeing while Bosun speaks is no interruption).
const BACKCHANNEL = new Set(['mhm', 'mhmm', 'mm', 'hm', 'hmm', 'uh', 'huh', 'um', 'yeah', 'yes', 'yep', 'ok', 'okay', 'right', 'sure', 'ага', 'угу', 'так', 'да', 'ну', 'ja', 'jo', 'genau', 'áno', 'hej']);
const words = (text) => normalize(text || '').split(' ').filter(Boolean);
const differentSpeaker = (a, b) => a && b && a !== b;
const turnMessageId = (m, seq) => `${m.id}:${seq}`;
const SPEC_MATCH_MS = 10_000; // a publish this long after its speculative stream's last chunk or complete is matched by its text
const SPEC_STREAMS = 8; // speculative streams kept per meeting
const SPEC_EARLY_MAX = 200; // chunks that came ahead of a missing one, kept per stream

// Where `text` goes on after a prefix that says the same words as `prefix` (case, punctuation and spacing aside): the
// index after it (and the space after it), or -1 when text doesn't start with those words. An empty prefix: 0.
export function afterPrefix(text, prefix) {
  const want = normalize(prefix || '');
  if (!want) return 0;
  const t = String(text || '');
  for (const mt of t.matchAll(/\S+/g)) {
    const end = mt.index + mt[0].length, n = normalize(t.slice(0, end));
    if (n === want) return end + (/^\s*/.exec(t.slice(end))[0].length);
    if (n && !want.startsWith(n)) return -1;
  }
  return -1;
}

// state: joining -> waiting -> admitted -> recording -> ended (recording -> admitted when it is stopped early).
const NEXT = {
  joining: ['waiting', 'admitted', 'ended'],
  waiting: ['admitted', 'ended'],
  admitted: ['recording', 'ended'],
  recording: ['admitted', 'ended'],
  ended: [],
};
export function transition(m, to) {
  if (!NEXT[m.state]?.includes(to)) throw new Error(`meeting ${m.id}: ${m.state} -> ${to} is not allowed`);
  m.state = to;
}

const botName = (name) => String(name).replace(/\s*\(.*\)\s*$/, '').trim() || 'Bosun';
// The built-in notice is in English and German and can include the configured owner.
export function announcement(owner, { live = false, video = false, optOutDetection = true } = {}) {
  const notetakerEn = owner ? `${owner}'s AI notetaker` : 'An AI notetaker';
  const notetakerDe = owner ? `Der KI-Notizassistent von ${owner}` : 'Ein KI-Notizassistent';
  const captureEn = video ? 'audio and video of this meeting page' : 'the audio of this call';
  const captureDe = video ? 'Ton und Video dieser Meeting-Seite' : 'den Ton dieses Anrufs';
  const liveEn = live ? ' and transcribing the audio live' : '';
  const liveDe = live ? ' und transkribiert den Ton live' : '';
  const stoppedEn = live ? 'the recording and live transcription stop, and the recording and transcript are deleted' : 'the recording stops and is deleted';
  const stoppedDe = live ? 'Dann werden Aufnahme und Live-Transkription gestoppt und Aufnahme und Transkript gelöscht.' : 'Dann wird die Aufnahme gestoppt und gelöscht.';
  const objectionEn = optOutDetection ? `say so here in chat (e.g. 'please don't record') and ${stoppedEn}.` : 'tell the meeting organizer.';
  const objectionDe = optOutDetection ? `schreibt es einfach hier in den Chat (z. B. „bitte nicht aufnehmen“). ${stoppedDe}` : 'sagt der Meeting-Leitung Bescheid.';
  return [
    `${notetakerEn} is recording ${captureEn} for notes${liveEn}. If you'd rather not be recorded, ${objectionEn}`,
    `${notetakerDe} zeichnet ${captureDe} für Notizen auf${liveDe}. Wenn ihr nicht aufgenommen werden wollt, ${objectionDe}`,
  ];
}
export const CONFIRM_DELETED = 'Recording stopped and deleted. / Aufnahme gestoppt und gelöscht.';
export const CONFIRM_DELETED_LIVE = 'Recording and live transcript stopped and deleted. / Aufnahme und Live-Transkript gestoppt und gelöscht.';
// Google turned the guest away before anyone could admit it ("You can't join this video call").
export const REFUSED_BY_GOOGLE = "Google refused to let this guest join (\"You can't join this video call\") before anyone could admit it. " +
  'Google often does this for automated guests, especially from datacenter IPs. Join with a Bosun profile that is signed in to a ' +
  'Google account (meeting_join with profile), or run Bosun from a residential IP.';

// How a join that didn't get in ends: lobby/state outcome -> [reason, error]. Platforms may word the error.
function outcome(m, s) {
  const say = m.platform.messages || {};
  switch (s) {
    case 'denied': return ['denied', 'the request to join was denied'];
    case 'refused': return [m.platform.refusedReason || 'refused_by_google', say.refused || REFUSED_BY_GOOGLE];
    case 'ended': return ['meeting-ended', 'the meeting has ended'];
    case 'invalid': return ['invalid-meeting', m.info.error || say.invalid || 'the meeting link is not valid'];
    case 'sign-in': return ['sign-in-required', say.signIn || 'only signed-in users can join this meeting; join with a signed-in profile'];
    case 'captcha': return ['captcha', say.captcha || 'the meeting page asked for a captcha before joining'];
    default: return null;
  }
}

const sleep = (ms, signal) => new Promise((r) => {
  if (signal?.aborted) return r();
  const onAbort = () => { clearTimeout(t); r(); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); r(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});
const oneLine = (e, max = 300) => String(e?.message || e).split('\n')[0].slice(0, max);
// Codes of a failed chat post that say the chat itself didn't work (not who may be written to): kept as chat_error.
const CHAT_BROKEN = ['chat-unavailable', 'not-sent', 'not-confirmed'];
const deferred = () => { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; };

// Recordings older than `days` (by modification time) are deleted, except those still being written.
export function sweepRecordings(dir, days, { now = Date.now(), keep = new Set() } = {}) {
  const removed = [];
  let tenants = [];
  try { tenants = fs.readdirSync(dir); } catch { return removed; }
  for (const t of tenants) {
    let files = [];
    try { files = fs.readdirSync(path.join(dir, t)); } catch { continue; }
    for (const f of files) {
      const p = path.join(dir, t, f);
      // A deletion marker (see Meetings.forget): a file that came back under its name is removed (a recorder that opened
      // it after the unlink), and the marker itself goes once no copy of the recording could be left.
      if (/^m[0-9a-f]{12}\.deleted$/.test(f)) {
        const base = p.replace(/\.deleted$/, '');
        const media = ['ogg', 'webm'].map((ext) => `${base}.${ext}`);
        try {
          if (media.some((file) => keep.has(file))) continue;
          fs.rmSync(`${base}.speakers.json`, { force: true });
          for (const file of media) if (fs.existsSync(file)) { fs.rmSync(file, { force: true }); removed.push(file); }
          if (now - fs.statSync(p).mtimeMs > days * 86_400_000) fs.rmSync(p, { force: true });
        } catch {}
        continue;
      }
      if (/^m[0-9a-f]{12}\.speakers\.json$/.test(f)) {
        const base = p.replace(/\.speakers\.json$/, '');
        const media = ['ogg', 'webm'].map((ext) => `${base}.${ext}`);
        try { if (!media.some((file) => keep.has(file) || fs.existsSync(file))) fs.rmSync(p, { force: true }); } catch {}
        continue;
      }
      if (!/^m[0-9a-f]{12}\.(?:ogg|webm)$/.test(f)) continue;
      const media = ['ogg', 'webm'].map((ext) => `${recordingBase(p)}.${ext}`);
      if (media.some((file) => keep.has(file))) continue;
      try { if (now - fs.statSync(p).mtimeMs > days * 86_400_000) {
        for (const file of media) if (fs.existsSync(file)) { fs.rmSync(file, { force: true }); removed.push(file); }
        fs.rmSync(speakerFile(p), { force: true });
      } } catch {}
    }
  }
  return removed;
}

export class Meetings {
  // audio: {unsupported() -> reason|null, open() -> {browserEnv, args?, record(file), close()}, needsHeadful};
  // platformFor(url) -> platform|null; bus: EventBus (meeting events).
  constructor({ cfg, manager, bus, audio = pulseAudio, platformFor = (url) => PLATFORMS.find((p) => p.matches(url)) || null,
    now = Date.now, pollMs = POLL_MS, aloneMs = DEFAULTS.first_joiner_wait_sec * 1000, aloneLeaveMs = DEFAULTS.alone_leave_sec * 1000, speechGraceMs = SPEECH_GRACE_MS, speakerDrainMs = 2000, diskStat = fs.statfsSync }) {
    Object.assign(this, { cfg, manager, bus, audio, platformFor, now, pollMs, speechGraceMs, speakerDrainMs, diskStat });
    this.dir = path.join(cfg.dataDir, 'recordings');
    this.active = new Map(); // id -> meeting
    this.admissions = new Set(); // join requests that passed admission and are running preflight
    this.starting = new Set(); // meetings still acquiring or releasing startup resources
    this.dryRuns = new Set(); // dry runs in progress: {tenant, session} (capacity)
    this.ended = new Map(); // id -> meeting (bounded), for status and chat after the end
    this.stopped = false;
    // Live transcript minutes per tenant and day (LIVE_TRANSCRIPT_DAILY_MIN).
    this.usage = new TranscriptUsage({ file: path.join(cfg.dataDir, 'live-transcript-usage.json'), tz: cfg.tz, capMin: cfg.liveTranscriptDailyMin ?? 180, now });
    // Speech settings per tenant (speech_settings_get/set): what a call leaves out.
    this.settings = new SpeechSettings(cfg, {
      ...DEFAULTS, alone_leave_sec: aloneLeaveMs / 1000, first_joiner_wait_sec: aloneMs / 1000,
    });
    this.ackCache = new Map(); // acknowledgement clips: JSON [tts, phrase] -> {text, clip, error, failedAt}
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.links = new RecordingLinks({ cfg, resolve: (tenant, id, kind) => {
      const recording = this.recordingFile(tenant, id), file = recording.file;
      if (kind === 'video') {
        const video = recording.video;
        if (!video) throw new Error(`no video for meeting ${id}`);
        return video.file;
      }
      return kind === 'speakers' ? speakerFile(file) : file;
    } });
    this.sweep();
    this.sweeper = setInterval(() => this.sweep(), 3_600_000);
    this.sweeper.unref();
  }

  sweep() {
    this.links.sweep();
    const keep = new Set([...this.active.values()].filter((m) => m.rec || m.stopping || m.videoRec || m.videoStopping).flatMap((m) => [m.file, m.videoFile]));
    const removed = sweepRecordings(this.dir, this.cfg.recordingRetentionDays, { now: this.now(), keep });
    // A URL out for a recording the retention just deleted is dead too, and so is a transfer of it under way.
    for (const p of removed) this.links.revoke(path.basename(path.dirname(p)), path.basename(recordingBase(p)));
    return removed;
  }

  file(tenant, id) { return path.join(this.dir, tenant, `${id}.ogg`); }
  videoFile(tenant, id) { return path.join(this.dir, tenant, `${id}.webm`); }

  videoCapacity() {
    videoCapacity(this.dir, this.cfg, [...this.active.values()].filter((m) => m.videoReserved).length, this.diskStat);
  }

  // Deletes a recording for good. The marker is written first and stays (RECORDING_RETENTION_DAYS): a recorder that
  // opens its file only after the unlink, or a crash before it is stopped, cannot bring the recording back, because
  // recordingFile refuses a marked id and the sweep removes what reappeared under it.
  // A marker that cannot be written (a full disk: video fills it) does not keep the files: they are removed all the
  // same, and the failure is thrown afterwards.
  forget(tenant, id) {
    const f = this.file(tenant, id);
    let failed = null;
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${recordingBase(f)}.deleted`, '', { mode: 0o600 });
    } catch (e) { failed = e; }
    for (const ext of ['ogg', 'webm']) fs.rmSync(`${recordingBase(f)}.${ext}`, { force: true });
    fs.rmSync(speakerFile(f), { force: true });
    const m = this.active.get(id) || this.ended.get(id);
    if (m?.tenant === tenant) { m.speakerTimeline = null; m.speakerTimelineCount = 0; }
    if (failed) throw failed;
  }

  emit(m, kind, data) {
    Promise.resolve().then(() => this.bus?.meeting(kind, { tenant: m.tenant, meeting_id: m.id, platform: m.platform.name, ...data })).catch(() => {});
  }

  get(tenant, id) {
    const m = (ID_RE.test(String(id)) && (this.active.get(id) || this.ended.get(id))) || null;
    if (!m || m.tenant !== tenant) throw new Error(`no meeting ${id}`);
    return m;
  }

  // Validation shared by join and inspect: the platform, a signed-in profile (an existing Bosun profile, logged in to
  // Google or Zoom with session_open + request_human first, opened with the engine it was last used with unless one is
  // given), the engine, the audio backend.
  async check(tenant, { url, profile, engine }) {
    if (this.stopped || this.manager.closing) throw new Error('service is shutting down');
    url = httpUrl(url);
    const platform = this.platformFor(url);
    if (!platform) throw new Error('only Google Meet (https://meet.google.com/abc-defg-hij) and Zoom (https://zoom.us/j/<id>?pwd=…) links are supported for now');
    let meta = null;
    if (profile) {
      if (!TENANT_RE.test(profile)) throw new Error('invalid profile name');
      const dir = path.join(this.cfg.dataDir, 'profiles', tenant, profile);
      if (!fs.existsSync(dir)) throw new Error(`no profile ${profile}: open it with session_open({profile}), sign in to Google (request_human), close it, then join with it`);
      meta = readProfileMeta(dir);
      if (meta?.family === 'firefox') throw new Error(`profile ${profile} is a Firefox (camoufox) profile; meetings need a Chromium profile`);
    }
    const eng = engine || meta?.engine || (this.manager.engines.get(this.cfg.engine).family === 'chromium' ? this.cfg.engine : 'chromium');
    if (this.manager.engines.get(eng).family !== 'chromium') throw new Error(`meetings need a Chromium engine (chromium or patchright); ${eng} is not supported for meetings`);
    const why = await this.audio.unsupported();
    if (why) throw new Error(why);
    if (this.audio.needsHeadful && this.cfg.headless) throw new Error('meetings need a headful browser (headless Chromium plays no audio): run the service without HEADLESS=1, under Xvfb');
    return { url, platform, eng };
  }

  // Capacity, synchronously: a meeting still setting up (audio server, browser launch) has no session yet but will
  // need one, so it counts. No audio server starts for a meeting that could not get a session.
  // The live transcript backend for this tenant: the installation's (LIVE_TRANSCRIPT_BACKEND or the key that is set),
  // or OpenRouter when that is ElevenLabs and the tenant has no access to the installation ElevenLabs key; null: none.
  liveBackend(tenant) {
    const backend = this.cfg.liveTranscriptBackend;
    if (backend === 'elevenlabs' && elevenLabsAllowed(this.cfg, tenant)) return backend;
    // Also null where this process holds no OpenRouter key (a sandboxed worker that was not handed one).
    return backend && this.cfg.openrouter ? 'openrouter' : null;
  }

  capacity(tenant) {
    // Dry runs that have not got their session yet count like meetings still setting up.
    const starting = [...this.active.values(), ...this.dryRuns].filter((x) => !x.session && !x.finishing && !x.handedOver);
    if (this.manager.used + starting.length >= this.cfg.maxSessions || starting.length >= MAX_STARTING) throw new Error(`session limit ${this.cfg.maxSessions} reached; close one`);
    const tUse = (this.manager.tenantUse.get(tenant) || 0) + starting.filter((x) => x.tenant === tenant).length;
    if (tUse >= this.cfg.maxSessionsPerTenant) throw new Error(`session limit ${this.cfg.maxSessionsPerTenant} for this tenant reached; close one`);
  }

  activeCount() {
    let count = this.admissions.size + this.active.size + this.dryRuns.size;
    for (const m of this.starting) if (!this.active.has(m.id)) count++;
    return count;
  }

  async admit(start) {
    const request = {};
    const registered = () => this.admissions.delete(request);
    try {
      await assertAdmission(this.cfg, () => this.admissions.add(request));
      return await start(registered);
    } finally { registered(); }
  }

  // dry_run: loads the meeting page exactly as a join would (same profile, engine, devices and language) and reports
  // what Bosun sees there (platform.inspect): the lobby kind, the button it would click, microphone and camera,
  // and whether a challenge is shown. Meet can admit the profile on load. The session is closed right after.
  inspect(tenant, options) { return this.admit((registered) => this.inspectAccepted(tenant, options, registered)); }

  async inspectAccepted(tenant, { url, profile, engine, liveTranscript }, registered) {
    if (liveTranscript && !elevenLabsAllowed(this.cfg, tenant) && !this.liveBackend(tenant)) throw new Error(LIVE_TRANSCRIPT_DENIED);
    const checked = await this.check(tenant, { url, profile, engine });
    const { platform, eng } = checked;
    url = checked.url;
    this.capacity(tenant);
    // Reserved before anything is awaited, so concurrent dry runs can't overshoot the caps; released below.
    const slot = { tenant, session: null, finishing: false, handedOver: false, task: null, rig: null };
    this.dryRuns.add(slot);
    registered();
    const owner = `meeting-dry-run:${crypto.randomBytes(4).toString('hex')}`;
    let rig = null, session = null;
    const task = (async () => {
      rig = slot.rig = await this.audio.open();
      if (this.stopped) throw new Error('service is shutting down');
      // The session manager reserves its own slot synchronously in open(), unless the profile is still busy (a
      // keepalive visit, a closing session): then this slot keeps counting until the session is there.
      const busy = profile && this.manager.profilesInUse.has(`${tenant}/${profile}`);
      const opening = this.manager.open({ owner, tenant, profile: profile || undefined, engine: eng, locale: platform.locale, kind: 'meeting',
        media: { args: [...MEDIA_ARGS, ...(rig.args || [])], env: rig.browserEnv } });
      slot.handedOver = !busy;
      session = slot.session = await opening;
      const target = platform.joinUrl ? platform.joinUrl(url) : url;
      for (const origin of new Set([new URL(url).origin, new URL(target).origin, ...(platform.origins ? platform.origins(url) : [])])) {
        await session.ctx.grantPermissions(['microphone', 'camera'], { origin }).catch(() => {});
      }
      if (platform.prepare) await platform.prepare(session.ctx);
      const r = await this.manager.run(owner, session.id, async (s) => {
        await s.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        const seen = await platform.inspect(s.page, { profile });
        const u = new URL(s.page.url());
        return { ...seen, page: `${u.origin}${u.pathname}`, title: await s.page.title().catch(() => '') };
      });
      const note = platform.name === 'meet' && r.state === 'admitted'
        ? 'Meet admitted the profile on load. Bosun verified microphone and camera were off and closed the session.'
        : 'nothing was joined or clicked except the page\'s own tips and device questions';
      return { dry_run: true, platform: platform.name, ...(profile ? { profile } : {}), engine: eng, ...r, note };
    })();
    // The slot stays tracked until its cleanup is done, so shutdown can wait for it.
    slot.task = task.finally(async () => {
      slot.finishing = true;
      if (session) await this.manager.dispose(session, 'meeting-dry-run').catch(() => {});
      await (slot.closing ??= rig?.close())?.catch(() => {});
      this.dryRuns.delete(slot);
    });
    return slot.task;
  }

  // Starts joining; resolves once the join request is out (state waiting or admitted), or rejects with the reason the
  // meeting could not be joined (denied, not a meeting page, no audio, ...).
  join(tenant, options) { return this.admit((registered) => this.joinAccepted(tenant, options, registered)); }

  async joinAccepted(tenant, { url, name, announceText, announce, ownerName, maxWaitAdmitMin = 10, profile, engine, optOutDetection, leaveOnOptOut = true, aloneLeaveSec, firstJoinerWaitSec,
    liveTranscript = false, transcriptPartials = true, vadSilenceS, recordVideo = false, videoFps = 2, settings: perCall = {} }, registered) {
    validateVideo(recordVideo, videoFps);
    // Speech settings for this meeting only (PER_CALL), over the tenant's.
    const overrides = {};
    for (const [k, v] of Object.entries(perCall || {})) {
      if (v !== undefined && Object.hasOwn(REMOVED, k)) throw new Error(removedSetting(k));
      if (v === undefined || v === null) continue;
      if (!PER_CALL.includes(k)) throw new Error(`${k} cannot be set per meeting`);
      const err = SETTINGS[k](v);
      if (err) throw new Error(err);
      overrides[k] = v;
    }
    if (vadSilenceS !== undefined && SETTINGS.vad_silence_s(vadSilenceS)) throw new Error(SETTINGS.vad_silence_s(vadSilenceS));
    const defaults = this.settings.effective(tenant);
    const call = {
      bot_name: name || undefined, announce, announce_text: announceText, owner_name: ownerName,
      optout_detection: optOutDetection, alone_leave_sec: aloneLeaveSec, first_joiner_wait_sec: firstJoinerWaitSec,
    };
    const meetingSettings = {};
    for (const key of Object.keys(MEETING_DEFAULTS)) {
      const value = call[key];
      if (value != null) {
        const error = SETTINGS[key](value);
        if (error) throw new Error(error);
        meetingSettings[key] = { value, source: 'call' };
      } else {
        meetingSettings[key] = { value: defaults.values[key], source: defaults.from[key] };
      }
    }
    const announceMode = meetingSettings.announce.value;
    const optOutMode = meetingSettings.optout_detection.value ? 'on' : 'off';
    const notice = meetingSettings.announce_text.value;
    meetingSettings.announce_text.value = notice ? [notice] : announcement(
      meetingSettings.owner_name.value, { live: liveTranscript, video: recordVideo, optOutDetection: optOutMode === 'on' },
    );
    vadSilenceS ??= defaults.values.vad_silence_s;
    let liveBackend = null;
    if (liveTranscript) {
      liveBackend = this.liveBackend(tenant);
      if (!liveBackend && !elevenLabsAllowed(this.cfg, tenant)) throw new Error(LIVE_TRANSCRIPT_DENIED);
      if (!liveBackend) throw new Error('live_transcript needs ElevenLabs or OpenRouter (neither ELEVENLABS_API_KEY nor OPENROUTER_API_KEY is set on this Bosun); join without it');
      if (nodeDebugOn()) throw new Error(`live_transcript is refused: ${liveBackend === 'openrouter' ? OPENROUTER_NODE_DEBUG_REFUSED : NODE_DEBUG_REFUSED}`);
      if (this.usage.left(tenant) <= 0) throw new Error(`the daily live transcript limit (${this.usage.capSec / 60} min) is used up for today; join without live_transcript`);
    }
    const checked = await this.check(tenant, { url, profile, engine });
    const { platform, eng } = checked;
    url = checked.url;
    if (recordVideo) {
      const why = await this.audio.videoUnsupported?.();
      if (why) throw new Error(why);
      this.videoCapacity();
    }
    this.capacity(tenant);
    const id = `m${crypto.randomBytes(6).toString('hex')}`;
    const m = {
      id, tenant, url, name: meetingSettings.bot_name.value, platform, profile: profile || null, engine: eng, owner: `meeting:${id}`, optOutMode, leaveOnOptOut,
      recordVideo, videoFps, videoReserved: recordVideo,
      aloneLeaveSec: meetingSettings.alone_leave_sec.value, firstJoinerWaitSec: meetingSettings.first_joiner_wait_sec.value, othersSeen: false,
      meetingSettings, announce: meetingSettings.announce_text.value,
      live: liveTranscript, liveBackend, partials: transcriptPartials, vadSilenceS, transcript: null, speech: null, speechSeq: 0,
      announceMode, announced: { sent_to: null, failures: [] }, chatTo: announceMode === 'host' ? 'host' : 'everyone', chatError: null,
      maxWaitMs: maxWaitAdmitMin * 60_000, state: 'joining', reason: null, error: null,
      createdAt: this.now(), admittedAt: null, endedAt: null, rig: null, session: null, rec: null, stopping: null, recMs: 0, file: null, deleted: false,
      info: {}, noRecord: false, chat: [], chatSeq: 0, chatTexts: new Map(), pendingOwn: [], echoes: new Map(), participants: null, aloneSince: null, optedOut: null, chatKey: `__b${crypto.randomBytes(8).toString('hex')}`,
      ac: new AbortController(), joined: deferred(), announceDone: deferred(), finishing: null,
      // Speaking from the meeting's MCPL channel, acknowledgements, who the page shows as speaking.
      channelId: null, channelOpen: false, channelQueue: Promise.resolve(), channelGen: 0, channelBacklog: 0, channelSaid: [], chunkStreams: new Map(), prepared: new Map(),
      channelMsgs: 0, speechFollows: 0, consentGen: 0,
      ackTimer: null, ackPlaying: null, lastAck: 0, lastAckText: null, acks: 0, lastSpokeAt: 0, partialSentAt: 0,
      speakerTimeline: null, speakerTimelineCount: 0, speakerDrain: null, timelineSaving: null,
      speakerKey: `__s${crypto.randomBytes(8).toString('hex')}`, speakerLog: [], speakerTimer: null, speakersSeen: false, lastNamedAt: 0,
      // Turns: finals held for more of the same turn (turn_hold_ms), speech heard since the last turn went to the agent,
      // the open segment's text (what a barge-in counts from), what Bosun said lately (its own voice coming back).
      hold: null, lastHumanAt: 0, heardSeq: 0, lastFinalSeq: 0, lastTurnSeq: 0, partialNow: null, saidRecent: [], bargeIns: 0, interrupts: 0,
      // The latest delivered revision, the newest turn the agent answered, and turns reopened.
      lastTurn: null, answeredSeq: 0, extendedSeqs: new Set(), turnsExtended: 0, publishesDropped: 0,
      // Speech settings for this meeting only (meeting_join), speculative streams (speculative_speech).
      overrides, specStreams: new Map(), specSpoken: 0, specCancelled: 0,
    };
    this.active.set(id, m);
    registered();
    m.task = this.run(m).catch((e) => this.finish(m, 'error', e));
    const ac = new AbortController();
    await Promise.race([m.joined.p, sleep(JOIN_REPLY_MS, ac.signal)]);
    ac.abort();
    if (m.state === 'ended' && !m.admittedAt) throw new Error(m.error || `could not join (${m.reason})`);
    return this.view(m);
  }

  // One page operation at a time, through the session's queue (also keeps the session from idling out).
  page(m, fn) { return this.manager.run(m.owner, m.session.id, (s) => fn(s.page)); }

  async run(m) {
    const { platform } = m;
    const signal = m.ac.signal;
    // Leave can complete while these resources are still being acquired. Count
    // the late cleanup until the startup task has released them.
    this.starting.add(m);
    try {
      const rig = m.rig = await this.audio.open();
      if (m.finishing) { await rig.close().catch(() => {}); return; }
      m.session = await this.manager.open({
        owner: m.owner, tenant: m.tenant, profile: m.profile || undefined, engine: m.engine, locale: platform.locale, kind: 'meeting',
        media: { args: [...MEDIA_ARGS, ...(rig.args || [])], env: rig.browserEnv },
      }).catch(async (e) => { await rig.close().catch(() => {}); throw e; });
      if (m.finishing) { await this.manager.dispose(m.session, 'meeting-ended').catch(() => {}); await rig.close().catch(() => {}); return; }
    } finally { this.starting.delete(m); }
    const target = platform.joinUrl ? platform.joinUrl(m.url) : m.url;
    for (const origin of new Set([new URL(m.url).origin, new URL(target).origin, ...(platform.origins ? platform.origins(m.url) : [])])) {
      await m.session.ctx.grantPermissions(['microphone', 'camera'], { origin }).catch(() => {});
    }
    if (platform.prepare) await platform.prepare(m.session.ctx);
    await this.page(m, (p) => p.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 })).catch((e) => {
      throw new Error(`could not load the meeting page: ${String(e?.message || e).split('\n')[0].slice(0, 200)}`);
    });
    const first = await this.page(m, (p) => platform.lobby(p, { name: m.name, info: m.info, profile: m.profile, url: m.url }));
    if (outcome(m, first)) return this.finish(m, ...outcome(m, first));
    if (first === 'removed') return this.finish(m, 'denied', 'the request to join was denied');
    if (first === 'waiting' || first === 'asked') {
      m.knocked = first === 'waiting'; // the waiting room was seen: the request reached the meeting
      transition(m, 'waiting');
      m.joined.resolve();
      const until = this.now() + m.maxWaitMs;
      for (;;) {
        await sleep(this.pollMs, signal);
        if (signal.aborted || m.state === 'ended') return;
        const s = await this.page(m, (p) => platform.state(p, { admitted: false }));
        if (s === 'admitted') break;
        if (s === 'waiting') m.knocked = true;
        // "Can't join" after the waiting room: the request was turned down. Without one: Google turned the guest away.
        // Removed from the waiting room (Zoom): turned down too.
        if (s === 'denied' || s === 'removed' || (s === 'refused' && m.knocked)) return this.finish(m, 'denied', 'the request to join was denied');
        if (outcome(m, s)) return this.finish(m, ...outcome(m, s));
        if (this.now() > until) return this.finish(m, 'not-admitted', `not admitted within ${Math.round(m.maxWaitMs / 60_000)} min`);
      }
    }
    transition(m, 'admitted');
    m.admittedAt = this.now();
    m.joined.resolve();
    // Handle announcements before recording. The chat is watched in every announce mode.
    await this.page(m, async (p) => {
      if (platform.afterAdmit) await platform.afterAdmit(p); // Zoom: computer audio joined, mic and camera off
      m.participants = await platform.participants(p);
      if (m.participants > 1) m.othersSeen = true;
      // A chat that won't open (turned off by the host) is no reason to leave; the announcement then says why it failed.
      await platform.openChat(p).catch((e) => { m.chatError = oneLine(e, 500); });
      await platform.watchChat(p, m.chatKey);
      // Signed in, the call shows the account's name, which people then use (addressed): Meet's own tile says it.
      if (!m.info.selfName && m.info.joinedAs === 'account' && platform.selfName) m.info.selfName = await platform.selfName(p);
      if (platform.watchSpeakers) await platform.watchSpeakers(p, m.speakerKey, { self: [m.name, m.info.selfName].filter(Boolean) }).catch(() => {});
    });
    await this.announce(m);
    if (m.state === 'ended' || signal.aborted) return;
    this.pollSpeakers(m);
    this.openChannel(m);
    this.prepareAcks(m);
    await this.pollChat(m); // an objection that arrived meanwhile counts before anything is recorded
    if (m.state === 'ended' || signal.aborted) return;
    if (!m.optedOut && !m.noRecord) { this.startRecording(m); this.startTranscript(m); }
    while (!signal.aborted && m.state !== 'ended') {
      await sleep(this.pollMs, signal);
      if (signal.aborted || m.state === 'ended') return;
      await this.tick(m);
    }
  }

  startRecording(m) {
    if (m.recordVideo) {
      // Recheck free space after the lobby wait; this meeting already owns its concurrency reservation.
      videoCapacity(this.dir, this.cfg, 0, this.diskStat);
    }
    m.file = this.file(m.tenant, m.id);
    // record() overwrites the Ogg; a new recording therefore owns a fresh timeline and zero.
    fs.rmSync(speakerFile(m.file), { force: true });
    this.links.revoke(m.tenant, m.id);
    m.rec = m.rig.record(m.file);
    m.recMs = 0;
    m.timelineSaving = null;
    m.speakerTimelineCount = 0;
    m.speakerTimelineError = null;
    m.speakerTimeline = new SpeakerTimeline({ startedAt: m.rec.startedAt, self: [m.name, m.info.selfName] });
    const initial = m.speakerLog.at(-1);
    if (initial) m.speakerTimeline.sample(initial);
    const rec = m.rec;
    if (m.state !== 'recording') transition(m, 'recording');
    rec.exited.then(() => {
      if (m.rec !== rec || m.state !== 'recording') return;
      // The recorder died on its own (ffmpeg error): the meeting goes on without recording, and without the live
      // transcript, which only runs with the recording (the text so far is kept, like the file).
      m.recError = rec.error() || 'recorder exited';
      this.stopRecording(m, { del: false }).catch((e) => { m.speakerTimelineError = oneLine(e); });
      this.stopTranscript(m, 'recording-failed').catch(() => {});
    });
    // Video is independent: no failure here can replace the audio recorder or its timeline.
    if (m.recordVideo) {
      m.videoFile = this.videoFile(m.tenant, m.id);
      try {
        const video = m.videoRec = m.rig.recordVideo(m.videoFile, { page: m.session.page, fps: m.videoFps });
        video.exited.then(() => {
          if (m.videoRec !== video) return;
          this.stopVideo(m, { error: video.error() || 'video recorder exited' }).catch(() => {});
        });
      } catch (e) {
        m.videoError = oneLine(e); m.videoReserved = false;
        fs.rmSync(m.videoFile, { force: true }); m.videoFile = null;
      }
    }
  }

  async stopVideo(m, { del = false, error = null } = {}) {
    if (error) m.videoError = error;
    if (del) m.videoDelete = true;
    // One cleanup owns the reservation and validation. A later deletion can escalate its encoder stop.
    if (m.videoCleanup) {
      if (del && m.videoStopping && !m.videoKill) m.videoKill = Promise.resolve().then(() => m.videoStopping?.kill()).catch((e) => { m.videoError ||= oneLine(e); });
      await m.videoCleanup;
      if (del && m.videoFile) { fs.rmSync(m.videoFile, { force: true }); m.videoFile = null; }
      return;
    }
    const rec = m.videoRec;
    m.videoRec = null;
    m.videoStopping = rec;
    const cleanup = Promise.resolve().then(async () => {
      try {
        if (rec) await (m.videoDelete ? rec.kill() : rec.stop());
        const file = m.videoFile;
        if (!file) return;
        const valid = m.videoDelete || m.deleted ? false : await (rec?.valid ? rec.valid() : validVideo(file));
        if (m.videoDelete || m.deleted || valid === false) {
          if (!m.videoDelete && !m.deleted) m.videoError ||= 'video recording contains no readable frames';
          fs.rmSync(file, { force: true });
          if (m.videoFile === file) m.videoFile = null;
        } else if (valid !== true) m.videoError ||= 'video validation unavailable; recording retained';
      } catch (e) {
        m.videoError ||= oneLine(e);
        if ((m.videoDelete || m.deleted) && m.videoFile) { fs.rmSync(m.videoFile, { force: true }); m.videoFile = null; }
      } finally {
        await m.videoKill;
        if (m.videoStopping === rec) m.videoStopping = null;
        m.videoReserved = false;
      }
    });
    m.videoCleanup = cleanup;
    return cleanup;
  }

  // The live transcript, once the recording may start (same consent), for a meeting that asked for it.
  startTranscript(m) {
    if (!m.live || m.transcript || m.noRecord || m.optedOut || m.state === 'ended') return;
    if (!m.rig.capture) { m.transcriptError = 'this audio backend cannot capture the meeting audio'; return; }
    // ElevenLabs' realtime socket (partials and finals; it checks the tenant again before attaching the key), or
    // OpenRouter's transcription endpoint (finals only, a request per pause).
    const backend = m.liveBackend || this.liveBackend(m.tenant);
    if (!backend) { m.transcriptError = LIVE_TRANSCRIPT_DENIED; return; }
    const { apiKey, baseUrl, model, zdr } = this.cfg.openrouter || {};
    m.transcript = new (backend === 'openrouter' ? OpenRouterTranscript : LiveTranscript)({
      ...(backend === 'openrouter' ? { apiKey, baseUrl, model, zdr, socketPath: this.cfg.providerSockets?.openrouter } : { cfg: this.cfg }),
      source: m.rig.capture(), tenant: m.tenant, usage: this.usage, partials: true, vadSilenceS: m.vadSilenceS, now: this.now,
      on: {
        // Never thrown into the transcript's socket or timers (that would end the process): the text is emitted as it was.
        partial: (seg) => { try { this.onPartial(m, seg); } catch (e) { console.error(`bosun meeting ${m.id}: partial: ${oneLine(e)}`); } },
        final: (seg) => { try { this.onFinal(m, seg); } catch (e) { console.error(`bosun meeting ${m.id}: final: ${oneLine(e)}`); this.emitLive(m, 'transcript', seg); } },
        // Not when the meeting ends (bosun:meeting-ended says that) or Bosun shuts down.
        stopped: ({ reason, error }) => { if (reason !== 'ended') this.emit(m, 'transcript-stopped', { reason, ...(error ? { error } : {}), minutes: m.transcript?.status().streamed_min ?? 0 }); },
      },
    }).start();
  }

  // Stops the live transcript (the recording's opt-out, stop and deletion stop it too); clear: forget its text.
  async stopTranscript(m, reason, { clear = false } = {}) {
    const t = m.transcript;
    if (!t) return false;
    const was = t.state !== 'stopped';
    const stopping = t.stop(reason, null, { discard: clear }); // takes no more text at once
    if (clear) { t.clear(); m.consentGen++; } // gone before the capture has ended (and not sent later)
    await stopping;
    return was;
  }

  // Transcript segments go to the connections there are now, never into the queue for later (meeting_transcript has them).
  emitLive(m, kind, data) {
    Promise.resolve().then(() => this.bus?.meetingLive?.(kind, { tenant: m.tenant, meeting_id: m.id, platform: m.platform.name, ...data })).catch(() => {});
  }

  // The meeting's MCPL channel bosun:meeting:<id> (speech setting meeting_channel), once the announcement is out:
  // registered with the tenant's connections whose host grants channels. What the host publishes to it is spoken;
  // chunks are only synthesized ahead (channel_prepare_chunks). Closed at the end, and at an opt-out.
  openChannel(m) {
    if (!this.bus?.openChannel || m.channelId || m.optedOut || !this.settings.effective(m.tenant).values.meeting_channel) return;
    m.channelId = `${CHANNEL_PREFIX}${m.id}`;
    m.channelOpen = true;
    const label = `${m.platform.name === 'zoom' ? 'Zoom' : 'Google Meet'} meeting ${m.id}`;
    // speculative_speech: the channel takes text streamed while the agent still writes it (docs/STREAMING.md). Said in
    // the descriptor's capabilities, and the same in its metadata for hosts that keep only that.
    const streaming = this.opts(m).speculative_speech ? { streaming: { speculative: true } } : {};
    m.speculative = !!streaming.streaming;
    this.bus.openChannel(m.tenant, {
      id: m.channelId, type: 'bosun.meeting', label, direction: 'bidirectional', initiallyOpen: true,
      ...(m.speculative ? { capabilities: streaming } : {}),
      metadata: { meeting_id: m.id, platform: m.platform.name, url: m.url, ...streaming },
    }, {
      // Said all the same; superseded_by_new_speech: someone has spoken since the last turn the agent was given (a
      // segment after it heard: a turn still held, or still being said), so this may answer only part of it.
      // last_turn_seq: that turn's seq.
      // A publish answers the turn current when it came (or the turn_seq it names). That turn reopened since
      // (turn_extended): dropped with superseded_publish "drop" (delivered: false, so the host doesn't count it as said).
      // Text already said from a speculative stream of the same text (speculative) is not said again.
      publish: (text, p) => {
        const named = [p?.turn_seq, p?.metadata?.turn_seq].find((x) => Number.isInteger(x) && x >= 0 && x <= m.lastTurnSeq);
        const turn = named ?? m.lastTurnSeq;
        const superseded = m.extendedSeqs.has(turn) || (m.heardSeq > m.lastTurnSeq && (!!m.hold || this.now() - m.lastHumanAt < STALE_HEARD_MS));
        const receipt = (r = {}) => {
          const { warning } = this.tts(m.tenant);
          return { messageId: `${m.id}:out${++m.channelMsgs}`, superseded_by_new_speech: superseded,
            turn_seq: turn, last_turn_seq: m.lastTurnSeq, ...(warning ? { warning } : {}), ...r };
        };
        const spec = this.specPublish(m, text, p, turn);
        if (spec?.dropped) {
          this.inCall(m, 'speaking');
          m.publishesDropped++;
          return { delivered: false, dropped: true, reason: 'superseded_by_new_speech', superseded_by_new_speech: true, turn_seq: spec.turn, last_turn_seq: m.lastTurnSeq, speculative: true, stream_id: spec.stream_id };
        }
        if (spec) { this.inCall(m, 'speaking'); m.answeredSeq = Math.max(m.answeredSeq, turn); return receipt(spec); }
        if (m.extendedSeqs.has(turn) && this.settings.effective(m.tenant).values.superseded_publish === 'drop') {
          this.inCall(m, 'speaking');
          m.publishesDropped++;
          return { delivered: false, dropped: true, reason: 'superseded_by_new_speech', superseded_by_new_speech: true, turn_seq: turn, last_turn_seq: m.lastTurnSeq };
        }
        this.sayOnChannel(m, text);
        m.answeredSeq = Math.max(m.answeredSeq, turn);
        return receipt();
      },
      chunk: (p) => this.onStream(m, p, false),
      complete: (p) => this.onStream(m, p, true),
    });
  }

  closeChannel(m) {
    if (!m.channelOpen) return;
    m.channelOpen = false;
    this.bus?.closeChannel?.(m.tenant, m.channelId);
  }

  // channels/outgoing/chunk and complete (channel_prepare_chunks): each sentence, once complete, is synthesized ahead
  // in the voice a publish would get, and kept PREPARED_MS for the publish that delivers it (MCPL §14.5: chunks are
  // never delivered themselves). Sentences of text published already are not synthesized again.
  onChunk(m, p, complete) {
    if (!this.settings.effective(m.tenant).values.channel_prepare_chunks || !m.channelOpen) return;
    const key = `${p?.inferenceId ?? ''}`;
    const st = m.chunkStreams.get(key) || { buf: '' };
    m.chunkStreams.set(key, st);
    if (m.chunkStreams.size > 20) m.chunkStreams.delete(m.chunkStreams.keys().next().value);
    const sentences = [];
    if (!complete) {
      st.buf += typeof p?.delta === 'string' ? p.delta : '';
      const { done, rest } = takeSentences(st.buf);
      sentences.push(...done);
      st.buf = rest.length > CHUNK_BUF_MAX ? '' : rest;
    } else {
      sentences.push(st.buf);
      m.chunkStreams.delete(key);
    }
    for (const t of sentences) this.prepare(m, t);
  }

  // What the host streams to the channel: speculative (speculative: true, while the agent still writes its publish;
  // spoken with speculative_speech) or not (MCPL §14.3: only synthesized ahead, with channel_prepare_chunks).
  onStream(m, p, complete) {
    if (p?.speculative === true && this.opts(m).speculative_speech) return complete ? this.specComplete(m, p) : this.specChunk(m, p);
    const delta = typeof p?.delta === 'string' ? p.delta : typeof p?.content === 'string' ? p.content : '';
    return this.onChunk(m, { ...p, delta, inferenceId: p?.inferenceId ?? p?.streamId }, complete);
  }

  // The settings that hold for this meeting: the tenant's, and what meeting_join set for it.
  opts(m) {
    const v = this.settings.effective(m.tenant).values;
    return m.overrides && Object.keys(m.overrides).length ? { ...v, ...m.overrides } : v;
  }

  // A speculative stream (docs/STREAMING.md): {id, turn it answers, buf (text not yet a sentence), next seq, early
  // (chunks ahead of a missing one), sent (sentences handed to speech), nos
  // (each one's piece number in its utterance), u (that utterance), stopAt (sentences from here on not to be said),
  // state open | final | cancelled | interrupted | dropped, final text and when}.
  specStream(m, id) {
    let st = m.specStreams.get(id);
    if (st) return st;
    // Full: the oldest stream that has nothing being said and is no longer open (or open but silent for a minute)
    // makes room; a stream with speech under way is never forgotten (its cancel must still find it). None: refused.
    if (m.specStreams.size >= SPEC_STREAMS) {
      const busy = (x) => x.queued > 0 || (x.u && !x.u.ending && !x.u.cancelled) || (x.state === 'open' && this.now() - x.at < 60_000);
      const old = [...m.specStreams.values()].find((x) => !busy(x));
      if (!old) return null;
      m.specStreams.delete(old.id);
    }
    st = { id, turn: m.lastTurnSeq, gen: m.channelGen, at: this.now(), buf: '', next: 0, early: new Map(), sent: [], nos: [], u: null, stopAt: Infinity, state: 'open', final: null, finalNorm: null, finalAt: 0 };
    m.specStreams.set(id, st);
    return st;
  }

  // The stream's turn was reopened since and superseded_publish is "drop": nothing more of it is said.
  specSuperseded(m, st) {
    return m.extendedSeqs.has(st.turn) && this.settings.effective(m.tenant).values.superseded_publish === 'drop';
  }

  // channels/outgoing/chunk {streamId, seq, content (the new text), speculative: true}: in seq order, each sentence
  // spoken as soon as it is complete, as a publish's would be (the same queue, voice and barge-in).
  specChunk(m, p) {
    if (!m.channelOpen || typeof p?.streamId !== 'string' || !p.streamId) return;
    const st = this.specStream(m, p.streamId.slice(0, 200));
    if (!st || st.state !== 'open') return;
    st.at = this.now();
    const delta = typeof p.content === 'string' ? p.content : typeof p.delta === 'string' ? p.delta : '';
    const seq = Number.isInteger(p.seq) ? p.seq : Number.isInteger(p.index) ? p.index : st.next;
    if (seq < st.next) return; // a chunk seen already
    if (seq > st.next) { if (st.early.size < SPEC_EARLY_MAX) st.early.set(seq, delta); return; } // one before it is missing yet
    st.buf += delta;
    st.next++;
    for (let d; (d = st.early.get(st.next)) !== undefined; st.next++) { st.early.delete(st.next); st.buf += d; }
    const { done, rest } = takeSentences(st.buf);
    st.buf = rest;
    // A sentence too long to wait for its end is said as far as it goes.
    if (st.buf.length > PREPARE_SENTENCE_MAX) { done.push(st.buf.trim()); st.buf = ''; }
    for (const t of done) if (t) this.specSay(m, st, t);
  }

  // One sentence of a speculative stream to speech. Not when the stream was stopped since it began (a barge-in,
  // meeting_stop_speaking, an opt-out: channelGen) or its turn was reopened (superseded_publish "drop").
  specSay(m, st, text) {
    if (st.state !== 'open') return;
    if (st.gen !== m.channelGen) { st.state = 'interrupted'; return; }
    if (this.specSuperseded(m, st)) { st.state = 'dropped'; return; }
    const i = st.sent.length;
    // The queue is full: nothing more of the stream is said now, but it stays open, so its publish (or complete)
    // settles it against what was said and says the rest.
    if (st.paused) return;
    try {
      this.prepare(m, text);
      this.sayOnChannel(m, text, { whole: true, spec: { st, i } });
    } catch { st.paused = true; return; }
    st.sent.push(text);
    m.specSpoken++;
    m.answeredSeq = Math.max(m.answeredSeq, st.turn);
  }

  // channels/outgoing/complete of a speculative stream: cancelled (the publish was not made) stops what of it is being
  // said at once and drops the rest; the full text settles it (specSettle). A stream the publish settled already keeps
  // that (the publish is what counts).
  specComplete(m, p) {
    if (typeof p?.streamId !== 'string') return;
    const st = m.specStreams.get(p.streamId.slice(0, 200));
    if (!st) return;
    const text = typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? p.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n') : '';
    if (p.cancelled === true || !text.trim()) {
      if (st.state === 'final' || st.state === 'cancelled') return; // a publish settled it: that counts
      st.state = 'cancelled';
      m.specCancelled++;
      this.specCut(m, st, 0, { stop: true }); // also what a stream dropped or interrupted half-way still has under way
      return;
    }
    if (st.state === 'final' && normalize(text) === st.finalNorm) return;
    if (st.state === 'open' && this.specSuperseded(m, st)) st.state = 'dropped';
    if (st.state === 'open' || st.state === 'final') {
      try { this.specSettle(m, st, text); } catch {}
    }
    else Object.assign(st, { final: text, finalNorm: normalize(text), finalAt: this.now() }); // a publish of it is not said either
  }

  // The full text of a stream: what was said of it that differs from the text is stopped (from the first sentence
  // that differs), and the text from there on is said. Returns what was said again ('' when nothing).
  specSettle(m, st, text) {
    let at = 0, k = 0;
    for (; k < st.sent.length; k++) {
      const n = afterPrefix(text.slice(at), st.sent[k]);
      if (n < 0) break;
      at += n;
    }
    if (k < st.sent.length) { this.specCut(m, st, k); st.sent.length = k; st.nos.length = Math.min(st.nos.length, k); }
    const rest = text.slice(at).trim();
    // Said first, settled after: a rest the queue refuses (too much waiting) leaves the stream open, so the publish
    // that follows (or this one, refused) can try again.
    if (rest && st.gen === m.channelGen) { this.sayOnChannel(m, rest); m.answeredSeq = Math.max(m.answeredSeq, st.turn); }
    Object.assign(st, { state: 'final', final: text, finalNorm: normalize(text), finalAt: this.now(), stopAt: Math.min(st.stopAt, k) });
    st.early.clear();
    st.buf = '';
    return st.gen === m.channelGen ? rest : '';
  }

  // Stops the sentences of a stream from k on: those not yet taken up for synthesis are blanked in their utterance
  // (silently; blanked, not removed, so every piece keeps its number); when one is already being synthesized or
  // played, the utterance is stopped and ended at once, also while its first piece is still being synthesized (stop:
  // muted again after it, as meeting_stop_speaking would; otherwise the text that follows keeps the microphone).
  specCut(m, st, k, { stop = false } = {}) {
    st.stopAt = Math.min(st.stopAt, k);
    const u = st.u;
    if (!u || u.ending || u.cancelled) return;
    const nos = st.nos.slice(k).filter((x) => x !== undefined);
    if (!nos.length) return;
    if (Math.min(...nos) < u.taken) {
      // What else the utterance had not begun to play (another stream's sentences, published text) is said again
      // after it, in order, with its stream's records moved along.
      const mine = (no) => { const o = u.owners.get(no); return o?.st === st && o.i >= k; };
      const played = u.startedAt ? this.now() - u.startedAt : 0;
      const left = [];
      if (u.startedAt) for (const x of u.timeline || []) { if (x.start >= played && x.no !== undefined) left.push([x.no, x.text]); }
      else if (u.head) left.push([0, u.head]);
      if (u.synthPiece) left.push([u.synthNo, u.synthPiece]);
      u.pieces.forEach((t, pos) => left.push([u.taken + pos, t]));
      const keep = left.filter(([no, t]) => t && t.trim() && !mine(no));
      Object.assign(u, { cancelled: true, ...(stop ? { stopped: true } : {}) });
      u.pieces.length = 0;
      u.wake?.();
      u.player?.stop();
      this.endUtterance(m, u, 'interrupted', null).catch(() => {});
      for (const [no, t] of keep) { try { this.sayOnChannel(m, t, { whole: true, spec: u.owners.get(no) || null }); } catch {} }
      return;
    }
    for (let j = k; j < st.sent.length; j++) {
      const pos = st.nos[j] === undefined ? -1 : st.nos[j] - u.taken;
      if (pos >= 0 && u.pieces[pos] === st.sent[j]) u.pieces[pos] = '';
    }
  }

  // A publish that delivers a speculative stream (its streamId, or the same text): matched to it, and not said twice.
  // Returns the receipt's additions, or null (said as usual): speculative "settled" (the stream was still open: the
  // publish settles it), "already_spoken" (complete came first with this text) or "interrupted" (a barge-in stopped
  // it; the rest is not said).
  // Without a streamId only a stream for the same turn is matched. A stream whose turn was reopened since
  // (superseded_publish "drop") answers {dropped: true}: the publish is dropped as any for that turn.
  specPublish(m, text, p, turn) {
    if (!m.specStreams.size) return null;
    const id = [p?.streamId, p?.metadata?.streamId, p?._meta?.streamId].find((x) => typeof x === 'string' && x);
    const norm = normalize(text);
    let st = id ? m.specStreams.get(id.slice(0, 200)) : null;
    if (!st && !id) {
      const recent = (x) => this.now() - Math.max(x.at, x.finalAt) < SPEC_MATCH_MS;
      const said = (x) => normalize([...x.sent, x.buf].join(' '));
      // An open stream's buffer may end in the middle of a word ("The bud"): then a character prefix will do.
      const starts = (x) => { const a = said(x); return !!a && (norm === a || norm.startsWith(`${a} `) || (/\S$/.test(x.buf) && norm.startsWith(a))); };
      st = [...m.specStreams.values()].reverse().find((x) => !x.published && x.turn === turn && recent(x) && (x.final !== null ? x.finalNorm === norm
        : (x.state === 'open' || x.state === 'interrupted') && starts(x))) || null;
    }
    if (st && (st.state === 'open' || st.state === 'dropped') && this.specSuperseded(m, st)) { st.state = 'dropped'; st.published = true; return { dropped: true, turn: st.turn, stream_id: st.id }; }
    if (!st || st.state === 'dropped' || st.state === 'cancelled') return null;
    const base = { speculative: true, stream_id: st.id };
    if (st.state === 'open' && st.gen !== m.channelGen) st.state = 'interrupted'; // meeting_stop_speaking since
    // A stream delivers one publish: the same text published again is said. Marked only once settled (a publish the
    // queue refuses can be sent again and still match).
    const done = (r) => { st.published = true; return { ...base, ...r }; };
    if (st.state === 'interrupted') {
      Object.assign(st, { final: text, finalNorm: norm, finalAt: this.now() });
      return done({ spoken: 'interrupted' });
    }
    if (st.state === 'final' && st.finalNorm === norm) return done({ spoken: 'already_spoken' });
    if (st.state === 'final' && st.gen !== m.channelGen) return done({ spoken: 'interrupted' });
    const again = this.specSettle(m, st, text);
    return done({ spoken: 'settled', ...(again ? { said_after_stream: again.length } : {}) });
  }

  // At most PREPARED_MAX sentences (synthesized or synthesizing) at a time, each at most PREPARE_SENTENCE_MAX
  // characters: what doesn't fit is simply not prepared (its publish synthesizes it). Nothing is evicted while it is
  // still being synthesized, so the number of requests is bounded too.
  prepare(m, text) {
    const t = String(text || '').trim(), n = normalize(t);
    if (!n || t.length > PREPARE_SENTENCE_MAX || m.channelSaid.some((x) => this.now() - x.at < PREPARED_MS && x.norm.includes(n))) return;
    let tts;
    try { tts = this.tts(m.tenant); } catch { return; }
    const key = this.preparedKey(tts, t);
    if (m.prepared.has(key)) return;
    for (const [k, x] of m.prepared) if (x.done && this.now() - x.at > PREPARED_MS) m.prepared.delete(k);
    if (m.prepared.size >= PREPARED_MAX) return;
    const e = { at: this.now(), done: false, wav: synthesizeWav(this.cfg, { tenant: m.tenant, text: t, ...tts }) };
    e.wav.then(() => { e.done = true; }, () => { m.prepared.delete(key); });
    m.prepared.set(key, e);
  }

  // Which prepared audio fits a piece: exactly the same text (trimmed), backend, voice, model and language.
  preparedKey({ backend, voice, model, lang }, text) { return JSON.stringify([String(text).trim(), backend, voice ?? null, backend === 'elevenlabs' ? model : null, lang ?? null]); }

  // A piece's audio: synthesized ahead from chunks (taken, once), else now.
  synth(m, { text, ...tts }) {
    const key = this.preparedKey(tts, text);
    const e = m.prepared.get(key);
    if (e && this.now() - e.at <= PREPARED_MS) { m.prepared.delete(key); return e.wav; }
    return synthesizeWav(this.cfg, { tenant: m.tenant, text, ...tts });
  }

  // A partial of the live transcript: a bosun:meeting-transcript event (transcript_partials, transcript_events) and,
  // with agent_partials, at most every agent_partials_interval_s on the channel.
  onPartial(m, seg) {
    if (seg.seq <= m.lastFinalSeq || seg.seq < m.partialNow?.seq ||
        (seg.seq === m.partialNow?.seq && seg.text === m.partialNow.text)) return;
    const d = this.settings.effective(m.tenant).values;
    this.maybeBargeIn(m, seg, d);
    const human = this.heard(m, seg);
    const spoken = { ...seg, ...this.speakerFor(m, seg, { open: true }) };
    this.openSegment(m, spoken, human);
    if (human) this.maybeExtend(m, spoken, d);
    // New speech while a turn is held: it waits for this speech's final (or TURN_PARTIAL_WAIT_MS after the pause).
    if (human && m.hold && seg.seq > m.hold.lastSeq && !differentSpeaker(m.hold.speaker, spoken.speaker)) {
      this.holdFor(m, this.partialWait(m, d));
    }
    const onChannel = m.channelOpen && this.bus?.channelReady?.(m.tenant, m.channelId);
    if (m.partials && d.transcript_events !== 'never' && !(d.transcript_events === 'auto' && onChannel)) this.emitLive(m, 'transcript', seg);
    if (!onChannel || !d.agent_partials || this.now() - m.partialSentAt < d.agent_partials_interval_s * 1000) return;
    m.partialSentAt = this.now();
    this.incoming(m, spoken).catch(() => {});
  }

  // A final of the live transcript, stamped with who the page showed speaking: held turn_hold_ms (turn_hold_complete_ms
  // after a complete sentence) for more of the same turn, then delivered (deliver) as one turn. Not held: with
  // turn_hold_ms 0, while the meeting ends, and Bosun's own voice coming back (delivered at once, echo_suspected).
  // Someone else's final ends the turn held before it.
  onFinal(m, seg) {
    Object.assign(seg, this.speakerFor(m, seg));
    // Scribe segment numbers span socket reconnects and are ordered across speakers in this meeting.
    // Ignore a replay before it can change barge-in, hold or publish state.
    if (seg.seq <= m.lastFinalSeq) return;
    m.lastFinalSeq = seg.seq;
    const d = this.settings.effective(m.tenant).values;
    this.maybeBargeIn(m, seg, d);
    const human = this.heard(m, seg);
    this.openSegment(m, seg, human);
    if (!human) { if (words(seg.text).length) seg.echo = true; return this.deliver(m, seg, d); }
    if (d.turn_hold_ms && !m.finishing && m.state !== 'ended') this.maybeExtend(m, seg, d);
    if (!d.turn_hold_ms || m.finishing || m.state === 'ended') { this.flushHold(m); return this.deliver(m, seg, d); }
    if (m.hold && differentSpeaker(m.hold.speaker, seg.speaker)) this.flushHold(m);
    const h = m.hold ??= { segs: [], timer: null, first: this.now(), gen: m.consentGen, speaker: null };
    h.segs.push(seg);
    h.lastSeq = seg.seq;
    h.lastAt = this.now();
    h.speaker ??= seg.speaker || null;
    // A later segment already being said (its partial came before this final's timestamped copy) holds it like a
    // partial during the hold would.
    const later = m.partialNow?.seq > seg.seq && m.partialNow.human && !differentSpeaker(h.speaker, m.partialNow.speaker);
    const ms = later ? this.partialWait(m, d) : this.turnComplete(seg.text) ? Math.min(d.turn_hold_complete_ms, d.turn_hold_ms) : d.turn_hold_ms;
    if (!ms || this.now() - h.first >= TURN_MAX_MS) return this.flushHold(m);
    this.holdFor(m, ms);
  }

  // The newest segment heard (a final never replaces a later segment's partial): what a barge-in counts from.
  openSegment(m, seg, human) {
    if (!m.partialNow || seg.seq >= m.partialNow.seq) m.partialNow = { seq: seg.seq, text: seg.text, speaker: seg.speaker, human };
  }

  partialWait(m, d) { return Math.max(d.turn_hold_ms, m.vadSilenceS * 1000 + TURN_PARTIAL_WAIT_MS); }

  // Still thinking (addendum to item 3): the speaker goes on after their turn went to the agent and before it answered
  // it (no publish, no meeting_speak for it, nothing of Bosun's but an acknowledgement playing), within turn_extend_s.
  // Hold the new speech separately from the previous revision. The agent hears at once
  // (bosun:meeting-turn-extended); its publishes for the old revision are dropped
  // (superseded_publish). The old turn's acknowledgement, if still to come, is not played; the merged turn gets one.
  maybeExtend(m, seg, d) {
    const t = m.lastTurn;
    // A turn whose text was forgotten since (a deletion) is never reopened: its text would be sent again.
    if (!t || t.gen !== m.consentGen || seg.seq <= t.seq) return;
    if (differentSpeaker(t.speaker, seg.speaker)) t.sealed = true;
    if (t.sealed || m.hold || m.answeredSeq >= t.seq || !d.turn_extend_s || !d.turn_hold_ms) return;
    if (t.reopens >= d.turn_max_reopens) { t.sealed = true; return; }
    if (this.now() - t.at > d.turn_extend_s * 1000 || (m.speech && m.speech.kind !== 'ack')) return;
    t.reopens++;
    t.sealed = t.reopens >= d.turn_max_reopens;
    m.extendedSeqs.add(t.seq);
    if (m.extendedSeqs.size > 50) m.extendedSeqs.delete(m.extendedSeqs.values().next().value);
    m.turnsExtended++;
    if (m.ackTimer) m.lastAck = 0; // a clip that never played doesn't hold back the real end's (one played already does)
    clearTimeout(m.ackTimer);
    m.ackTimer = null;
    m.hold = { segs: [], timer: null, first: this.now(), gen: t.gen, speaker: t.speaker || seg.speaker, lastSeq: t.seq, previous: t };
    this.holdFor(m, this.partialWait(m, d));
    this.turnNotice(m, t, d, 'turn-extended', m.hold.speaker);
  }

  turnNotice(m, t, d, kind, speaker = t.speaker) {
    const extended = kind === 'turn-extended';
    const data = { turn_id: t.id, revision: t.revision + (extended ? 1 : 0), turn_seq: t.seq, reopen_attempt: t.reopens, speaker: speaker || null };
    if (m.channelOpen && this.bus?.channelReady?.(m.tenant, m.channelId)) {
      this.bus.channelIncoming(m.tenant, m.channelId, [{
        channelId: m.channelId, messageId: `${t.id}:${kind}:${t.reopens}`, threadId: m.id,
        author: { id: 'bosun', name: botName(m.name) }, timestamp: new Date(this.now()).toISOString(),
        content: [{ type: 'text', text: extended ? 'The speaker continued. Wait for the next turn revision.' : 'No new speech was committed. The previous revision can be answered.' }],
        metadata: { meeting_id: m.id, platform: m.platform.name, turn_extended: extended, ...data },
        tags: [`bosun:meeting-${kind}`, `bosun:meeting=${m.id}`],
      }]).catch(() => {});
    } else if (d.transcript_events !== 'never') this.emitLive(m, kind, data);
  }

  // A final that clearly ends a sentence: a question, or a sentence of at least three words with a full stop that
  // doesn't trail off (… or a last word such as "and", "the", "що").
  turnComplete(text) {
    const t = String(text || '').trim();
    if (TURN_QUESTION.test(t)) return true;
    return TURN_END.test(t) && !TRAILING_OFF.test(t) && !TRAILING_WORD.test(t) && words(t).length >= 3;
  }

  // The held turn goes ms from now, unless more comes; TURN_MAX_MS after its first final at the latest.
  holdFor(m, ms) {
    const h = m.hold;
    clearTimeout(h.timer);
    ms = Math.max(0, Math.min(ms, h.first + TURN_MAX_MS - this.now()));
    h.timer = setTimeout(() => {
      if (m.hold !== h) return;
      try { this.flushHold(m); } catch (e) { console.error(`bosun meeting ${m.id}: turn: ${oneLine(e)}`); }
    }, ms);
    h.timer.unref?.();
  }

  // The held turn to the agent now: one final (merged_seqs when it was more than one), held_ms after its last final. A
  // turn forgotten meanwhile (an opt-out, a deletion) is dropped.
  flushHold(m) {
    const h = m.hold;
    if (!h) return;
    m.hold = null;
    clearTimeout(h.timer);
    if (h.gen !== m.consentGen) return;
    const d = this.settings.effective(m.tenant).values;
    const previous = h.previous;
    if (previous && !h.segs.length) {
      m.extendedSeqs.delete(previous.seq);
      this.maybeAck(m, previous, d);
      this.turnNotice(m, previous, d, 'turn-restored', h.speaker);
      return;
    }
    const segs = previous ? [...previous.segs, ...h.segs] : h.segs;
    const seg = segs.length === 1 ? segs[0] : this.mergeTurn(m, segs);
    if (previous) {
      seg.extends_turn = previous.seq;
      if (h.speaker) seg.speaker = h.speaker;
    }
    seg.held_ms = this.now() - h.lastAt;
    this.deliver(m, seg, d, previous);
  }

  mergeTurn(m, segs) {
    const a = segs[0], z = segs.at(-1);
    const seg = {
      seq: z.seq, start_s: a.start_s, end_s: z.end_s, text: segs.map((s) => s.text).join(' '), final: true,
      ...(z.lang || a.lang ? { lang: z.lang || a.lang } : {}), at: z.at, ...(z.lag_s !== undefined ? { lag_s: z.lag_s } : {}), merged_seqs: segs.map((s) => s.seq),
    };
    Object.defineProperty(seg, 'parts', { value: segs }); // the finals it is made of (a turn reopened starts from them), not sent
    const who = this.speakerFor(m, seg), named = segs.find((s) => s.speaker);
    Object.assign(seg, who.speaker ? who : named ? { speaker: named.speaker, ...(named.speakers ? { speakers: named.speakers } : {}) } : {});
    return seg;
  }

  // Speech that is not Bosun's own voice coming back: someone has spoken since the last turn went to the agent.
  heard(m, seg) {
    const w = words(seg.text);
    if (!w.length || this.ownVoice(m, w)) return false;
    m.lastHumanAt = this.now();
    m.heardSeq = Math.max(m.heardSeq, seg.seq);
    return true;
  }

  // Words Bosun is saying now (also an acknowledgement playing out) or said within SAID_ECHO_MS. Not those of a reply
  // still being prepared: nothing of it can come back yet, and someone may be saying the same words.
  saidWords(m) {
    const out = new Set();
    for (const u of [m.speech, m.ackPlaying]) for (const w of this.playedWords(u)) out.add(w);
    const cut = this.now() - SAID_ECHO_MS;
    m.saidRecent = m.saidRecent.filter((x) => x.at >= cut);
    for (const x of m.saidRecent) for (const w of x.words) out.add(w);
    return out;
  }

  // The words of an utterance's pieces that have begun to play (not those still waiting or being synthesized).
  playedWords(u) {
    if (!u?.startedAt || !u.timeline) return [];
    const t = this.now() - u.startedAt;
    return u.timeline.filter((p) => p.start <= t).flatMap((p) => words(p.text));
  }

  // Text that is mostly what Bosun is saying or just said: its own voice, back through someone's microphone (or the mix).
  ownVoice(m, w) {
    const said = this.saidWords(m);
    return said.size > 0 && w.filter((x) => said.has(x)).length / w.length >= ECHO_SHARE;
  }

  // Barge-in (barge_in): someone else speaks while Bosun's audio plays. Counted from where the open segment was when it
  // started playing: at least barge_in_min_words new words (agreeing words such as "mhm", "yes" don't count), or one
  // while the page has shown someone speaking barge_in_min_s since then. Never Bosun's own voice coming back; where
  // the page names speakers, someone other than Bosun must be shown speaking during the segment.
  // An acknowledgement playing in front of a reply still being prepared counts as Bosun speaking: both are stopped.
  maybeBargeIn(m, seg, d) {
    const playing = (x) => x?.startedAt && x.base && !x.cancelled && !x.ending && x.state === 'speaking';
    const p = playing(m.speech) ? m.speech : playing(m.ackPlaying) ? m.ackPlaying : null;
    const u = m.speech;
    // Audio without text (an uploaded file): its echo can't be told from someone speaking, so it is never cut off.
    if (!d.barge_in || !p || !p.timeline || u?.cancelled || u?.ending || seg.seq < p.base.seq) return;
    // Only what was said while it played: a final whose audio ended before (its timestamped copy came late) is not
    // an interruption; of one that began before, the words of its part before are left out (by share of its time).
    let cut = seg.seq === p.base.seq ? p.base.n : 0;
    const all = words(seg.text);
    if (seg.final && m.transcript?.wallAt) {
      const a = m.transcript.wallAt(seg.start_s), b = m.transcript.wallAt(seg.end_s);
      if (b !== null && b < p.startedAt) return;
      if (a !== null && b !== null && b > a && a < p.startedAt) cut = Math.max(cut, Math.floor((all.length * (p.startedAt - a)) / (b - a)));
    }
    const w = all.slice(cut);
    if (!w.length || this.ownVoice(m, w)) return;
    const labels = m.speakersSeen && (m.speakerLog.at(-1)?.name || this.now() - m.lastNamedAt < LABEL_FRESH_MS);
    const who = labels ? this.speakersIn(m, p.startedAt, this.now()) : {}; // only while Bosun's audio plays
    if (labels && !who.speaker) return;
    const counted = w.filter((x) => !BACKCHANNEL.has(x)).length;
    if (counted < d.barge_in_min_words && !(counted >= 1 && labels && this.shownMs(m, p.startedAt) >= d.barge_in_min_s * 1000)) return;
    this.bargeIn(m, u || p, { heard: w.join(' '), speaker: who.speaker || null }).catch((e) => console.error(`bosun meeting ${m.id}: barge-in: ${oneLine(e)}`));
  }

  // How long since `from` the page has shown someone (not Bosun) speaking.
  shownMs(m, from) {
    const log = m.speakerLog;
    let ms = 0;
    for (let i = 0; i < log.length; i++) {
      const s = Math.max(log[i].t, from), e = log[i + 1]?.t ?? this.now();
      if (log[i].name && e > s) ms += e - s;
    }
    return ms;
  }

  // Stops the utterance as meeting_stop_speaking does (text from the channel still waiting is dropped, the microphone
  // muted again), and tells the agent what was said of it: bosun:meeting-speech (barge_in, said) and, on the channel, a
  // bosun:meeting-interrupted message. An acknowledgement just stops.
  async bargeIn(m, u, by) {
    m.bargeIns++;
    for (const st of m.specStreams.values()) if (st.state === 'open') st.state = 'interrupted';
    const { said, unsaid } = this.spokenSoFar(u);
    u.bargeIn = { said, speaker: by.speaker };
    m.channelGen++;
    clearTimeout(m.ackTimer);
    m.ackTimer = null;
    Object.assign(u, { cancelled: true, stopped: true });
    u.pieces.length = 0;
    u.wake?.();
    const stopping = Promise.all([this.stopAck(m), u.player?.stop()]);
    if (u.kind !== 'ack' && said !== null) this.noteInterrupted(m, u, { said, unsaid, ...by });
    await stopping;
    await this.endUtterance(m, u, 'interrupted', null);
  }

  noteInterrupted(m, u, { said, unsaid, speaker, heard }) {
    if (!m.channelOpen || !this.bus?.channelReady?.(m.tenant, m.channelId)) return;
    const text = said ? `(interrupted at "${said}"${speaker ? ` by ${speaker}` : ''}; the rest was not said)` : `(interrupted${speaker ? ` by ${speaker}` : ''} before any of it was said)`;
    this.bus.channelIncoming(m.tenant, m.channelId, [{
      channelId: m.channelId, messageId: `${m.id}:int${++m.interrupts}`, threadId: m.id,
      author: { id: 'bosun', name: botName(m.name) }, timestamp: new Date(this.now()).toISOString(), content: [{ type: 'text', text }],
      metadata: { meeting_id: m.id, platform: m.platform.name, interrupted: true, utterance_id: u.id, said, unsaid: unsaid.slice(0, 2000), heard, ...(speaker ? { speaker } : {}), last_turn_seq: m.lastTurnSeq },
      tags: ['bosun:meeting-interrupted', `bosun:meeting=${m.id}`],
    }]).catch(() => {});
  }

  // What of an utterance has played by now (by its pieces' times; a piece cut off counts as far as its whole words
  // went), and what had not: {said, unsaid}; said null for audio without text (a file).
  spokenSoFar(u) {
    const join = (a) => a.map((x) => x?.trim()).filter(Boolean).join(' ');
    if (!u.startedAt && u.head !== undefined) return { said: '', unsaid: join([u.head, u.synthPiece, ...u.pieces]) }; // not playing yet
    if (!u.timeline) return { said: null, unsaid: '' };
    const t = this.now() - u.startedAt, said = [], unsaid = [];
    for (const p of u.timeline) {
      if (p.end <= t) said.push(p.text);
      else if (p.start >= t) unsaid.push(p.text);
      else {
        const k = Math.round((p.text.length * (t - p.start)) / (p.end - p.start));
        const cut = p.text.slice(0, k + 1).search(/\s\S*$/);
        said.push(cut > 0 ? p.text.slice(0, cut) : '');
        unsaid.push(p.text.slice(cut > 0 ? cut : 0));
      }
    }
    if (u.synthPiece) unsaid.push(u.synthPiece);
    unsaid.push(...u.pieces);
    return { said: join(said), unsaid: join(unsaid) };
  }

  // A turn to the agent: acknowledged (ack_on_final), sent on the meeting's channel, and as a bosun:meeting-transcript
  // event unless the channel took it (transcript_events).
  deliver(m, seg, d, previous) {
    // Whether the turn names the agent (the join name, the account name the call shows, name_aliases). Bosun's own
    // voice coming back never does.
    if (seg.final) seg.addressed = !seg.echo && isAddressed(seg.text, this.aliases(m, d));
    let version;
    if (!seg.echo) { // Bosun's own voice is not someone's turn
      const id = previous?.id ?? turnMessageId(m, seg.seq);
      const revision = previous ? previous.revision + 1 : 1;
      version = { turn_id: id, revision, supersedes: previous ? turnMessageId(m, previous.seq) : null };
      if (seg.seq >= m.lastTurnSeq) {
        m.lastTurnSeq = seg.seq;
        m.lastTurn = {
          id, revision, seq: seg.seq, segs: seg.parts ?? [seg], text: seg.text, speaker: seg.speaker || null,
          at: this.now(), gen: m.consentGen, reopens: previous?.reopens ?? 0, sealed: previous?.sealed ?? false,
        };
      }
    }
    if (!seg.echo) this.maybeAck(m, seg, d);
    // Keep complete revisions on the transcript event lane. The channel can reconstruct an extension
    // by appending the suffix to the revision named in supersedes.
    const full = { ...seg, ...version };
    const onChannel = m.channelOpen && this.bus?.channelReady?.(m.tenant, m.channelId);
    if (!onChannel) { if (d.transcript_events !== 'never') this.emitLive(m, 'transcript', full); return; }
    if (d.transcript_events === 'always') this.emitLive(m, 'transcript', full);
    // A text forgotten meanwhile (an opt-out, a deletion) is not sent as the event after all.
    const gen = m.consentGen;
    const channel = previous ? { ...full, text: seg.text.slice(previous.text.length) } : full;
    this.incoming(m, channel).then((ok) => { if (!ok && d.transcript_events === 'auto' && gen === m.consentGen) this.emitLive(m, 'transcript', full); }, () => {});
  }

  // The names this meeting answers to, as addressed.mjs keys (kept until the names or the aliases change).
  aliases(m, d) {
    const src = JSON.stringify([m.name, m.info.selfName || null, d.name_aliases || []]);
    if (m.aliasSrc !== src) { m.aliasSrc = src; m.aliasKeys = aliasKeys({ names: [m.name, m.info.selfName].filter(Boolean), aliases: d.name_aliases || [] }); }
    return m.aliasKeys;
  }

  // A transcript segment as channels/incoming on the meeting's channel. Partials carry the seq of their final and
  // final: false (tag bosun:partial), so a wake policy can tell them apart.
  async incoming(m, seg) {
    const who = seg.speaker || null;
    const msg = {
      channelId: m.channelId, messageId: `${turnMessageId(m, seg.seq)}${seg.final ? '' : `:p${Math.round(this.now() % 1e9)}`}`, threadId: m.id,
      author: { id: who ? `speaker:${who}` : 'meeting', name: who || 'Meeting' }, timestamp: seg.at || new Date(this.now()).toISOString(),
      content: [{ type: 'text', text: seg.text }],
      metadata: {
        meeting_id: m.id, platform: m.platform.name, seq: seg.seq, start_s: seg.start_s, end_s: seg.end_s, final: !!seg.final, ...(seg.lang ? { lang: seg.lang } : {}), ...(who ? { speaker: who } : {}), ...(seg.speakers ? { speakers: seg.speakers } : {}),
        ...(seg.final && !seg.echo ? { turn_seq: seg.seq } : {}), ...(seg.final ? { addressed: !!seg.addressed } : {}), ...(seg.extends_turn ? { extends_turn: seg.extends_turn } : {}),
        ...(seg.turn_id ? { turn_id: seg.turn_id, revision: seg.revision, supersedes: seg.supersedes, text_mode: seg.supersedes ? 'append' : 'full' } : {}),
        ...(seg.merged_seqs ? { merged_seqs: seg.merged_seqs } : {}), ...(seg.held_ms !== undefined ? { held_ms: seg.held_ms } : {}), ...(seg.echo ? { echo_suspected: true } : {}),
      },
      tags: ['bosun:meeting-transcript', `bosun:meeting=${m.id}`, ...(seg.final ? [] : ['bosun:partial']), ...(seg.echo ? ['bosun:echo-suspected'] : []),
        ...(seg.final && seg.addressed ? ADDRESSED_TAGS : [])],
    };
    return this.bus.channelIncoming(m.tenant, m.channelId, [msg]);
  }

  // Acknowledgement clips for the tenant's voice now (synthesized once per voice and phrase, kept in ackCache): the
  // entries, each with clip once it is there. Started at admission and again whenever the settings changed.
  ackClips(m) {
    const d = this.settings.effective(m.tenant).values;
    let tts;
    try { tts = this.tts(m.tenant, { lang: d.ack_lang ?? undefined }); } catch { return []; }
    return d.ack_phrases.map((text) => {
      const key = JSON.stringify([tts, text]);
      let e = this.ackCache.get(key);
      if (e?.error && this.now() - e.failedAt > ACK_RETRY_MS) e = null;
      if (!e) {
        e = { text, clip: null, error: null, failedAt: 0 };
        e.ready = synthesizeWav(this.cfg, { tenant: m.tenant, text, ...tts }).then((c) => { e.clip = c; }, (err) => { e.error = oneLine(err); e.failedAt = this.now(); });
        this.ackCache.set(key, e);
        while (this.ackCache.size > ACK_CACHE) this.ackCache.delete(this.ackCache.keys().next().value);
      }
      return e;
    });
  }

  prepareAcks(m) {
    try { if (this.settings.effective(m.tenant).values.ack_on_final && m.rig?.play) this.ackClips(m); } catch {}
  }

  // A final that ends someone's turn (at least ack_min_words, ending a sentence) gets a short cached clip after
  // ack_delay_ms, unless something is being said (or the agent starts speaking meanwhile), one played within
  // ack_cooldown_s, or no clip is ready yet (never waited for).
  maybeAck(m, seg, d) {
    if (!d.ack_on_final || !m.rig?.play || m.speech || m.optedOut || (m.state !== 'admitted' && m.state !== 'recording')) return;
    const text = String(seg.text || '').trim();
    if (text.split(/\s+/).filter(Boolean).length < d.ack_min_words || !TURN_END.test(text)) return;
    if (this.now() - m.lastAck < d.ack_cooldown_s * 1000) return;
    const ready = [...new Map(this.ackClips(m).filter((e) => e.clip).map((e) => [e.text, e])).values()];
    if (!ready.length) return;
    const others = ready.filter((e) => e.text !== m.lastAckText);
    const pool = others.length ? others : ready;
    const e = pool[Math.floor(Math.random() * pool.length)];
    m.lastAck = this.now();
    m.lastAckText = e.text;
    clearTimeout(m.ackTimer);
    const gen = m.consentGen;
    m.ackTimer = setTimeout(() => {
      m.ackTimer = null;
      if (m.speech || gen !== m.consentGen || (m.state !== 'admitted' && m.state !== 'recording')) return;
      this.utter(m, { clip: e.clip, clipText: e.text, kind: 'ack' }).catch(() => {});
    }, d.ack_delay_ms);
    m.ackTimer.unref?.();
  }

  // Serialized drains also let stop/finish collect the final page changes before sealing the sidecar.
  drainSpeakers(m) {
    if (!m.platform.drainSpeakers || !m.session || m.session.disposed) return Promise.resolve();
    if (m.speakerDrain) return m.speakerDrain;
    m.speakerDrain = (async () => {
      let got = await m.platform.drainSpeakers(m.session.page, m.speakerKey).catch(() => {
        if (m.speakerTimeline) m.speakerTimeline.incomplete = true;
        return [];
      });
      if (got === null) {
        if (m.speakerTimeline) m.speakerTimeline.incomplete = true;
        m.speakerTimeline?.sample({ t: this.now(), names: [] });
        await this.page(m, (p) => m.platform.watchSpeakers(p, m.speakerKey, { self: [m.name, m.info.selfName].filter(Boolean) })).catch(() => {});
        got = [];
      }
      for (const c of got) {
        m.speakerLog.push(c);
        m.speakerTimeline?.sample(c);
        if (c.name) { m.speakersSeen = true; m.lastNamedAt = this.now(); }
      }
      const cut = this.now() - SPEAKER_LOG_MS;
      while (m.speakerLog.length > 1 && m.speakerLog[1].t < cut) m.speakerLog.shift();
    })().finally(() => { m.speakerDrain = null; });
    return m.speakerDrain;
  }

  pollSpeakers(m) {
    if (!m.platform.drainSpeakers || m.speakerTimer) return;
    m.speakerTimer = setInterval(() => {
      if (m.state !== 'ended') this.drainSpeakers(m).catch(() => {});
    }, SPEAKER_POLL_MS);
    m.speakerTimer.unref?.();
  }

  saveSpeakerTimeline(m, rec, stoppedAt) {
    if (m.timelineSaving) return m.timelineSaving;
    const timeline = m.speakerTimeline;
    if (!timeline) return Promise.resolve();
    m.timelineSaving = (async () => {
      // The input timestamp excludes ffmpeg startup; probe the finished file for the actual audio length.
      const inputAt = rec.audioStartedAt;
      const aligned = Number.isFinite(inputAt) && Math.abs(inputAt - rec.startedAt) < 60_000;
      const audioStartedAt = aligned ? inputAt : rec.startedAt;
      const seconds = m.file && !m.deleted ? await probeSeconds(m.file, 'ogg') : null;
      timeline.until = seconds === null ? stoppedAt : audioStartedAt + seconds * 1000;
      let timer;
      try {
        await Promise.race([
          (async () => { await m.speakerDrain; await this.drainSpeakers(m); })(),
          new Promise((resolve) => { timer = setTimeout(() => { timeline.incomplete = true; resolve(); }, this.speakerDrainMs); }),
        ]);
      } finally { clearTimeout(timer); }
      timeline.finish(timeline.until);
      if (m.deleted || !m.file || m.speakerTimeline !== timeline) return;
      m.recMs = (seconds ?? Math.max(0, (stoppedAt - audioStartedAt) / 1000)) * 1000;
      const data = timeline.snapshot({ meeting_id: m.id, platform: m.platform.name, audioStartedAt,
        recording_seconds: m.recMs / 1000, alignment: aligned ? 'pulse-input-timestamp' : 'estimated-recorder-start',
        duration_source: seconds === null ? 'wall-clock-estimate' : 'audio-probe' });
      const file = speakerFile(m.file);
      if (fs.existsSync(`${recordingBase(m.file)}.deleted`)) return;
      fs.writeFileSync(file, JSON.stringify(data) + '\n', { mode: 0o600 });
      fs.chmodSync(file, 0o600);
      m.speakerTimelineCount = data.intervals.length;
      m.speakerTimeline = null; // ended meetings retain only the count; the full timeline lives on disk
    })();
    return m.timelineSaving;
  }

  timelineCount(m) {
    if (!m.speakerTimeline) return m.speakerTimelineCount || 0;
    return m.speakerTimeline.count(this.now());
  }

  // The speaker of a segment: who the page showed speaking longest while it was said (its audio times as wall clock,
  // from when the transcript sent that audio), 300 ms earlier included. {speaker, speakers (all of them, when more
  // than one)} or {} when nobody was shown. open: a partial, still being said (up to now).
  speakerFor(m, seg, { open = false } = {}) {
    const t = m.transcript, log = m.speakerLog;
    if (!t?.wallAt || !log.length) return {};
    const a = t.wallAt(seg.start_s), b = open ? this.now() : t.wallAt(seg.end_s);
    if (a === null || b === null) return {};
    return this.speakersIn(m, a - 300, b);
  }

  // Who the page showed speaking between from and until (wall clock): {speaker: the one shown longest, speakers} or {}.
  speakersIn(m, from, b) {
    const log = m.speakerLog, until = Math.max(b, from + 1);
    const time = new Map();
    for (let i = 0; i < log.length; i++) {
      const s = Math.max(log[i].t, from), e = Math.min(log[i + 1]?.t ?? this.now(), until);
      if (e > s && log[i].name) time.set(log[i].name, (time.get(log[i].name) || 0) + e - s);
    }
    if (!time.size) return {};
    const names = [...time].sort((x, y) => y[1] - x[1]).map(([n]) => n);
    return { speaker: names[0], ...(names.length > 1 ? { speakers: names } : {}) };
  }

  async tick(m) {
    const s = await this.page(m, (p) => m.platform.state(p, { admitted: true }));
    if (s === 'ended' || s === 'removed') {
      // An objection already in the chat counts before the recording is kept: the page usually still holds it.
      await this.pollChat(m).catch(() => {});
      if (m.state === 'ended') return;
      return this.finish(m, s === 'ended' ? 'meeting-ended' : 'removed');
    }
    await this.pollChat(m);
    if (m.state === 'ended') return;
    const n = await this.page(m, (p) => m.platform.participants(p));
    m.participants = n;
    if (n !== null && n <= 1) {
      // The first participant and the last departure have independent timers.
      m.aloneSince ??= this.now();
      if (this.now() - m.aloneSince > 1000 * (m.othersSeen ? m.aloneLeaveSec : m.firstJoinerWaitSec)) return this.finish(m, 'alone');
    } else {
      m.aloneSince = null;
      if (n !== null && n > 1) m.othersSeen = true;
    }
  }

  // The announcement, by mode: 'chat' to everyone, or to the host where the chat can't reach everyone; 'host' to the
  // host only; 'none' to nobody (the caller answers for it). Recording goes ahead whatever came of it: m.announced says
  // where it went (sent_to everyone | host | none | failed) and why not further (failures: [{to, reason, error}]), and
  // an outcome short of the mode asked for is a bosun:meeting-announce event. Later posts (meeting_chat_send, the
  // opt-out confirmation) go where the announcement went.
  async announce(m) {
    try { await this.sendAnnouncement(m); } finally { m.announceDone.resolve(); }
  }

  async sendAnnouncement(m) {
    const a = m.announced;
    if (m.announceMode === 'none') { a.sent_to = 'none'; return; }
    const targets = m.announceMode === 'host' ? ['host'] : ['everyone', 'host'];
    for (const to of targets) {
      try {
        await this.page(m, async (p) => { for (const t of m.announce) await this.say(m, p, t, { to }); });
        a.sent_to = m.chatTo = to;
        break;
      } catch (e) {
        if (m.state === 'ended' || m.ac.signal.aborted) return;
        a.failures.push({ to, reason: e?.code || 'send-failed', error: oneLine(e) });
      }
    }
    a.sent_to ??= 'failed';
    if (a.sent_to !== targets[0]) {
      const first = a.failures[0];
      this.emit(m, 'announce', { mode: m.announceMode, sent_to: a.sent_to, reason: first.reason, error: first.error, failures: a.failures });
    }
  }

  // Posts in the chat (to: everyone, or the host) and remembers it, so the copy that shows up in the chat panel is
  // recognized as ours.
  async say(m, page, text, { to = m.chatTo } = {}) {
    // Remembered as the chat panel's copy will be read (pollChat cleans every bubble: a leading "14:00:" and the
    // panel's control labels go), or a post that starts with a time would come back as someone else's message, and
    // "14:00: stop recording and wrap up" would opt Bosun out of its own meeting.
    const sent = cleanChatText(text) || text.trim();
    const e = m.echoes.get(sent) || { count: 0, until: 0, norm: normalize(sent) };
    m.echoes.set(sent, { ...e, count: e.count + 1, until: this.now() + ECHO_MS }); // see withoutOwn
    m.pendingOwn.push(sent);
    if (m.pendingOwn.length > 50) m.pendingOwn.shift();
    // The chat already failed to open once (at the join): a short second try, so the recording is not held up long.
    await m.platform.sendChat(page, text, { selfName: m.info.selfName || m.name, names: [m.name], to, ...(m.chatError ? { openTimeoutMs: 5000 } : {}) })
      .catch((e) => { if (CHAT_BROKEN.includes(e?.code)) m.chatError = oneLine(e, 500); throw e; });
    m.chatError = null; // the chat works after all
  }

  // What is left of a message once Bosun's own posts are taken out of it (live Meet shows our messages with no sender,
  // inside UI text, and may render one twice: as sent, then again under a new id once confirmed). Only for a message
  // without a participant's name on it: a named participant's message is always judged whole.
  // - A whole-message copy of a post is ours within ECHO_MS of posting, however often the panel renders it, and at any
  //   time if the post is long (ECHO_LONG).
  // - Inside a larger message, only a long post (ECHO_LONG) is taken out, as whole words and only as often as Bosun
  //   posted it; every copy recognised as ours, by either ledger, uses one up. A short post ("recording", "No") is
  //   ours only as a whole copy, so it never takes words out of someone's "please stop recording"; the same short
  //   words written by someone later are heard.
  // Taking out, not dropping: a message that pastes our announcement and adds "please stop recording" keeps it.
  withoutOwn(m, text) {
    const whole = normalize(text);
    for (const e of m.echoes.values()) {
      if (e.norm === whole && (this.now() <= e.until || e.norm.length >= ECHO_LONG)) { this.retire(m, e); return ''; }
    }
    const flat = (t) => String(t).replace(/[‘’ʼ]/g, "'").replace(/[“”„]/g, '"');
    let rest = flat(text);
    for (const [sent, e] of [...m.echoes].sort((a, b) => b[0].length - a[0].length)) {
      if (e.count <= 0 || e.norm.length < ECHO_LONG) continue;
      const words = flat(sent).trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      if (!words.length) continue;
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${words.join('\\s+')}(?![\\p{L}\\p{N}])`, 'iu');
      while (e.count > 0 && re.test(rest)) { rest = rest.replace(re, ' '); this.retire(m, e); }
    }
    return rest;
  }

  // One of Bosun's posts was seen: both ledgers (echoes, and pendingOwn for copies labelled as ours) let it go once.
  retire(m, e) {
    e.count = Math.max(0, e.count - 1);
    const i = m.pendingOwn.findIndex((t) => normalize(t) === e.norm);
    if (i >= 0) m.pendingOwn.splice(i, 1);
  }

  // Ours only if we just sent exactly this text AND the chat shows it as from us; each sent message matches once.
  // A participant named "You" or after the bot, or repeating something the bot said, is not taken for the bot.
  own(m, msg) {
    const sender = (msg.sender || '').trim(), text = (msg.text || '').trim();
    if (!(SELF_SENDERS.test(sender) || sender === m.name || (m.info.selfName && sender === m.info.selfName))) return false;
    const i = m.pendingOwn.indexOf(text);
    if (i < 0) return false;
    m.pendingOwn.splice(i, 1);
    const e = m.echoes?.get(text); // the same post can't be taken out of a later senderless message as well
    if (e) e.count = Math.max(0, e.count - 1);
    return true;
  }

  async pollChat(m) {
    let msgs = await this.page(m, (p) => m.platform.drainChat(p, m.chatKey));
    if (msgs === null) { // the page was replaced (Meet re-rendered): watch again
      await this.page(m, (p) => m.platform.watchChat(p, m.chatKey));
      msgs = [];
    }
    for (const raw of msgs) {
      // The bubble's text and sender without the UI around them (times, pin control).
      const msg = { ...raw, text: cleanChatText(raw.text), sender: cleanSender(raw.sender) };
      if (!msg.text || m.chatTexts.get(msg.id) === msg.text) continue;
      const edited = m.chatTexts.has(msg.id); // the panel filled in or changed a message after it first appeared
      m.chatTexts.set(msg.id, msg.text);
      if (m.chatTexts.size > 2 * MAX_CHAT) m.chatTexts.delete(m.chatTexts.keys().next().value);
      if (!edited && this.own(m, msg)) continue;
      // A participant's own name on it: theirs, judged whole. Otherwise only what is not Bosun's own words; nothing
      // left means it was our own message (no event, never an objection).
      const named = !!msg.sender && !SELF_SENDERS.test(msg.sender) && msg.sender !== m.name && msg.sender !== m.info.selfName;
      const rest = named ? msg.text : this.withoutOwn(m, msg.text);
      if (!normalize(rest)) continue;
      // Whether the message names the agent, as a transcript final does (judged on what is not Bosun's own words).
      // Never in the way of the objection check below: settings that cannot be read leave the message unmarked.
      let addressed = false;
      try { addressed = isAddressed(rest, this.aliases(m, this.settings.effective(m.tenant).values)); } catch (e) { console.error(`bosun meeting ${m.id}: chat addressed: ${oneLine(e)}`); }
      const entry = { seq: ++m.chatSeq, at: new Date(this.now()).toISOString(), sender: msg.sender || null, text: msg.text, addressed, ...(edited ? { edited: true } : {}) };
      m.chat.push(entry);
      if (m.chat.length > MAX_CHAT) m.chat.shift();
      this.emit(m, 'chat', { sender: entry.sender, text: entry.text, addressed, ...(edited ? { edited: true } : {}) });
      if (m.optOutMode === 'on' && !m.optedOut && matchOptOut(rest)) await this.optOut(m, entry);
      if (m.state === 'ended') return;
    }
  }

  // Someone asked not to be recorded: stop, delete, confirm in the chat, tell the agent, leave (or stay, unrecorded).
  async optOut(m, msg) {
    m.optedOut = { sender: msg.sender, text: msg.text, at: msg.at };
    m.noRecord = true;
    // Nothing automatic any more: no acknowledgement, no channel (the transcript it carried stops), and channel text
    // still waiting is dropped. The agent can still speak (meeting_speak).
    m.consentGen++;
    m.channelGen++;
    clearTimeout(m.ackTimer);
    m.ackTimer = null;
    clearTimeout(m.hold?.timer);
    m.hold = null; // a turn still held is forgotten with the transcript, and one given can't be reopened
    m.lastTurn = null;
    m.specStreams.clear();
    this.closeChannel(m);
    m.prepared.clear();
    // An acknowledgement or text from the channel, preparing or playing (also an acknowledgement still playing out
    // behind a reply): ended now, and the microphone muted again, without waiting for its synthesis.
    this.stopAck(m).catch(() => {});
    const u = m.speech;
    if (u && (u.kind === 'ack' || u.kind === 'stream')) {
      Object.assign(u, { cancelled: true, stopped: true });
      u.pieces.length = 0;
      u.player?.stop();
      this.endUtterance(m, u, 'interrupted', null).catch(() => {});
    }
    // Both at once: the recording (stopped, deleted) and the live transcript (stopped, its text forgotten).
    const [, live] = await Promise.all([this.stopRecording(m, { del: true }), this.stopTranscript(m, 'opted-out', { clear: true })]);
    await this.page(m, (p) => this.say(m, p, live || m.live ? CONFIRM_DELETED_LIVE : CONFIRM_DELETED)).catch(() => {});
    this.emit(m, 'optout', { sender: msg.sender, text: msg.text, left: m.leaveOnOptOut });
    if (m.leaveOnOptOut) await this.finish(m, 'opted-out');
  }

  // A graceful stop still in progress (m.stopping) is escalated to a kill when a deletion comes in meanwhile.
  async stopRecording(m, { del = true } = {}) {
    const rec = m.rec || m.stopping;
    const stoppedAt = this.now();
    if (m.rec) {
      m.rec = null;
      m.recMs += this.now() - rec.startedAt;
      if (m.state === 'recording') transition(m, 'admitted');
    }
    // A deletion unlinks the file first, then stops the recorder (which holds it open): a crash in between leaves no
    // file for the next run to serve (recordingFile looks at the disk).
    // Whatever fails on the way (the marker on a full disk), the recorder is still stopped and the meeting is still
    // marked deleted: an objection must never end with the recording kept and served.
    let unmarked = false;
    if (del && m.file) {
      this.links.revoke(m.tenant, m.id);
      m.deleted = true;
      try { this.forget(m.tenant, m.id); } catch { unmarked = true; }
      m.file = null; m.videoFile = null;
    }
    const videoStopped = this.stopVideo(m, { del });
    if (rec) {
      m.stopping = rec;
      try {
        await (del ? rec.kill() : rec.stop());
        // Without the marker nothing stops a file the recorder wrote meanwhile from being served: remove it again
        // now that the recorder is gone.
        if (unmarked) { try { this.forget(m.tenant, m.id); } catch (e) { console.error(`bosun meeting ${m.id}: the deletion marker could not be written (${e.code || 'error'}); the recording files were removed`); } }
        if (!del) await this.saveSpeakerTimeline(m, rec, stoppedAt).catch((e) => { m.speakerTimelineError = oneLine(e); });
      } finally { if (m.stopping === rec) m.stopping = null; }
    }
    await videoStopped;
    let bytes = null;
    if (m.file) bytes = fs.statSync(m.file, { throwIfNoEntry: false })?.size ?? null;
    return { stopped: !!rec, deleted: del && m.deleted, ...(bytes !== null ? { bytes } : {}) };
  }

  // Leave and clean up. Idempotent; every path ends here (leave, end, removal, alone, opt-out, error, shutdown).
  finish(m, reason, error = null) {
    if (m.finishing) return m.finishing;
    m.finishing = (async () => {
      m.reason = reason;
      if (error) m.error = typeof error === 'string' ? error : oneLine(error);
      const wasIn = !!m.admittedAt;
      if (m.state !== 'ended') m.state = 'ended';
      m.endedAt = this.now();
      m.ac.abort();
      m.joined.resolve();
      m.announceDone.resolve();
      clearInterval(m.speakerTimer);
      clearTimeout(m.ackTimer);
      // What the transcript still had committed, and a turn still held, go to the agent before the channel closes.
      const stoppingTranscript = this.stopTranscript(m, 'ended').catch(() => {});
      try { this.flushHold(m); } catch {}
      this.closeChannel(m);
      await Promise.all([
        this.stopRecording(m, { del: false }).catch(() => {}),
        stoppingTranscript,
        this.endSpeech(m).catch(() => {}),
      ]);
      if (m.session) {
        if (!m.session.disposed && wasIn && reason !== 'meeting-ended' && reason !== 'removed') {
          await Promise.race([this.page(m, (p) => m.platform.leave(p)).catch(() => {}), sleep(5000)]);
        }
        // A crash or context close can have started disposal before the meeting ended.
        await this.manager.dispose(m.session, 'meeting-ended').catch(() => {});
      }
      await m.rig?.close().catch(() => {});
      const bytes = m.file ? fs.statSync(m.file, { throwIfNoEntry: false })?.size ?? 0 : 0;
      this.active.delete(m.id);
      this.ended.set(m.id, m);
      // The last 50 ended meetings of each tenant: one tenant's meetings never push another's out.
      const mine = [...this.ended.values()].filter((x) => x.tenant === m.tenant);
      if (mine.length > 50) this.ended.delete(mine[0].id);
      this.emit(m, 'ended', {
        reason, ...(m.error ? { error: m.error } : {}),
        duration_s: Math.round(((m.endedAt - (m.admittedAt ?? m.endedAt))) / 1000),
        recording: m.file && bytes ? { path: m.file, bytes, mime_type: recordingMime(m.file), ...(m.videoFile ? { video: { path: m.videoFile, bytes: fs.statSync(m.videoFile, { throwIfNoEntry: false })?.size ?? 0 } } : {}), seconds: Math.round(m.recMs / 1000), next: `call recording_get { meeting_id: "${m.id}" }` } : null,
        bytes, speaker_timeline: { intervals: this.timelineCount(m), ...(m.speakerTimelineError ? { error: m.speakerTimelineError } : {}) },
      });
    })();
    return m.finishing;
  }

  view(m) {
    const iso = (t) => (t ? new Date(t).toISOString() : null);
    const recMs = m.recMs + (m.rec ? this.now() - m.rec.startedAt : 0);
    const bytes = m.file ? fs.statSync(m.file, { throwIfNoEntry: false })?.size ?? 0 : null;
    return {
      meeting_id: m.id, platform: m.platform.name, url: m.url, state: m.state, ...(m.info.joinedAs ? { joined_as: m.info.joinedAs } : {}),
      ...(m.info.warning ? { warning: m.info.warning } : {}),
      ...(m.reason ? { reason: m.reason } : {}), ...(m.error ? { error: m.error } : {}),
      participants: m.participants, alone_leave_sec: m.aloneLeaveSec, first_joiner_wait_sec: m.firstJoinerWaitSec,
      recording_seconds: Math.round(recMs / 1000),
      video: { on: !!m.videoRec, fps: m.videoFps ?? 2, bytes: m.videoFile ? fs.statSync(m.videoFile, { throwIfNoEntry: false })?.size ?? 0 : 0, ...(m.videoError ? { error: m.videoError } : {}) },
      speaker_timeline: { intervals: this.timelineCount(m), ...(m.speakerTimelineError ? { error: m.speakerTimelineError } : {}) },
      recording: m.file ? { path: m.file, bytes, ...(m.state === 'ended' && bytes ? { next: `call recording_get { meeting_id: "${m.id}" }` } : {}) } : m.deleted ? 'deleted' : null,
      ...(m.recError ? { recording_error: m.recError } : {}),
      ...(m.optedOut ? { opted_out: { sender: m.optedOut.sender, at: m.optedOut.at } } : {}),
      meeting_settings: m.meetingSettings,
      optout: { mode: m.optOutMode, source: m.meetingSettings.optout_detection.source },
      announce: { mode: m.announceMode, source: m.meetingSettings.announce.source, sent_to: m.announced.sent_to, ...(m.announced.failures.length ? { reason: m.announced.failures[0].reason, failures: m.announced.failures } : {}) },
      ...(m.chatError ? { chat_error: m.chatError } : {}),
      ...(m.live ? { live_transcript: m.transcript ? m.transcript.status() : { state: m.transcriptError ? 'unavailable' : m.state === 'ended' || m.noRecord ? 'off' : 'not-started', ...(m.transcriptError ? { error: m.transcriptError } : {}) } } : {}),
      ...(m.speech ? { speaking: { utterance_id: m.speech.id, ...(m.speech.kind !== 'speak' ? { kind: m.speech.kind } : {}), state: m.speech.state, ...(m.speech.seconds ? { duration_s: m.speech.seconds } : {}) } } : {}),
      ...(m.muteError && m.state !== 'ended' ? { ...(m.speechUnmuted ? { mic_open: true } : {}), mute_error: `the microphone may still be on: ${m.muteError}` } : {}),
      ...(m.channelId ? { channel: { id: m.channelId, open: m.channelOpen, ...(m.channelOpen ? { registered: !!this.bus?.channelReady?.(m.tenant, m.channelId) } : {}), published: m.channelMsgs } } : {}),
      ...(m.acks ? { acks: m.acks } : {}), ...(m.bargeIns ? { barge_ins: m.bargeIns } : {}),
      ...(Object.keys(m.overrides || {}).length ? { settings: m.overrides } : {}),
      ...(m.speculative ? { speculative: { sentences: m.specSpoken, cancelled: m.specCancelled } } : {}), ...(m.turnsExtended ? { turns_extended: m.turnsExtended } : {}), ...(m.publishesDropped ? { publishes_dropped: m.publishesDropped } : {}),
      ...(m.platform.drainSpeakers && m.admittedAt ? { speaker_labels: m.speakersSeen ? 'seen' : 'none-seen' } : {}),
      chat_messages: m.chatSeq, joined_at: iso(m.createdAt), admitted_at: iso(m.admittedAt), ended_at: iso(m.endedAt),
    };
  }

  status(tenant, id) {
    if (id) return this.view(this.get(tenant, id));
    return [...this.active.values(), ...this.ended.values()].filter((m) => m.tenant === tenant).map((m) => this.view(m));
  }

  chatRead(tenant, id, since = 0) {
    const m = this.get(tenant, id);
    return { meeting_id: id, state: m.state, messages: m.chat.filter((c) => c.seq > since) };
  }

  async chatSend(tenant, id, text) {
    const m = this.get(tenant, id);
    if (m.state !== 'admitted' && m.state !== 'recording') throw new Error(`meeting ${id} is ${m.state}; chat is available once admitted`);
    await m.announceDone.p; // where the announcement went decides where this goes
    if (m.state === 'ended') throw new Error(`meeting ${id} is ended`);
    await this.page(m, (p) => this.say(m, p, text));
    return { sent: true };
  }

  // Also before recording has started: the meeting then never records. The live transcript stops with it (its text is
  // forgotten too when the recording is deleted).
  async stopRecordingTool(tenant, id, del = true) {
    const m = this.get(tenant, id);
    m.noRecord = true;
    if (!m.rec && !m.stopping && !m.videoRec && !m.videoStopping) m.videoReserved = false;
    const live = await this.stopTranscript(m, 'stopped', { clear: del });
    if (!m.rec && !m.stopping && !(del && m.file)) return { stopped: false, deleted: false, recording_disabled: true, ...(m.live ? { live_transcript_stopped: live } : {}), state: m.state };
    const r = await this.stopRecording(m, { del });
    return { ...r, recording_disabled: true, ...(m.live ? { live_transcript_stopped: live } : {}), state: m.state };
  }

  // Finals of the live transcript so far (seq > since).
  transcript(tenant, id, since = 0) {
    const m = this.get(tenant, id);
    if (!m.live) throw new Error(`meeting ${id} has no live transcript (meeting_join with live_transcript: true)`);
    return { meeting_id: id, state: m.state, live_transcript: this.view(m).live_transcript, segments: m.transcript ? m.transcript.since(since) : [] };
  }

  inCall(m, what) {
    if (m.state !== 'admitted' && m.state !== 'recording') throw new Error(`meeting ${m.id} is ${m.state}; ${what} is possible once admitted`);
  }

  // What a call leaves out of backend, voice and model: the tenant's speech settings, then the environment, then
  // Bosun's defaults.
  tts(tenant, { backend, voice, model, lang } = {}) {
    const { values: d, elevenlabs, warning } = this.settings.effective(tenant);
    if (elevenlabs && (backend === 'elevenlabs' || (backend == null && warning))) {
      return { backend: 'supertonic', voice: d.supertonic_voice ?? undefined, lang, warning: ELEVENLABS_FALLBACK };
    }
    backend ??= d.backend;
    if (model !== undefined && backend !== 'elevenlabs') throw new Error('model is an ElevenLabs model id: only with backend "elevenlabs"');
    model ??= d.elevenlabs_model;
    voice ??= (backend === 'elevenlabs' ? d.elevenlabs_voice : d.supertonic_voice) ?? undefined;
    return { backend, voice, model, lang };
  }

  // Plays text (synthesized: supertonic, or elevenlabs; what the call leaves out: speech settings) or an uploaded audio file into the meeting's microphone. The
  // microphone is unmuted for it and muted again after (autoMute; a microphone that was on stays on). Text is
  // synthesized a sentence at a time: the first one plays as soon as it is there, the rest is added while it plays.
  // Returns once all of it is synthesized (wait: once it has played). A second utterance while one plays is refused
  // unless interrupt (an acknowledgement playing is no reason: it plays out first).
  async speak(tenant, id, { text, audioFileId, voice, lang, backend, model, autoMute = true, interrupt = false, wait = false }) {
    const m = this.get(tenant, id);
    const tts = this.tts(tenant, { backend, voice, model, lang });
    this.inCall(m, 'speaking');
    await m.announceDone.p; // nothing is said before the announcement went out
    this.inCall(m, 'speaking');
    if (!m.rig?.play) throw new Error('this audio backend cannot play into the meeting');
    if (!text === !audioFileId) throw new Error('pass text or audio_file_id (one of them)');
    const prev = m.speech;
    if (prev && !interrupt && prev.kind !== 'ack') throw new Error(`already speaking (utterance ${prev.id}); meeting_stop_speaking first, or pass interrupt: true`);
    m.answeredSeq = Math.max(m.answeredSeq, m.lastTurnSeq); // the agent answers: the turn is no longer reopened
    return this.utter(m, { text, audioFileId, ...tts, autoMute, interrupt, wait });
  }

  // One utterance into the microphone. kind: 'speak' (meeting_speak), 'stream' (text published to the meeting's channel:
  // open, so more text is added while it plays, until it has played out with nothing new), 'ack' (a cached clip).
  // m.speech is this utterance from the start (synchronously), so what comes next sees it.
  // whole: the text is one piece (a sentence synthesized ahead as it is).
  async utter(m, { text, audioFileId, clip, clipText, backend, voice, lang, model, warning, autoMute = true, interrupt = false, wait = false, kind = 'speak', open = false, whole = false }) {
    if (kind !== 'ack') { clearTimeout(m.ackTimer); m.ackTimer = null; } // the agent speaks: no acknowledgement now
    const prev = m.speech;
    const t0 = this.now();
    const consent = m.consentGen; // an opt-out meanwhile stops automatic speech (stream, ack) before it plays
    const pieces = text ? (whole ? [String(text).trim()] : splitSpeech(text, { group: !(kind === 'stream' && this.prepareOn(m)) })) : null;
    // taken: pieces taken up for synthesis so far (the first one at once): the piece at pieces[i] is number taken + i.
    const u = { id: `u${++m.speechSeq}`, kind, state: 'preparing', player: null, autoMute, cancelled: false, seconds: 0, t0, open: !!(text && open), pieces: pieces ? pieces.slice(1) : [], wake: null,
      head: pieces ? pieces[0] : undefined, taken: 1, owners: new Map() }; // owners: piece number -> {st, i} of a speculative stream
    u.finished = new Promise((r) => { u.finish = r; });
    m.speech = u;
    // The previous utterance stops without muting: this one takes the microphone over (m.speechUnmuted: whether
    // speaking turned it on, so that the last utterance mutes it again). An acknowledgement already playing plays out
    // (it is short) and this one starts right after it; one still waiting for the microphone never plays.
    let after = null;
    if (prev) {
      if (prev.kind === 'ack' && prev.player && !interrupt) after = m.ackPlaying = prev; // still reachable (stopAck) while it plays out
      else { prev.cancelled = true; prev.wake?.(); await prev.player?.stop(); }
    }
    if (!after) await this.stopAck(m); // an acknowledgement still playing behind the one replaced now stops too
    if (!autoMute) m.speechUnmuted = false; // the agent handles the microphone itself now
    const first = (async () => {
      if (clip) return clip;
      if (text) return this.synth(m, { text: pieces[0], backend, voice, lang, model });
      const f = this.manager.uploads?.use(m.tenant, [audioFileId], m.session.id)[0];
      if (!f) throw new Error('uploads are off on this Bosun (FEATURES_UPLOADS=0)');
      const format = audioFormat(f.file);
      if (!format) throw new Error(`file ${audioFileId} is not WAV, Ogg, FLAC, MP3, M4A or WebM audio`);
      const seconds = await probeSeconds(f.file, format);
      if (seconds === null) throw new Error(`file ${audioFileId} is not audio ffmpeg can read`);
      return { file: f.file, format, seconds };
    })();
    // The microphone goes on while the first audio is prepared.
    // Speaking owns the unmute when it clicked the microphone on (also when the click half-worked: it is muted again). An
    // utterance that ended meanwhile (stopped) mutes again here what it turned on, unless another one speaks now.
    const mic = autoMute ? this.page(m, async (p) => {
      if (u.ending) return;
      let r;
      // A click that turned it on (also one whose check then failed) is owned by this utterance while it is the one
      // speaking, or handed to the one that took over if that one mutes after itself; otherwise (stopped meanwhile, or
      // taken over by one that leaves the microphone alone) it is muted again right here.
      const own = async () => {
        m.speechUnmuted = true;
        if ((m.speech === u && !u.ending) || (m.speech && m.speech !== u && m.speech.autoMute)) return;
        if (!m.speech) await this.muteAgain(m, p); // its result is out already: meeting_status shows a failure
        else m.speechUnmuted = false; // the one speaking now handles the microphone itself (auto_mute false)
      };
      try { r = await m.platform.setMic(p, true); } catch (e) { if (e.clicked) await own(); throw e; }
      if (r.changed) await own();
    }) : Promise.resolve(null);
    const [a, b] = await Promise.allSettled([first, mic]);
    if (after) await Promise.race([after.player.done, sleep(after.seconds * 1000 + 2000)]);
    const prepMs = this.now() - t0;
    if (kind !== 'speak' && consent !== m.consentGen) u.cancelled = true;
    const fail = a.status === 'rejected' ? a.reason : b.status === 'rejected' ? b.reason : u.cancelled || m.speech !== u ? new Error('stopped before it played')
      : m.state !== 'admitted' && m.state !== 'recording' ? new Error(`meeting ${m.id} is ${m.state}`) : null;
    if (fail) {
      const r = await this.endUtterance(m, u, u.cancelled ? 'interrupted' : 'failed', fail, { t0 });
      if (u.cancelled) return r;
      throw new Error(`nothing was said: ${oneLine(fail)}${text && warning ? ` (${warning})` : ""}`);
    }
    const head = a.value;
    const pcm = !!(text || clip);
    u.player = m.rig.play(pcm ? { pcm: head.pcm } : { file: head.file, format: head.format });
    if (pcm) u.player.write(head.data);
    u.state = 'speaking';
    u.startedAt = this.now();
    u.seconds = head.seconds;
    // What a barge-in counts from: the words of the open segment already heard when this started playing.
    u.base = { seq: m.partialNow?.seq ?? 0, n: words(m.partialNow?.text).length };
    // When each piece plays (ms from the start), for what was said of it when it is cut off.
    u.timeline = text || clipText ? [{ text: text ? pieces[0] : clipText, start: 0, end: head.seconds * 1000, no: 0 }] : null;
    m.lastSpokeAt = u.startedAt;
    u.player.done.then((ok) => this.endUtterance(m, u, u.cancelled ? 'interrupted' : ok ? 'done' : 'failed', ok || u.cancelled ? null : new Error(u.player.error() || 'playback failed'), { t0, tail: ok }));
    // The rest, synthesized while the piece before plays (in the voice the first one got). gapMs: the longest silence
    // between pieces, when a piece was written after what was written before it had played (playEnd: when that is,
    // in ms from the start of playback, so a little later than the real one). An open utterance waits for more text
    // until what it has written has played out (STREAM_IDLE_MS more).
    let error = null, gapMs = 0, playEnd = head.seconds * 1000, count = 1;
    u.playEnd = playEnd;
    if (text) {
      for (let piece; (piece = await this.nextPiece(m, u, () => playEnd)) !== null;) {
        const no = u.taken - 1;
        if (!piece.trim()) continue; // taken back (specCut)
        u.synthPiece = piece;
        u.synthNo = no;
        const w = await this.synth(m, { text: piece, backend, voice: head.voice ?? voice, lang, model }).catch((e) => { error = e; return null; });
        if (!w || u.cancelled || u.state !== 'speaking') break;
        u.synthPiece = null;
        const owner = u.owners.get(no);
        if (owner && owner.i >= owner.st.stopAt) continue; // its stream took it back meanwhile
        if (w.pcm.rate !== head.pcm.rate || w.pcm.channels !== head.pcm.channels) { error = new Error(`${backend} changed its audio format mid-text`); break; }
        const at = this.now() - u.startedAt;
        gapMs = Math.max(gapMs, Math.round(at - playEnd));
        const from = Math.max(at, playEnd);
        playEnd = from + w.seconds * 1000;
        u.timeline.push({ text: piece, start: from, end: playEnd, no });
        u.playEnd = playEnd;
        u.player.write(w.data);
        u.seconds += w.seconds;
        count++;
      }
      u.open = false;
    }
    if (pcm) u.player.end();
    // Playback that doesn't end when it should (ffmpeg stuck) is cut off, and the microphone muted again. Counted from
    // now, when all of it is written: waiting for the synthesis paused the audio, so what played so far isn't known.
    if (!u.ending) {
      u.watchdog = setTimeout(() => { if (!u.ending) { u.cancelled = true; u.player.stop(); this.endUtterance(m, u, 'failed', new Error('playback did not end in time')); } },
        u.seconds * 1000 + this.speechGraceMs);
      u.watchdog.unref?.();
    }
    const started = {
      meeting_id: m.id, utterance_id: u.id, speaking: u.state === 'speaking', duration_s: Math.round(u.seconds * 100) / 100, source: clip ? 'ack' : text ? backend : 'file',
      ...(head.voice ? { voice: head.voice } : {}), ...(text && backend === 'elevenlabs' ? { model } : {}), ...(text ? { pieces: count } : {}),
      ...(text && warning ? { warning } : {}),
      prepare_ms: prepMs, start_ms: u.startedAt - t0, ...(text ? { synth_ms: this.now() - t0 } : {}), ...(count > 1 ? { gap_ms: gapMs } : {}),
      unmuted: !!m.speechUnmuted,
      ...(error ? { error: `cut short, the rest could not be synthesized: ${oneLine(error)}` } : {}),
    };
    if (!wait) return started;
    const end = await Promise.race([u.finished, sleep((u.seconds + 30) * 1000).then(() => null)]);
    return end ? { ...started, ...end, speaking: false } : { ...started, error: 'still not over 30 s after it should have ended' };
  }

  // An acknowledgement that plays out behind the reply that replaced it in m.speech: stopped.
  async stopAck(m) {
    const a = m.ackPlaying;
    m.ackPlaying = null;
    if (a && !a.ending) { a.cancelled = true; await a.player?.stop(); }
  }

  // The next piece of text an utterance plays, or null when it is over: stopped, or nothing left and (open) nothing new
  // came by STREAM_IDLE_MS after what was written has played (then it is closed: more text starts a new one).
  async nextPiece(m, u, playEnd) {
    for (;;) {
      if (u.cancelled || u.state !== 'speaking') return null;
      if (u.pieces.length) { u.taken++; return u.pieces.shift(); } // numbered as taken in the same step (specCut)
      if (!u.open) return null;
      const left = playEnd() + STREAM_IDLE_MS - (this.now() - u.startedAt);
      if (left <= 0) { u.open = false; return null; }
      await new Promise((r) => { u.wake = r; setTimeout(r, left).unref?.(); });
      u.wake = null;
    }
  }

  // Text for the meeting from its channel (channels/publish): said right away, after what is being said now; text that
  // comes while an earlier one plays is added to it (one utterance, the microphone stays on). Throws (the publish is
  // refused) when nothing can be said in this meeting now, the text is longer than PUBLISH_MAX, or more than
  // CHANNEL_BACKLOG characters from the channel are still waiting to be said.
  // whole: the text is one piece (a sentence); spec {st, i}: sentence i of speculative stream st (specCut can take it
  // back while it waits).
  sayOnChannel(m, text, { whole = false, spec = null } = {}) {
    this.inCall(m, 'speaking');
    if (!m.rig?.play) throw new Error('this audio backend cannot play into the meeting');
    const t = String(text || '').trim();
    if (!t) return;
    if (t.length > PUBLISH_MAX) throw Object.assign(new Error(`at most ${PUBLISH_MAX} characters per publish (got ${t.length}); publish shorter pieces`), { code: -32602 });
    const u = m.speech?.kind === 'stream' && m.speech.open ? m.speech : null;
    const open = u ? u.pieces.reduce((n, x) => n + x.length, 0) : 0;
    const ahead = u?.startedAt ? (u.playEnd - (this.now() - u.startedAt)) / 1000 : 0;
    if (m.channelBacklog + open + t.length > CHANNEL_BACKLOG || ahead > CHANNEL_AHEAD_S) {
      throw Object.assign(new Error(`too much is still waiting to be said in meeting ${m.id} (${m.channelBacklog + open} characters, ${Math.round(ahead)} s of audio); try again when it has caught up`), { code: -32603 });
    }
    m.channelSaid.push({ norm: normalize(t), at: this.now() });
    if (m.channelSaid.length > 50) m.channelSaid.shift();
    m.channelBacklog += t.length;
    const gen = m.channelGen;
    if (spec) spec.st.queued = (spec.st.queued || 0) + 1; // a stream with text still in the queue is never evicted
    m.channelQueue = m.channelQueue.then(() => this.channelUtter(m, t, gen, { whole, spec })).catch(() => {}).finally(() => { m.channelBacklog -= t.length; if (spec) spec.st.queued--; });
  }

  // gen: m.channelGen when the text came; an opt-out or meeting_stop_speaking since then drops it (and a speculative
  // sentence its stream took back).
  async channelUtter(m, text, gen, { whole = false, spec = null } = {}) {
    const live = () => gen === m.channelGen && (m.state === 'admitted' || m.state === 'recording') && !(spec && spec.i >= spec.st.stopAt);
    await m.announceDone.p;
    if (!live()) return;
    // A stream from the channel that still takes text (open, not stopped or ending): this is added to it.
    const appendable = (u) => u?.kind === 'stream' && u.open && !u.cancelled && !u.ending;
    const append = (u) => {
      if (spec) { const no = u.taken + u.pieces.length; spec.st.u = u; spec.st.nos[spec.i] = no; u.owners.set(no, spec); }
      u.pieces.push(...(whole ? [text] : splitSpeech(text, { group: !this.prepareOn(m) })));
      u.wake?.();
    };
    if (appendable(m.speech)) return append(m.speech);
    // Anything else being said (meeting_speak, a stream that closed or is being stopped): this follows it, and the
    // microphone is not muted in between. It waits as long as that utterance can last (its length as it grows, the
    // watchdog's grace, muting again); one that still hasn't ended then is not cut off: this text is dropped instead.
    for (let c = m.speech; c && c.kind !== 'ack' && !appendable(c); c = m.speech) {
      m.speechFollows++;
      try {
        const t0 = this.now();
        while (m.speech === c && !c.ending && this.now() - t0 < (c.seconds || 0) * 1000 + this.speechGraceMs + 30_000) await Promise.race([c.finished, sleep(500)]);
        if (m.speech === c && !c.ending) {
          this.emit(m, 'speech', { utterance_id: null, kind: 'stream', state: 'failed', played_s: 0, error: `not said: utterance ${c.id} did not end` });
          return;
        }
        await c.finished;
      } finally { m.speechFollows--; }
      // Dropped meanwhile (opt-out, meeting_stop_speaking): the microphone that utterance left on for this is muted
      // again, as the end of an utterance would (retries, mic_open and the warning when it fails).
      if (!live()) { if (!m.speech && !m.speechFollows) await this.muteAfterSpeech(m); return; }
    }
    if (appendable(m.speech)) return append(m.speech);
    let tts;
    try { tts = this.tts(m.tenant); } catch (e) { this.emit(m, 'speech', { utterance_id: null, kind: 'stream', state: 'failed', played_s: 0, error: oneLine(e) }); return; }
    // Not awaited: the utterance is m.speech at once (what comes next is added to it) and runs until it has played.
    this.utter(m, { text, ...tts, kind: 'stream', open: true, whole }).catch((e) => {
      this.emit(m, 'speech', { utterance_id: null, kind: 'stream', state: 'failed', played_s: 0, error: oneLine(e) });
    });
    if (spec && m.speech?.head === text) { spec.st.u = m.speech; spec.st.nos[spec.i] = 0; m.speech.owners.set(0, spec); }
  }

  prepareOn(m) {
    try { return !!this.settings.effective(m.tenant).values.channel_prepare_chunks; } catch { return false; }
  }

  // An utterance is over (played, interrupted, failed): the microphone is muted again if speaking turned it on (not
  // while text from the channel waits to follow it), and bosun:meeting-speech says how it ended (not for an
  // acknowledgement). A microphone that could not be muted again is also a bosun:meeting-mic-open event.
  async endUtterance(m, u, state, error, { t0 = u.t0, tail = false } = {}) {
    if (u.ending) return u.finished;
    u.ending = true;
    u.wake?.();
    clearTimeout(u.watchdog);
    if (tail) await sleep(SPEECH_TAIL_MS);
    u.state = state;
    if (m.speech === u) m.speech = null;
    if (m.ackPlaying === u) m.ackPlaying = null;
    const own = this.playedWords(u);
    if (own.length) { m.saidRecent.push({ words: new Set(own), at: this.now() }); if (m.saidRecent.length > 6) m.saidRecent.shift(); }
    // The last utterance mutes again what speaking turned on; one followed by another (interrupt) leaves it to that one.
    const muteError = u.autoMute && !m.speech && (!m.speechFollows || u.stopped) ? await this.muteAfterSpeech(m, { report: false }) : null;
    const played = u.startedAt ? Math.round((this.now() - u.startedAt) / 10) / 100 : 0;
    const r = {
      utterance_id: u.id, ...(u.kind !== 'speak' ? { kind: u.kind } : {}), state, played_s: Math.min(played, Math.round(u.seconds * 100) / 100 || played), ...(error ? { error: oneLine(error) } : {}),
      ...(muteError ? { mic_open: true, mute_error: `the microphone may still be on: ${muteError}` } : {}), total_ms: this.now() - t0,
      ...(u.bargeIn ? { barge_in: true, ...(u.bargeIn.said !== null ? { said: u.bargeIn.said } : {}), ...(u.bargeIn.speaker ? { interrupted_by: u.bargeIn.speaker } : {}) } : {}),
    };
    if (u.kind === 'ack' && u.startedAt) m.acks++;
    if ((u.startedAt || u.bargeIn) && u.kind !== 'ack') this.emit(m, 'speech', r);
    if (muteError) this.emit(m, 'mic-open', { utterance_id: u.id, mic_open: true, mute_error: muteError });
    u.finish(r);
    return r;
  }

  // Mutes again what speaking turned on (when nobody speaks and the meeting goes on): waits MUTE_WAIT_MS at most; one
  // that fails is retried in the background (keepMuting) and returned (report: also a bosun:meeting-mic-open event).
  async muteAfterSpeech(m, { report = true } = {}) {
    if (!m.speechUnmuted || m.speech || (m.state !== 'admitted' && m.state !== 'recording')) return null;
    const tried = this.page(m, (p) => this.muteAgain(m, p)).catch((e) => (m.muteError = oneLine(e)));
    const muteError = await Promise.race([tried, sleep(MUTE_WAIT_MS).then(() => `muting again took longer than ${MUTE_WAIT_MS / 1000} s`)]);
    if (muteError) {
      m.muteError ??= muteError;
      this.keepMuting(m, tried);
      if (report) this.emit(m, 'mic-open', { mic_open: true, mute_error: muteError });
    }
    return muteError;
  }

  // A microphone that speaking turned on and that did not mute again: tried again (after the try still running, first)
  // every MUTE_RETRY_MS, while nobody speaks, until it is muted, the agent takes the microphone over (meeting_mute) or
  // the meeting ends. Until then meeting_status says mic_open; retries that run out are a bosun:meeting-mic-open event
  // (gave_up).
  async keepMuting(m, first) {
    if (m.muteRetrying) return;
    m.muteRetrying = true;
    const open = () => m.muteError && m.speechUnmuted && !m.speech && (m.state === 'admitted' || m.state === 'recording');
    try {
      await first;
      for (let i = 0; i < MUTE_RETRIES && open(); i++) {
        await sleep(MUTE_RETRY_MS);
        if (!open()) break;
        await this.page(m, (p) => this.muteAgain(m, p)).catch((e) => { m.muteError = oneLine(e); });
      }
      if (open()) this.emit(m, 'mic-open', { mic_open: true, mute_error: m.muteError, gave_up: true });
    } finally { m.muteRetrying = false; }
  }

  // Mutes again what speaking turned on, inside a page operation: up to three tries, a menu left open closed in between.
  // One that fails keeps it owned (the next utterance and keepMuting try again) and is reported (m.muteError,
  // meeting_status mic_open). Returns the error or null.
  async muteAgain(m, p) {
    let err = null;
    for (let i = 0; i < 3; i++) {
      if (i) { await p.keyboard.press('Escape').catch(() => {}); await p.waitForTimeout(500).catch(() => {}); }
      // Not when someone speaks now, the meeting is over, or the microphone isn't speaking's any more (meeting_mute
      // took it over, also while this waited in the page queue).
      if (m.speech || !m.speechUnmuted || (m.state !== 'admitted' && m.state !== 'recording')) return null;
      err = await m.platform.setMic(p, false).then(() => null, (e) => oneLine(e));
      if (!err) break;
    }
    if (!err) m.speechUnmuted = false;
    m.muteError = err;
    return err;
  }

  // Barge-in: the utterance playing now stops at once (and the microphone is muted again, if speaking turned it on).
  async stopSpeaking(tenant, id) {
    const m = this.get(tenant, id);
    m.channelGen++; // text from the channel still waiting is dropped too, and an acknowledgement about to play
    for (const st of m.specStreams.values()) if (st.state === 'open') st.state = 'interrupted'; // and what a stream still sends
    clearTimeout(m.ackTimer);
    m.ackTimer = null;
    await this.stopAck(m);
    const u = m.speech;
    if (!u) return { meeting_id: id, stopped: false };
    u.cancelled = true;
    u.stopped = true; // muted again even with channel text waiting to follow (it is dropped)
    u.wake?.();
    await u.player?.stop();
    // Ended here too, should the player never report its end; the answer waits for the microphone at most 12 s.
    this.endUtterance(m, u, 'interrupted', null);
    const r = await Promise.race([u.finished, sleep(12_000).then(() => ({ utterance_id: u.id, state: 'interrupted', error: 'the microphone was still being muted' }))]);
    return { meeting_id: id, stopped: true, ...r };
  }

  async endSpeech(m) {
    await this.stopAck(m);
    const u = m.speech;
    if (!u) return;
    u.cancelled = true;
    u.wake?.();
    m.speechUnmuted = false; // the meeting is ending
    await u.player?.stop();
  }

  // on: true mutes, false unmutes. Muting while an utterance plays cuts it off for the meeting (it keeps playing into a
  // muted microphone) and keeps the microphone muted after.
  async mute(tenant, id, on) {
    const m = this.get(tenant, id);
    this.inCall(m, on ? 'muting' : 'unmuting');
    await m.announceDone.p;
    this.inCall(m, on ? 'muting' : 'unmuting');
    // The agent decides now: speaking leaves the microphone as it is. Said inside the page operation, so that a retry of
    // muting again queued behind it (keepMuting) already sees it.
    const r = await this.page(m, async (p) => {
      const s = await m.platform.setMic(p, !on);
      m.speechUnmuted = false;
      m.muteError = null;
      return s;
    });
    return { meeting_id: id, muted: r.state === 'off' };
  }

  async raiseHand(tenant, id, on) {
    const m = this.get(tenant, id);
    this.inCall(m, 'raising a hand');
    const r = await this.page(m, (p) => m.platform.setHand(p, on));
    return { meeting_id: id, hand_raised: r.state === 'on' };
  }

  async leave(tenant, id) {
    const m = this.get(tenant, id);
    await this.finish(m, 'left');
    return this.view(m);
  }

  // The finished recording of the tenant's meeting (also one of an earlier run, not in memory any more): its file and
  // size. Not another tenant's, not while it is being written, not a deleted one.
  recordingFile(tenant, id) {
    if (!ID_RE.test(String(id))) throw new Error(`no recording for meeting ${id}`);
    const m = this.active.get(id) || this.ended.get(id);
    if (m && m.tenant !== tenant) throw new Error(`no recording for meeting ${id}`);
    if (m && (m.rec || m.stopping || m.videoRec || m.videoStopping) && this.active.has(id)) throw new Error(`meeting ${id} is still recording; call recording_get once it has ended (meeting_leave) or its recording was stopped without delete`);
    const file = this.file(tenant, id);
    if (m?.deleted || fs.existsSync(`${recordingBase(file)}.deleted`)) throw new Error(`the recording of meeting ${id} was deleted`);
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st?.size) throw new Error(`no recording for meeting ${id}`);
    // Not in memory (a run before a restart): the file may still be written by a recorder that outlived Bosun.
    if (!m && this.now() - st.mtimeMs < ORPHAN_QUIET_MS) throw new Error(`the recording of meeting ${id} was written to a moment ago (an earlier run); try again in a minute`);
    const videoFile = this.videoFile(tenant, id);
    const videoStat = fs.statSync(videoFile, { throwIfNoEntry: false });
    return { file, bytes: st.size, ...(videoStat?.size ? { video: { file: videoFile, bytes: videoStat.size } } : {}), seconds: m ? Math.round(m.recMs / 1000) : null };
  }

  // recording_get: a one-time GET URL for the recording.
  recordingGet(tenant, id) {
    const r = this.recordingFile(tenant, id);
    const file = speakerFile(r.file);
    let speakers = null, speakers_error = null;
    try {
      if (fs.existsSync(file)) {
        const size = fs.statSync(file).size;
        speakers = size <= 32_768 ? { data: JSON.parse(fs.readFileSync(file, 'utf8')) }
          : { file, size, secret: this.links.issue(tenant, id, 'speakers') };
      }
    } catch { speakers_error = 'speaker timeline could not be read'; }
    return { ...r, ...(r.video ? { video: { ...r.video, secret: this.links.issue(tenant, id, 'video') } } : {}), speakers, ...(speakers_error ? { speakers_error } : {}), secret: this.links.issue(tenant, id) };
  }

  // Deletes a recording: a meeting still recording stops first. Works for recordings of earlier runs too.
  async deleteRecording(tenant, id) {
    if (!ID_RE.test(String(id))) throw new Error(`no meeting ${id}`);
    const m = this.active.get(id) || this.ended.get(id);
    if (m && m.tenant !== tenant) throw new Error(`no meeting ${id}`);
    if (m && m.state !== 'ended') { m.noRecord = true; if (!m.rec && !m.stopping && !m.videoRec && !m.videoStopping) m.videoReserved = false; } // a meeting not recording yet never starts (nor its transcript)
    if (m) await this.stopTranscript(m, 'stopped', { clear: true }); // the transcript goes with the recording
    if (m && (m.rec || m.stopping)) { m.noRecord = true; return { ...(await this.stopRecording(m, { del: true })), meeting_id: id }; }
    const f = this.file(tenant, id);
    const existed = fs.existsSync(f) || fs.existsSync(this.videoFile(tenant, id)) || fs.existsSync(speakerFile(f));
    if (existed || m) this.links.revoke(tenant, id); // only the tenant's own
    if (existed || m || fs.existsSync(speakerFile(f))) this.forget(tenant, id);
    if (m && m.file === f) { m.file = null; m.videoFile = null; m.deleted = true; }
    if (!existed && !m) throw new Error(`no recording for meeting ${id}`);
    // Said out loud: on a meeting still to be recorded this call switched its recording off.
    return { meeting_id: id, deleted: existed, ...(m && m.state !== 'ended' && !existed ? { recording_disabled: true } : {}) };
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.sweeper);
    // A dry run still loading a page is cut short by closing its session; its audio server goes in its own cleanup,
    // or here, if the dry run is still stuck in setup (a browser launch) when the wait is over.
    for (const d of this.dryRuns) if (d.session) this.manager.dispose(d.session, 'shutdown').catch(() => {});
    await Promise.race([Promise.allSettled([...[...this.active.values()].map((m) => this.finish(m, 'shutdown')), ...[...this.dryRuns].map((d) => d.task)]), sleep(15_000)]);
    await Promise.race([Promise.allSettled([...this.dryRuns].map((d) => (d.closing ??= d.rig?.close()))), sleep(5_000)]);
  }
}
