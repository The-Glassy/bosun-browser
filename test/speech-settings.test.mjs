// Speech settings per tenant (src/meetings/settings.mjs): validation like the env values, persisted per tenant,
// precedence tenant setting > env > built-in default (a call's own value wins over all of them: meeting-live tests),
// elevenlabs without a key falls back to supertonic with a warning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { loadConfig } from '../src/config.mjs';
import { SpeechSettings, DEFAULTS } from '../src/meetings/settings.mjs';
import { tmpDir } from './helpers.mjs';

const KEY = { ELEVENLABS_API_KEY: 'el-key-0123456789' };
const settings = (env) => { const dataDir = tmpDir('speech-'); return new SpeechSettings({ ...loadConfig(env), dataDir }); };

test('defaults without env or settings; env fallbacks; the tenant\'s settings over them', () => {
  const none = settings(KEY).get('a');
  assert.deepEqual(none, {
    settings: {},
    effective: { backend: 'supertonic', elevenlabs_model: 'eleven_v4_turbo', elevenlabs_voice: 'EXAVITQu4vr4xnSDxMaL', supertonic_voice: null, vad_silence_s: 0.5, ...DEFAULTS },
    from: { backend: 'default', elevenlabs_model: 'default', elevenlabs_voice: 'default', supertonic_voice: 'default', vad_silence_s: 'default', ...Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, 'default'])) },
  });
  assert.deepEqual(DEFAULTS, {
    bot_name: 'Notetaker', announce: 'chat', announce_text: null, owner_name: null, optout_detection: true,
    alone_leave_sec: 30, first_joiner_wait_sec: 120,
    meeting_channel: true, transcript_events: 'auto', agent_partials: false, agent_partials_interval_s: 1.5, channel_prepare_chunks: false,
    ack_on_final: false, ack_phrases: ['Mhm.', 'One sec.', 'Okay.', 'Right.'], ack_lang: null, ack_delay_ms: 100, ack_min_words: 3, ack_cooldown_s: 8,
    turn_hold_ms: 900, turn_hold_complete_ms: 300, barge_in: true, barge_in_min_words: 2, barge_in_min_s: 0.6,
    turn_extend_s: 20, turn_max_reopens: 3, superseded_publish: 'drop', speculative_speech: false, name_aliases: [],
  });
  const s = settings({ ...KEY, TTS_DEFAULT_BACKEND: 'elevenlabs', ELEVENLABS_TTS_MODEL: 'eleven_flash_v2_5', ELEVENLABS_VOICE: 'SAz9YHcvj6GT2YYXdXww', TTS_VOICE: 'supertonic-F2', LIVE_TRANSCRIPT_VAD_SILENCE_S: '0.8' });
  assert.deepEqual(s.get('a').effective, { backend: 'elevenlabs', elevenlabs_model: 'eleven_flash_v2_5', elevenlabs_voice: 'SAz9YHcvj6GT2YYXdXww', supertonic_voice: 'supertonic-F2', vad_silence_s: 0.8, ...DEFAULTS });
  assert.deepEqual(new Set(Object.entries(s.get('a').from).filter(([k]) => !(k in DEFAULTS)).map(([, v]) => v)), new Set(['env']));
  const r = s.set('a', { backend: 'supertonic', elevenlabs_model: 'eleven_v4_turbo', vad_silence_s: 0.3, supertonic_voice: 'supertonic-M1' });
  assert.deepEqual(r.settings, { backend: 'supertonic', elevenlabs_model: 'eleven_v4_turbo', vad_silence_s: 0.3, supertonic_voice: 'supertonic-M1' });
  assert.deepEqual(r.effective, { backend: 'supertonic', elevenlabs_model: 'eleven_v4_turbo', elevenlabs_voice: 'SAz9YHcvj6GT2YYXdXww', supertonic_voice: 'supertonic-M1', vad_silence_s: 0.3, ...DEFAULTS });
  assert.equal(r.from.backend, 'tenant');
  assert.equal(r.from.elevenlabs_voice, 'env');
  // Per tenant: another one still has the env values.
  assert.equal(s.get('b').effective.backend, 'elevenlabs');
  // null removes a setting; undefined leaves it.
  const r2 = s.set('a', { backend: null, vad_silence_s: undefined });
  assert.deepEqual(r2.settings, { elevenlabs_model: 'eleven_v4_turbo', vad_silence_s: 0.3, supertonic_voice: 'supertonic-M1' });
  assert.equal(r2.effective.backend, 'elevenlabs');
  // Kept across restarts (a new instance on the same directory), in a file only the service reads.
  const again = new SpeechSettings(s.cfg);
  assert.deepEqual(again.get('a').settings, r2.settings);
  assert.equal(fs.statSync(path.join(s.cfg.dataDir, 'speech-settings', 'a.json')).mode & 0o777, 0o600);
});

