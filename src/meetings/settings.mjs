// Speech and meeting settings per tenant (speech_settings_get / speech_settings_set): the backend meeting_speak uses, the ElevenLabs
// model and voice, the Supertonic voice, and the pause that ends a live transcript segment; how a meeting talks with
// the agent over its MCPL channel (meeting_channel, transcript_events, agent_partials, channel_prepare_chunks); the
// acknowledgement played when someone finishes (ack_*); how long a final is held for more of the same turn (turn_hold_*)
// and whether someone speaking over Bosun stops it (barge_in*); a turn reopened while the agent is still thinking
// (turn_extend_s, turn_max_reopens, superseded_publish); text spoken as the host streams it (speculative_speech); more names the agent
// answers to (name_aliases, for the finals' addressed mark). What a call passes
// wins, then the tenant's setting, then the
// environment (TTS_DEFAULT_BACKEND, ELEVENLABS_TTS_MODEL, ELEVENLABS_VOICE, TTS_VOICE, LIVE_TRANSCRIPT_VAD_SILENCE_S),
// then Bosun's own default.
// Stored under <BROWSER_DATA>/speech-settings/<tenant>.json (written atomically, 0600).
import fs from 'fs';
import path from 'path';
import { ANNOUNCE_MODES, DEFAULT_MEETING_ANNOUNCE, DEFAULT_MEETING_BOT_NAME, DEFAULT_MEETING_OPTOUT,
  LEAVE_TIMER_MIN_SEC, LEAVE_TIMER_MAX_SEC, TURN_MAX_REOPENS_LIMIT } from '../config.mjs';

export { LEAVE_TIMER_MIN_SEC, LEAVE_TIMER_MAX_SEC };
import { BACKENDS, SUPERTONIC_VOICES, EL_DEFAULT_TTS_MODEL, EL_DEFAULT_VOICE } from './speech.mjs';
import { ELEVENLABS_DENIED, ELEVENLABS_FALLBACK, ELEVENLABS_UNAVAILABLE, elevenLabsAllowed } from './elevenlabs.mjs';

export const EL_MODEL_RE = /^[a-z0-9_]{3,60}$/;
export const EL_VOICE_RE = /^[A-Za-z0-9]{10,40}$/;
export const VAD_MIN_S = 0.2;
export const VAD_MAX_S = 3;
export const VAD_DEFAULT_S = 0.5;
export const TRANSCRIPT_EVENTS = ['auto', 'always', 'never'];
export const SUPERSEDED_PUBLISH = ['drop', 'speak'];
export const ACK_PHRASES_DEFAULT = ['Mhm.', 'One sec.', 'Okay.', 'Right.'];
const LANG_RE = /^[a-z]{2,3}(?:-[A-Za-z]{2})?$/;
const num = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

const meetingText = (name, max, allowEmpty = false) => (v) =>
  typeof v === 'string' && v.length <= max && (allowEmpty || v.trim())
    ? null : `${name} must be ${allowEmpty ? '' : 'nonempty '}text of at most ${max} characters`;
const leaveTimer = (name) => (v) => Number.isInteger(v) && num(v, LEAVE_TIMER_MIN_SEC, LEAVE_TIMER_MAX_SEC)
  ? null : `${name} must be a whole number of seconds from ${LEAVE_TIMER_MIN_SEC} to ${LEAVE_TIMER_MAX_SEC}`;

