// The addressed mark (0.20.0): every final says whether it names the agent (the join name, the account name the call
// shows, the speech setting name_aliases), whatever the case, accents, spelling or Ukrainian/Russian form; Bosun only
// marks it. Unit cases for the matcher, then through MCP against the Meet and ElevenLabs stand-ins.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { startBosun, connect, until, sleep } from './helpers.mjs';
import { startFakeMeet, fakeAudio } from './fakemeet.mjs';
import { startFakeElevenLabs, tonePcm, toneWav } from './fakeelevenlabs.mjs';
import { meet } from '../src/meetings/platforms/meet.mjs';
import { Meetings } from '../src/meetings/index.mjs';
import { MEETING_SET, MEETING_TAGS, ADDRESSED_TAGS, meetingEvent } from '../src/events.mjs';

let fake, el;
before(async () => { [fake, el] = await Promise.all([startFakeMeet(), startFakeElevenLabs()]); });
after(async () => { await Promise.all([fake?.close(), el?.close()]); });

const MCPL = { experimental: { mcpl: { version: '0.5', pushEvents: true, channels: { register: true, publish: true, incoming: true, streaming: true } } } };
const silence = (seconds) => Buffer.alloc(Math.round(seconds * 16000) * 2);
// What the ElevenLabs stand-in hears in the next stretches of speech, in order.
const phrases = (...p) => { el.st.phrases = p; el.st.phraseAt = 0; };

async function withService(fn) {
  const audio = fakeAudio();
  const svc = await startBosun({ KEEPALIVE: '0', ELEVENLABS_API_KEY: el.key, ELEVENLABS_BASE_URL: el.base, TTS_URL: el.base }, {
    meetings: { audio, platformFor: (u) => (u.startsWith(fake.base) ? meet : null), pollMs: 200 },
  });
  const ev = { transcript: [], speech: [], ended: [], chat: [] };
  for (const k of Object.keys(ev)) svc.events.on(`meeting-${k}`, (e) => ev[k].push(e));
  try { return await fn(svc, ev, audio); } finally { await svc.stop(); }
}

async function host(svc) {
  const c = await connect(svc, undefined, { capabilities: MCPL });
  Object.assign(c, { registered: [], incoming: [] });
  c.pushes = [];
  c.setRequestHandler(z.object({ method: z.literal('push/event'), params: z.any() }), async (r) => { c.pushes.push(r.params); return { accepted: true }; });
  c.setRequestHandler(z.object({ method: z.literal('channels/register'), params: z.any() }), async (r) => {
    c.registered.push(...r.params.channels);
    return { registered: r.params.channels.map((d) => d.id), results: r.params.channels.map((d) => ({ id: d.id, accepted: true })) };
  });
  c.setRequestHandler(z.object({ method: z.literal('channels/incoming'), params: z.any() }), async (r) => {
    c.incoming.push(...r.params.messages.map((m) => ({ ...m, at: Date.now() })));
    return { results: r.params.messages.map((m) => ({ messageId: m.messageId, accepted: true })) };
  });
  c.setNotificationHandler(z.object({ method: z.literal('channels/changed'), params: z.any() }), async () => {});
  await c.request({ method: 'featureSets/update', params: { enabled: [MEETING_SET], effectiveCapabilities: ['tools', 'pushEvents', 'channels.*'] } }, z.any());
  c.publish = (channelId, text) => c.request({ method: 'channels/publish', params: { conversationId: '', channelId, content: [{ type: 'text', text }] } }, z.any());
  c.finals = () => c.incoming.filter((m) => m.metadata.final);
  return c;
}
const status = async (c, id) => (await c.call('meeting_status', { meeting_id: id })).json();
async function admitted(c) {
  const { code, url } = fake.newRoom();
  const r = await c.call('meeting_join', { url, name: 'Glassy', live_transcript: true });
  assert.equal(r.isError, false, r.text);
  const id = r.json().meeting_id;
  fake.admit(code);
  await until(async () => (await status(c, id)).state === 'recording', 15_000);
  await until(() => c.registered.length === 1, 10_000);
  return { id, code, chId: `bosun:meeting:${id}` };
}
const mics = (code) => fake.room(code).media.filter((m) => 'mic' in m).map((m) => m.mic);

import { aliasKeys, isAddressed, nameKey } from '../src/meetings/addressed.mjs';
import fs from 'fs';
import path from 'path';