test('the turn reopening cap follows installation and tenant precedence, including zero', () => {
  const s = settings({ MEETING_TURN_MAX_REOPENS: '5' });
  for (const bad of ['-1', '1.5', '33']) assert.throws(() => loadConfig({ MEETING_TURN_MAX_REOPENS: bad }), /MEETING_TURN_MAX_REOPENS/);
  for (const bad of [-1, 1.5, 33, '5']) assert.throws(() => s.set('a', { turn_max_reopens: bad }), /turn_max_reopens/);
  assert.equal(s.get('a').from.turn_max_reopens, 'installation');
  assert.equal(s.set('a', { turn_max_reopens: 0 }).effective.turn_max_reopens, 0);
  assert.equal(new SpeechSettings(s.cfg).get('a').from.turn_max_reopens, 'tenant');
  assert.equal(s.get('b').effective.turn_max_reopens, 5);
  assert.equal(s.set('a', { turn_max_reopens: null }).effective.turn_max_reopens, 5);
});

test('validated like the env values; all or nothing', () => {
  const s = settings(KEY);
  for (const [k, v, re] of [
    ['backend', 'openai', /backend must be one of supertonic, elevenlabs/],
    ['elevenlabs_model', 'Eleven-V4', /elevenlabs_model must be/], ['elevenlabs_model', 'ab', /elevenlabs_model must be/],
    ['elevenlabs_voice', 'short', /elevenlabs_voice must be/], ['elevenlabs_voice', '../../etc/passwd', /elevenlabs_voice must be/],
    ['supertonic_voice', 'alloy', /supertonic_voice must be one of/],
    ['vad_silence_s', 0.1, /vad_silence_s must be/], ['vad_silence_s', 3.1, /vad_silence_s must be/], ['vad_silence_s', '1', /vad_silence_s must be/],
    ['language', 'uk', /no speech setting language/],
  ]) assert.throws(() => s.set('a', { [k]: v }), re, `${k}=${v}`);
  assert.throws(() => s.set('a', { backend: 'elevenlabs', vad_silence_s: 9 }), /vad_silence_s/);
  assert.deepEqual(s.get('a').settings, {}, 'nothing was saved');
  // A file edited by hand: unknown keys and values that fail their check are ignored.
  fs.mkdirSync(path.join(s.cfg.dataDir, 'speech-settings'), { recursive: true });
  fs.writeFileSync(path.join(s.cfg.dataDir, 'speech-settings', 'a.json'), JSON.stringify({ backend: 'elevenlabs', vad_silence_s: 99, __proto__x: 1, apiKey: 'x' }));
  assert.deepEqual(s.get('a').settings, { backend: 'elevenlabs' });
  fs.writeFileSync(path.join(s.cfg.dataDir, 'speech-settings', 'a.json'), '{nope');
  assert.throws(() => s.get('a'), /speech settings cannot be read \(invalid JSON\)/);
});