// Each setting: its check (returns an error or null).
export const SETTINGS = {
  bot_name: meetingText('bot_name', 60),
  announce: (v) => ANNOUNCE_MODES.includes(v) ? null : `announce must be one of ${ANNOUNCE_MODES.join(', ')}`,
  announce_text: meetingText('announce_text', 1000, true),
  owner_name: meetingText('owner_name', 60, true),
  optout_detection: (v) => typeof v === 'boolean' ? null : 'optout_detection must be true or false',
  alone_leave_sec: leaveTimer('alone_leave_sec'),
  first_joiner_wait_sec: leaveTimer('first_joiner_wait_sec'),
  backend: (v) => (BACKENDS.includes(v) ? null : `backend must be one of ${BACKENDS.join(', ')}`),
  elevenlabs_model: (v) => (typeof v === 'string' && EL_MODEL_RE.test(v) ? null : 'elevenlabs_model must be an ElevenLabs model id such as eleven_v4_turbo ([a-z0-9_], 3-60 characters)'),
  elevenlabs_voice: (v) => (typeof v === 'string' && EL_VOICE_RE.test(v) ? null : 'elevenlabs_voice must be an ElevenLabs voice id ([A-Za-z0-9], 10-40 characters)'),
  supertonic_voice: (v) => (SUPERTONIC_VOICES.includes(v) ? null : `supertonic_voice must be one of ${SUPERTONIC_VOICES.join(', ')}`),
  vad_silence_s: (v) => (typeof v === 'number' && v >= VAD_MIN_S && v <= VAD_MAX_S ? null : `vad_silence_s must be a number of seconds from ${VAD_MIN_S} to ${VAD_MAX_S}`),
  // A channel per meeting (bosun:meeting:<id>) on connections whose host grants MCPL channels.
  meeting_channel: (v) => (typeof v === 'boolean' ? null : 'meeting_channel must be true or false'),
  // The bosun:meeting-transcript push events: auto (only when no channel took the text), always, never.
  transcript_events: (v) => (TRANSCRIPT_EVENTS.includes(v) ? null : `transcript_events must be one of ${TRANSCRIPT_EVENTS.join(', ')}`),
  // Partial transcript text to the agent over the channel, at most every agent_partials_interval_s.
  agent_partials: (v) => (typeof v === 'boolean' ? null : 'agent_partials must be true or false'),
  agent_partials_interval_s: (v) => (num(v, 0.5, 10) ? null : 'agent_partials_interval_s must be a number of seconds from 0.5 to 10'),
  // Sentences of channels/outgoing/chunk synthesized ahead, so the publish that delivers them plays at once (only
  // channels/publish is ever spoken: MCPL §14.5).
  channel_prepare_chunks: (v) => (typeof v === 'boolean' ? null : 'channel_prepare_chunks must be true or false'),
  // A short cached clip when a final ends someone's turn, unless the agent speaks first.
  ack_on_final: (v) => (typeof v === 'boolean' ? null : 'ack_on_final must be true or false'),
  ack_phrases: (v) => (Array.isArray(v) && v.length >= 1 && v.length <= 12 && v.every((p) => typeof p === 'string' && p.trim().length >= 1 && p.length <= 40)
    ? null : 'ack_phrases must be 1 to 12 texts of at most 40 characters'),
  ack_lang: (v) => (typeof v === 'string' && LANG_RE.test(v) ? null : 'ack_lang must be a language code such as en, uk, de'),
  ack_delay_ms: (v) => (Number.isInteger(v) && v >= 0 && v <= 2000 ? null : 'ack_delay_ms must be a whole number of milliseconds from 0 to 2000'),
  ack_min_words: (v) => (Number.isInteger(v) && v >= 1 && v <= 50 ? null : 'ack_min_words must be a whole number from 1 to 50'),
  ack_cooldown_s: (v) => (num(v, 0, 300) ? null : 'ack_cooldown_s must be a number of seconds from 0 to 300'),
  // A final is held this long for more speech before it goes to the agent (0: at once); what comes meanwhile is merged
  // into one turn. A final that clearly ends a sentence (a question, or a full sentence) is held turn_hold_complete_ms.
  turn_hold_ms: (v) => (Number.isInteger(v) && v >= 0 && v <= 5000 ? null : 'turn_hold_ms must be a whole number of milliseconds from 0 to 5000'),
  turn_hold_complete_ms: (v) => (Number.isInteger(v) && v >= 0 && v <= 5000 ? null : 'turn_hold_complete_ms must be a whole number of milliseconds from 0 to 5000'),
  // Someone else speaking while Bosun speaks (at least barge_in_min_words new words, or a word and barge_in_min_s
  // shown speaking on the page) stops it, as meeting_stop_speaking would.
  barge_in: (v) => (typeof v === 'boolean' ? null : 'barge_in must be true or false'),
  barge_in_min_words: (v) => (Number.isInteger(v) && v >= 1 && v <= 20 ? null : 'barge_in_min_words must be a whole number from 1 to 20'),
  barge_in_min_s: (v) => (num(v, 0.2, 5) ? null : 'barge_in_min_s must be a number of seconds from 0.2 to 5'),
  // The speaker going on within turn_extend_s after their turn went to the agent, before the agent answered it: the
  // turn is reopened (turn_extended), and what the agent publishes for it is dropped (or, "speak", said all the same).
  turn_extend_s: (v) => (num(v, 0, 300) ? null : 'turn_extend_s must be a number of seconds from 0 to 300'),
  turn_max_reopens: (v) => Number.isInteger(v) && num(v, 0, TURN_MAX_REOPENS_LIMIT)
    ? null : `turn_max_reopens must be a whole number from 0 to ${TURN_MAX_REOPENS_LIMIT}`,
  superseded_publish: (v) => (SUPERSEDED_PUBLISH.includes(v) ? null : `superseded_publish must be one of ${SUPERSEDED_PUBLISH.join(', ')}`),
  // The meeting channel declares streaming {speculative: true}: text the host streams while the agent writes its
  // publish (channels/outgoing/chunk with speculative: true) is spoken sentence by sentence before the publish lands.
  speculative_speech: (v) => (typeof v === 'boolean' ? null : 'speculative_speech must be true or false'),
  // More names the agent answers to, besides the join name: each final says whether it addresses the agent (metadata
  // addressed, src/meetings/addressed.mjs). Spelling variants and Ukrainian/Russian forms of a name match without being
  // listed.
  name_aliases: (v) => (Array.isArray(v) && v.length <= 20 && v.every((a) => typeof a === 'string' && a.trim().length >= 1 && a.length <= 60)
    ? null : 'name_aliases must be up to 20 names of 1 to 60 characters'),
};
// Settings a meeting_join may set for that meeting only (over the tenant's).
export const PER_CALL = ['speculative_speech'];
// Settings that are gone: a call that still sets one is told so (a stored file that still has one is read without it,
// and the next write leaves it out).
export const REMOVED = {
  draft_enabled: 'removed in Bosun 0.19.0 with meeting_draft; leave it out (speculative_speech still speaks a reply as it is written)',
  draft_max_new_words: 'removed in Bosun 0.19.0 with meeting_draft; leave it out',
};
export const removedSetting = (k) => `${k} was ${REMOVED[k]}`;
export const MEETING_DEFAULTS = {
  bot_name: DEFAULT_MEETING_BOT_NAME,
  announce: DEFAULT_MEETING_ANNOUNCE,
  announce_text: null,
  owner_name: null,
  optout_detection: DEFAULT_MEETING_OPTOUT === 'on',
  alone_leave_sec: 30,
  first_joiner_wait_sec: 120,
};