test('addressed matcher: the join name in any case, accents, spelling and its Ukrainian/Russian forms; whole words only', () => {
  const keys = aliasKeys({ names: ['Glassy (notetaker)', 'Glassy Notetaker'], aliases: ['Гласька', 'AI', 'Mr Bot'] });
  for (const t of ['Glassy, what do you think?', 'glassy?', 'GLÁSSY!', 'Glassi, can you check?', 'Glassy’s notes are wrong', 'Гласі, що скажеш?',
    'Глассі, привіт', 'Гласси, ответь пожалуйста', 'а що думає гласі', 'Hey Гласька', 'ask mr. bot', 'Glassy Notetaker please', 'Hlassi?']) {
    assert.equal(isAddressed(t, keys), true, t);
  }
  for (const t of ['a glass of water', 'we talked about glasses', 'AI will do it', 'Notetaker please', 'Mr Smith and a bot', 'Класи', '', 'Гласько']) {
    assert.equal(isAddressed(t, keys), false, t);
  }
  // Keys: one per spelling family; too short to count on its own: nothing.
  assert.deepEqual([nameKey('Glassy'), nameKey('Гласі'), nameKey('Глассі'), nameKey('Гласси'), nameKey('GLÁSSY')], ['glasi', 'glasi', 'glasi', 'glasi', 'glasi']);
  assert.deepEqual(aliasKeys({ names: ['AI'] }), []);
  assert.equal(isAddressed('Glassy?', []), false);
});