test('backend elevenlabs without an ElevenLabs key: supertonic, with a warning (env or tenant setting)', () => {
  const env = settings({ TTS_DEFAULT_BACKEND: 'elevenlabs' }).get('a');
  assert.equal(env.effective.backend, 'supertonic');
  assert.match(env.warning, /backend elevenlabs \(from TTS_DEFAULT_BACKEND\) but ELEVENLABS_API_KEY is not set: meeting_speak uses supertonic/);
  const s = settings({});
  const t = s.set('a', { backend: 'elevenlabs' });
  assert.equal(t.effective.backend, 'supertonic');
  assert.match(t.warning, /from this tenant's setting/);
  assert.equal(settings(KEY).set('a', { backend: 'elevenlabs' }).warning, undefined);
});

test('operator overrides win, and stored speech settings cannot grant ElevenLabs access', () => {
  assert.throws(() => loadConfig({ ELEVENLABS_TENANTS: '*' }), /ELEVENLABS_TENANTS/);
  for (const overrides of ['alice', 'alice=true', 'alice=0=1', 'alice=0, alice=1']) {
    assert.throws(() => loadConfig({ ELEVENLABS_TENANT_OVERRIDES: overrides }), /ELEVENLABS_TENANT_OVERRIDES/);
  }
  const s = settings({ ...KEY, ELEVENLABS_TENANTS: 'alice, charlie ', ELEVENLABS_TENANT_OVERRIDES: 'alice=0, bob=1' });
  assert.equal(s.set('bob', { backend: 'elevenlabs' }).effective.backend, 'elevenlabs');
  assert.equal(s.set('charlie', { backend: 'elevenlabs' }).effective.backend, 'elevenlabs');
  assert.equal(s.get('alice').elevenlabs, 'not available for this tenant');
  assert.equal(s.get('dana').elevenlabs, 'not available for this tenant');
  assert.equal(settings({ ...KEY, ELEVENLABS_TENANTS: '', ELEVENLABS_TENANT_OVERRIDES: 'alice=1' }).get('alice').elevenlabs, undefined);

  const legacy = new SpeechSettings({ ...s.cfg, elevenlabsTenants: null, elevenlabsTenantOverrides: new Map() });
  const stored = legacy.set('alice', { backend: 'elevenlabs', elevenlabs_voice: 'SAz9YHcvj6GT2YYXdXww' }).settings;
  assert.equal(s.get('alice').effective.backend, 'supertonic');
  assert.match(s.get('alice').warning, /using supertonic/);
  for (const patch of [{ backend: 'elevenlabs' }, { elevenlabs_voice: null }, { elevenlabs_model: 'eleven_v4_turbo' }]) {
    assert.throws(() => s.set('alice', { bot_name: 'Changed', ...patch }), /not available for this tenant/);
    assert.deepEqual(s.get('alice').settings, stored);
  }
  assert.throws(() => s.set('alice', { elevenlabs_allowed: true }), /not available for this tenant/);
  assert.equal(s.set('alice', { supertonic_voice: 'supertonic-F2' }).effective.supertonic_voice, 'supertonic-F2');
});

test('channel and acknowledgement settings: validated, set and removed per tenant', () => {
  const s = settings(KEY);
  const r = s.set('a', { meeting_channel: false, transcript_events: 'never', agent_partials: true, agent_partials_interval_s: 2, channel_prepare_chunks: true,
    ack_on_final: true, ack_phrases: ['Мгм.', 'Секунду.'], ack_lang: 'uk', ack_delay_ms: 0, ack_min_words: 2, ack_cooldown_s: 0 });
  assert.deepEqual(r.effective.ack_phrases, ['Мгм.', 'Секунду.']);
  assert.equal(r.effective.transcript_events, 'never');
  assert.equal(r.from.ack_on_final, 'tenant');
  assert.equal(s.set('a', { ack_phrases: null }).effective.ack_phrases.length, 4);
  for (const [k, v, re] of [
    ['meeting_channel', 'yes', /meeting_channel must be true or false/], ['transcript_events', 'sometimes', /transcript_events must be one of auto, always, never/],
    ['agent_partials_interval_s', 0.1, /agent_partials_interval_s/], ['channel_prepare_chunks', 'chunks', /channel_prepare_chunks must be true or false/],
    ['ack_phrases', [], /ack_phrases must be 1 to 12/], ['ack_phrases', ['x'.repeat(41)], /ack_phrases/], ['ack_phrases', [' '], /ack_phrases/], ['ack_phrases', 'Mhm.', /ack_phrases/],
    ['ack_lang', 'ukrainian', /ack_lang/], ['ack_delay_ms', 2001, /ack_delay_ms/], ['ack_delay_ms', 1.5, /ack_delay_ms/], ['ack_min_words', 0, /ack_min_words/], ['ack_cooldown_s', -1, /ack_cooldown_s/],
    ['turn_hold_ms', 5001, /turn_hold_ms/], ['turn_hold_ms', 0.5, /turn_hold_ms/], ['turn_hold_complete_ms', -1, /turn_hold_complete_ms/],
    ['barge_in', 'yes', /barge_in/], ['barge_in_min_words', 0, /barge_in_min_words/], ['barge_in_min_s', 0.1, /barge_in_min_s/],
    ['turn_extend_s', 301, /turn_extend_s/], ['superseded_publish', 'queue', /superseded_publish must be one of drop, speak/],
    ['speculative_speech', 1, /speculative_speech must be true or false/],
  ]) assert.throws(() => s.set('a', { [k]: v }), re, `${k}=${JSON.stringify(v)}`);
});

test('settings removed in 0.19.0 (draft_enabled, draft_max_new_words): a stored file that has them loads, the next write drops them; setting one says it was removed', () => {
  const s = settings(KEY);
  const f = path.join(s.cfg.dataDir, 'speech-settings', 'a.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ backend: 'elevenlabs', draft_enabled: true, draft_max_new_words: 2, speculative_speech: true }));
  const g = s.get('a');
  assert.deepEqual(g.settings, { backend: 'elevenlabs', speculative_speech: true });
  assert.ok(!('draft_enabled' in g.effective) && !('draft_max_new_words' in g.effective) && !('draft_enabled' in g.from));
  const file0 = fs.readFileSync(f, 'utf8');
  for (const [k, v] of [['draft_enabled', true], ['draft_enabled', false], ['draft_max_new_words', 4]]) {
    assert.throws(() => s.set('a', { [k]: v, ack_on_final: true }), new RegExp(`^Error: ${k} was removed in Bosun 0\\.19\\.0 with meeting_draft`), `${k}=${v}`);
    assert.equal(fs.readFileSync(f, 'utf8'), file0, 'a refused call writes nothing');
  }
  // null asks for what is so already: accepted, and the write leaves both out.
  const r = s.set('a', { draft_enabled: null, draft_max_new_words: null, ack_on_final: true });
  assert.deepEqual(r.settings, { backend: 'elevenlabs', speculative_speech: true, ack_on_final: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { backend: 'elevenlabs', speculative_speech: true, ack_on_final: true });
});

test('leave timers validate, persist independently, and reset to defaults per tenant', () => {
  const s = settings({});
  const pick = ({ alone_leave_sec, first_joiner_wait_sec }) => [alone_leave_sec, first_joiner_wait_sec];
  assert.deepEqual(pick(s.get('alice').effective), [30, 120]);
  for (const key of ['alone_leave_sec', 'first_joiner_wait_sec']) {
    for (const value of [0, 3601, 5.5, '120']) assert.throws(() => s.set('alice', { [key]: value }), new RegExp(key));
  }
  s.set('alice', { alone_leave_sec: 10 });
  s.set('alice', { first_joiner_wait_sec: 45 });
  assert.deepEqual(pick(new SpeechSettings(s.cfg).get('alice').effective), [10, 45]);
  assert.deepEqual(pick(s.get('bob').effective), [30, 120]);
  assert.deepEqual(pick(s.set('alice', { alone_leave_sec: null, first_joiner_wait_sec: null }).effective), [30, 120]);
});