// Bosun's defaults for the speech settings without an environment fallback.
export const DEFAULTS = {
  ...MEETING_DEFAULTS,
  meeting_channel: true, transcript_events: 'auto', agent_partials: false, agent_partials_interval_s: 1.5, channel_prepare_chunks: false,
  ack_on_final: false, ack_phrases: ACK_PHRASES_DEFAULT, ack_lang: null, ack_delay_ms: 100, ack_min_words: 3, ack_cooldown_s: 8,
  turn_hold_ms: 900, turn_hold_complete_ms: 300, barge_in: true, barge_in_min_words: 2, barge_in_min_s: 0.6,
  turn_extend_s: 20, turn_max_reopens: 3, superseded_publish: 'drop', speculative_speech: false, name_aliases: [],
};

export class SpeechSettings {
  constructor(cfg, defaults = DEFAULTS) {
    this.cfg = cfg;
    this.defaults = defaults;
    this.dir = path.join(cfg.dataDir, 'speech-settings');
  }

  file(tenant) { return path.join(this.dir, `${tenant}.json`); }

  // What the tenant set (only known settings that still pass their check: a file edited by hand can't inject others).
  stored(tenant) {
    let doc;
    try { doc = JSON.parse(fs.readFileSync(this.file(tenant), 'utf8')); } catch (e) {
      if (e.code === 'ENOENT') return {};
      throw new Error(`the speech settings cannot be read (${e.code || 'invalid JSON'})`);
    }
    const out = {};
    for (const [k, check] of Object.entries(SETTINGS)) if (doc && Object.hasOwn(doc, k) && !check(doc[k])) out[k] = doc[k];
    return out;
  }