test('addressed on the channel: every final carries addressed true|false (join name, Ukrainian form, name_aliases); events too; Bosun only marks', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    const set = await c.call('speech_settings_set', { turn_hold_ms: 0, name_aliases: ['Notetaker Bot'], transcript_events: 'always' });
    assert.equal(set.isError, false, set.text);
    assert.deepEqual(set.json().effective.name_aliases, ['Notetaker Bot']);
    const { id } = await admitted(c);
    phrases('Glassy, can you check the numbers?', 'The plan looks good to me.', 'Гласі, що скажеш?', 'Ask the notetaker bot later.');
    audio.say(Buffer.concat([tonePcm(1.2), silence(2.5), tonePcm(1.2), silence(2.5), tonePcm(1.2), silence(2.5), tonePcm(1.2)]));
    await until(() => c.finals().length === 4, 30_000);
    assert.deepEqual(c.finals().map((f) => [f.content[0].text, f.metadata.addressed]), [
      ['Glassy, can you check the numbers?', true], ['The plan looks good to me.', false], ['Гласі, що скажеш?', true], ['Ask the notetaker bot later.', true]]);
    // Partials carry no mark; the bosun:meeting-transcript events of finals do.
    assert.ok(c.incoming.filter((m) => !m.metadata.final).every((m) => !('addressed' in m.metadata)));
    await until(() => ev.transcript.filter((e) => e.final).length === 4, 5000);
    assert.deepEqual(ev.transcript.filter((e) => e.final).map((e) => e.addressed), [true, false, true, true]);
    // An addressed final is tagged for the host's wake policy (bosun:addressed, chat:addressed), on the channel and on
    // the event; the others and partials are not.
    const woken = (tags) => ADDRESSED_TAGS.every((t) => tags.includes(t));
    assert.deepEqual(c.finals().map((f) => woken(f.tags)), [true, false, true, true]);
    assert.ok(c.incoming.filter((m) => !m.metadata.final).every((m) => !m.tags.some((t) => ADDRESSED_TAGS.includes(t))));
    const pushed = c.pushes.filter((p) => p.tags[0] === MEETING_TAGS.transcript && p.origin.final);
    assert.deepEqual(pushed.map((p) => woken(p.tags)), [true, false, true, true]);
    // Nothing is said or posted for being addressed: that is the agent's call.
    assert.equal(audio.players.length, 0);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('chat:addressed: a meeting event that names the agent carries bosun:addressed and chat:addressed; one that does not, neither', () => {
  const tags = (kind, data) => meetingEvent(kind, { meeting_id: 'm1', platform: 'meet', ...data }).tags;
  assert.deepEqual(tags('chat', { sender: 'Alex', text: 'Glassy?', addressed: true }), [MEETING_TAGS.chat, 'bosun:meeting=m1', 'bosun:platform=meet', 'bosun:addressed', 'chat:addressed']);
  assert.deepEqual(tags('chat', { sender: 'Alex', text: 'Hello', addressed: false }), [MEETING_TAGS.chat, 'bosun:meeting=m1', 'bosun:platform=meet']);
  assert.deepEqual(tags('transcript', { seq: 1, text: 'Glassy?', final: true, addressed: true }).slice(-2), ADDRESSED_TAGS);
  assert.deepEqual(tags('transcript', { seq: 1, text: 'Glassy', final: false }), [MEETING_TAGS.transcript, 'bosun:meeting=m1', 'bosun:platform=meet']);
  assert.deepEqual(tags('ended', { reason: 'left', duration_s: 1 }), [MEETING_TAGS.ended, 'bosun:meeting=m1', 'bosun:platform=meet']);
});

test('chat:addressed: a chat message naming the agent (join name, name_aliases; any case, accents, Ukrainian form) is marked and tagged; others are not', async () => {
  await withService(async (svc, ev) => {
    const c = await host(svc);
    assert.equal((await c.call('speech_settings_set', { name_aliases: ['Notetaker Bot'] })).isError, false);
    const { code, url } = fake.newRoom();
    fake.open(code);
    const id = (await c.call('meeting_join', { url, name: 'Glassy', announce_text: 'Glassy records audio for notes.' })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    const sent = [['Alex Example', 'GLÁSSY, can you share the notes?', true], ['Sam Sample', 'We need more glasses.', false], ['Alex Example', 'Гласі, що скажеш?', true],
      ['Sam Sample', 'ask the notetaker bot', true], ['Alex Example', 'Agenda: budget, hiring', false]];
    for (const [who, text] of sent) fake.say(code, who, text);
    await until(() => ev.chat.length === sent.length, 5000);
    assert.deepEqual(ev.chat.map((e) => [e.sender, e.text, e.addressed]), sent);
    await until(() => c.pushes.filter((p) => p.tags[0] === MEETING_TAGS.chat).length === sent.length, 5000);
    assert.deepEqual(c.pushes.filter((p) => p.tags[0] === MEETING_TAGS.chat).map((p) => [p.origin.text, ADDRESSED_TAGS.every((t) => p.tags.includes(t))]),
      sent.map(([, text, a]) => [text, a]));
    assert.deepEqual((await c.call('meeting_chat_read', { meeting_id: id })).json().messages.map((m) => m.addressed), sent.map(([, , a]) => a));
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('name_aliases: checked (up to 20 names of 1-60 characters), null removes it; another tenant\'s file is untouched', async () => {
  await withService(async (svc) => {
    const c = await host(svc);
    for (const bad of [[''], ['x'.repeat(61)], Array(21).fill('a'), 'Glassy', [3]]) {
      const r = await c.call('speech_settings_set', { name_aliases: bad });
      assert.equal(r.isError, true, JSON.stringify(bad));
    }
    assert.deepEqual((await c.call('speech_settings_get')).json().effective.name_aliases, []);
    assert.deepEqual((await c.call('speech_settings_set', { name_aliases: ['Гласька', 'Glassy AI'] })).json().settings.name_aliases, ['Гласька', 'Glassy AI']);
    const r = (await c.call('speech_settings_set', { name_aliases: null })).json();
    assert.equal('name_aliases' in r.settings, false);
    assert.equal(r.from.name_aliases, 'default');
    assert.equal(fs.existsSync(path.join(svc.dataDir, 'speech-settings', 'bob.json')), false);
    await c.close();
  });
});

for (const selfMark of [null, 'controls']) test(`addressed: with a signed-in profile the account name the call shows counts too (Meet: our own tile, marked ${selfMark ? 'by its controls' : 'data-self-name'})`, async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    const s0 = await c.open({ profile: 'google', engine: 'chromium' });
    await c.call('session_close', { session: s0 });
    await c.call('speech_settings_set', { turn_hold_ms: 0 });
    const { code, url } = fake.newRoom();
    fake.set(code, { signedIn: true, open: true, selfName: 'Alex Account', selfMark });
    const id = (await c.call('meeting_join', { url, profile: 'google', name: 'Glassy', live_transcript: true })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    await until(() => c.registered.length === 1, 10_000);
    phrases('Alex, what do you think?', 'Glassy, and you?', 'Nobody named here.');
    audio.say(Buffer.concat([tonePcm(1.2), silence(2.5), tonePcm(1.2), silence(2.5), tonePcm(1.2)]));
    await until(() => c.finals().length === 3, 30_000);
    assert.deepEqual(c.finals().map((f) => f.metadata.addressed), [true, true, false]);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});