  // Changes the given settings; null removes one (back to the environment's or Bosun's default). All or nothing.
  set(tenant, patch) {
    const next = this.stored(tenant);
    const allowed = elevenLabsAllowed(this.cfg, tenant);
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (!allowed && ((k === 'backend' && v === 'elevenlabs') || k.startsWith('elevenlabs_'))) {
        throw new Error(ELEVENLABS_DENIED);
      }
      if (Object.hasOwn(REMOVED, k)) { if (v === null) continue; throw new Error(removedSetting(k)); } // null: gone already
      if (!Object.hasOwn(SETTINGS, k)) throw new Error(`no speech setting ${k}`);
      if (v === null) { delete next[k]; continue; }
      const err = SETTINGS[k](v);
      if (err) throw new Error(err);
      next[k] = v;
    }
    const f = this.file(tenant);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 1), { mode: 0o600 });
      fs.renameSync(tmp, f);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`cannot save the speech settings: ${e.code || e.message}`);
    }
    return this.get(tenant);
  }

  // What a call without its own values gets: {backend, elevenlabs_model, elevenlabs_voice, supertonic_voice,
  // vad_silence_s, and the meeting, channel and ack settings}. Meeting settings label the environment
  // 'installation'; existing speech settings still use 'env'. backend
  // elevenlabs denied by policy or without a key: supertonic, with a warning.
  effective(tenant) {
    const s = this.stored(tenant);
    const cfg = this.cfg;
    const pick = (k, env, def, source = 'env') => (s[k] !== undefined ? [s[k], 'tenant'] : env != null ? [env, source] : [def, 'default']);
    const meeting = {
      bot_name: cfg.meetingBotNameSource === 'default' ? null : cfg.meetingBotName,
      announce: cfg.meetingAnnounceSource === 'default' ? null : cfg.meetingAnnounce,
      announce_text: cfg.meetingAnnounceText,
      owner_name: cfg.meetingOwner,
      optout_detection: cfg.meetingOptOut == null || cfg.meetingOptOutSource === 'default' ? null : cfg.meetingOptOut === 'on',
      alone_leave_sec: cfg.meetingAloneLeaveSec,
      first_joiner_wait_sec: cfg.meetingFirstJoinerWaitSec,
      turn_max_reopens: cfg.meetingTurnMaxReopens,
    };
    const out = {}, from = {};
    for (const [k, [v, f]] of Object.entries({
      backend: pick('backend', cfg.ttsDefaultBackendEnv ?? null, 'supertonic'),
      elevenlabs_model: pick('elevenlabs_model', cfg.elevenlabsTtsModelEnv ?? null, EL_DEFAULT_TTS_MODEL),
      elevenlabs_voice: pick('elevenlabs_voice', cfg.elevenlabs?.voice ?? null, EL_DEFAULT_VOICE),
      supertonic_voice: pick('supertonic_voice', cfg.ttsVoice ?? null, null),
      vad_silence_s: pick('vad_silence_s', cfg.vadSilenceEnv ?? null, VAD_DEFAULT_S),
      ...Object.fromEntries(Object.entries(this.defaults).map(([k, def]) => [k, pick(k, meeting[k], def, 'installation')])),
    })) { out[k] = v; from[k] = f; }
    const elevenlabs = elevenLabsAllowed(cfg, tenant) ? null : ELEVENLABS_UNAVAILABLE;
    let warning = null;
    if (out.backend === 'elevenlabs' && (elevenlabs || !cfg.elevenlabs)) {
      warning = elevenlabs ? ELEVENLABS_FALLBACK :
        `backend elevenlabs (from ${from.backend === 'tenant' ? 'this tenant\'s setting' : 'TTS_DEFAULT_BACKEND'}) but ELEVENLABS_API_KEY is not set: meeting_speak uses supertonic`;
      out.backend = 'supertonic';
    }
    return { values: out, from, warning, elevenlabs };
  }

  get(tenant) {
    const e = this.effective(tenant);
    return { settings: this.stored(tenant), effective: e.values, from: e.from,
      ...(e.elevenlabs ? { elevenlabs: e.elevenlabs } : {}), ...(e.warning ? { warning: e.warning } : {}) };
  }
}
