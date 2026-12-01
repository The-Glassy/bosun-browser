// Turns in 0.17.1, through MCP against the Meet stand-in, the fake audio backend and the local ElevenLabs/Supertonic
// stand-in: a final is held for more of the same turn (turn_hold_ms) and what comes meanwhile is merged into one final;
// one that comes after the hold is a turn of its own; the acknowledgement plays once per real turn; someone speaking
// over Bosun stops it (barge_in: muted again, channel text waiting dropped, the channel told what was said); Bosun's own
// voice coming back never does; a publish while someone has spoken since the last turn says superseded_by_new_speech.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { startBosun, connect, until, sleep, TOKEN_B } from './helpers.mjs';
import { startFakeMeet, fakeAudio } from './fakemeet.mjs';
import { startFakeElevenLabs, tonePcm, toneWav } from './fakeelevenlabs.mjs';
import { meet } from '../src/meetings/platforms/meet.mjs';
import { Meetings } from '../src/meetings/index.mjs';
import { MEETING_SET } from '../src/events.mjs';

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
  const ev = { transcript: [], speech: [], ended: [] };
  for (const k of Object.keys(ev)) svc.events.on(`meeting-${k}`, (e) => ev[k].push(e));
  try { return await fn(svc, ev, audio); } finally { await svc.stop(); }
}

async function host(svc, token) {
  const c = await connect(svc, token, { capabilities: MCPL });
  Object.assign(c, { registered: [], incoming: [] });
  c.setRequestHandler(z.object({ method: z.literal('push/event'), params: z.any() }), async () => ({ accepted: true }));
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
  c.publish = (channelId, text, turn_seq) => c.request({ method: 'channels/publish', params: { conversationId: '', channelId, turn_seq, content: [{ type: 'text', text }] } }, z.any());
  c.finals = () => c.incoming.filter((m) => m.metadata.final);
  return c;
}
const status = async (c, id) => (await c.call('meeting_status', { meeting_id: id })).json();
async function admitted(c) {
  const { code, url } = fake.newRoom();
  const r = await c.call('meeting_join', { url, live_transcript: true });
  assert.equal(r.isError, false, r.text);
  const id = r.json().meeting_id;
  fake.admit(code);
  await until(async () => (await status(c, id)).state === 'recording', 15_000);
  await until(() => c.registered.some((ch) => ch.id === `bosun:meeting:${id}`), 10_000);
  return { id, code, chId: `bosun:meeting:${id}` };
}
const mics = (code) => fake.room(code).media.filter((m) => 'mic' in m).map((m) => m.mic);
const segments = async (c, id) => (await c.call('meeting_transcript', { meeting_id: id })).json().segments;

function commitSegment(conn, seq, speaker, text) {
  const words = [{ type: 'word', text, start: seq - 1, end: seq, speaker_id: speaker }];
  conn.ws.send(JSON.stringify({ message_type: 'committed_transcript', text }));
  conn.ws.send(JSON.stringify({ message_type: 'committed_transcript_with_timestamps', text, words }));
}

test('28 pauses grow the channel by the new speech and fixed notices while complete revisions remain available', async (t) => {
  await withService(async (svc, ev) => {
    const c = await host(svc);
    const settings = await c.call('speech_settings_set', { turn_max_reopens: 32, turn_hold_complete_ms: 0, transcript_events: 'always' });
    assert.equal(settings.json().effective.turn_max_reopens, 32);
    const { id } = await admitted(c);
    const m = svc.meetings.active.get(id);
    await until(() => m.transcript?.state === 'live', 5000);
    const conn = el.conns.at(-1);
    const fragments = Array.from({ length: 28 }, (_, i) => `Segment ${i + 1} describes the schedule. ${'The report includes the dates, staffing, and budget. '.repeat(6).trim()}`);
    let full = '', oldChannelChars = 0, newChannelChars = 0;
    for (const [i, text] of fragments.entries()) {
      commitSegment(conn, i + 1, 'Alice', text);
      await until(() => c.finals().length === i + 1, 5000);
      const rev = c.finals()[i];
      const previous = c.finals()[i - 1];
      assert.equal(rev.metadata.turn_id, c.finals()[0].messageId);
      assert.equal(rev.metadata.revision, i + 1);
      assert.equal(rev.metadata.supersedes, previous?.messageId ?? null);
      assert.equal(rev.metadata.text_mode, previous ? 'append' : 'full');
      assert.equal(rev.metadata.speaker, 'Alice');
      assert.equal(rev.content[0].text, (previous ? ' ' : '') + text);
      newChannelChars += rev.content[0].text.length;
      if (previous) {
        const notice = c.incoming.find((msg) => msg.tags.includes('bosun:meeting-turn-extended') && msg.metadata.revision === i + 1);
        assert.equal(notice.metadata.turn_id, rev.metadata.turn_id);
        assert.equal(notice.metadata.speaker, 'Alice');
        assert.ok(notice.content[0].text.length <= 80);
        assert.doesNotMatch(JSON.stringify(notice), /Segment |turn_text|text_so_far/);
        newChannelChars += notice.content[0].text.length;
        oldChannelChars += `(Alice went on after "${full}": "${text}" — wait for the whole turn; it comes again, merged, when they are done)`.length;
      }
      full += rev.content[0].text;
      oldChannelChars += full.length;
      assert.ok(newChannelChars <= full.length + i * 80);
    }
    assert.equal(c.finals().filter((msg) => msg.metadata.text_mode === 'full').length, 1);
    assert.equal(c.incoming.length, 55);
    assert.equal(c.incoming.reduce((sum, msg) => sum + msg.content[0].text.length, 0), newChannelChars);
    assert.equal(full, fragments.join(' '));
    assert.ok(newChannelChars < oldChannelChars / 20);
    const recorded = (await segments(c, id)).map((seg) => seg.text);
    assert.deepEqual(recorded, fragments);
    const completeRevisions = ev.transcript.filter((item) => item.final);
    assert.deepEqual(completeRevisions.map((item) => [item.revision, item.text]),
      fragments.map((_, i) => [i + 1, fragments.slice(0, i + 1).join(' ')]));
    assert.equal(c.finals().at(-1).metadata.merged_seqs.map((seq) => recorded[seq - 1]).join(' '), full);
    t.diagnostic(`0.28.2 channel text: ${oldChannelChars} chars. 0.28.3 channel text: ${newChannelChars} chars. Latest transcript: ${full.length} chars.`);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('reconnect replays cannot revise a turn, and a new speaker and the reopening cap split turns', async () => {
  await withService(async (svc) => {
    const c = await host(svc);
    const other = await host(svc, TOKEN_B);
    await c.call('speech_settings_set', { turn_hold_complete_ms: 0, agent_partials: true });
    const { id } = await admitted(c);
    const m = svc.meetings.active.get(id);
    await until(() => m.transcript?.state === 'live', 5000);
    let conn = el.conns.at(-1);
    for (let seq = 1; seq <= 5; seq++) {
      commitSegment(conn, seq, 'Alice', `Here is sentence ${seq}.`);
      await until(() => c.finals().length === seq, 5000);
    }
    assert.deepEqual(c.finals().map((f) => f.metadata.revision), [1, 2, 3, 4, 1]);
    const last = c.finals().at(-1);
    assert.notEqual(last.metadata.turn_id, c.finals()[0].metadata.turn_id);
    const previousConnections = el.conns.length;
    const previous = m.transcript.since();
    el.drop();
    await c.close();
    const reconnected = await host(svc);
    await until(() => reconnected.registered.length === 1 && m.transcript.state === 'live' && el.conns.length > previousConnections, 5000);
    conn = el.conns.at(-1);
    // A repeated final and a delayed older revision from before the reconnect.
    m.transcript.on.final({ ...previous[4] });
    m.transcript.on.final({ ...previous[3] });
    m.transcript.on.partial({ ...previous[3], final: false });
    commitSegment(conn, 6, 'Alice', 'I have something to add.');
    await until(() => reconnected.finals().length === 1, 5000);
    const revision = reconnected.finals()[0];
    assert.equal(revision.metadata.supersedes, last.messageId);
    assert.equal(revision.metadata.turn_id, last.metadata.turn_id);
    commitSegment(conn, 7, 'Bob', 'I have another point.');
    await until(() => reconnected.finals().length === 2, 5000);
    commitSegment(conn, 8, 'Alice', 'I have another point.');
    await until(() => reconnected.finals().length === 3, 5000);
    assert.deepEqual(reconnected.finals().map((f) => [f.metadata.seq, f.metadata.revision, f.metadata.speaker]),
      [[6, 2, 'Alice'], [7, 1, 'Bob'], [8, 1, 'Alice']]);
    assert.equal(reconnected.incoming.length, 4, 'only one reopen and three finals');
    assert.notEqual(reconnected.finals()[2].metadata.turn_id, last.metadata.turn_id);
    const history = await segments(reconnected, id);
    assert.deepEqual(history.map((seg) => seg.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(revision.metadata.merged_seqs.map((seq) => history[seq - 1].text).join(' '),
      'Here is sentence 5. I have something to add.');
    assert.deepEqual(other.registered, []);
    assert.deepEqual(other.incoming, []);
    await reconnected.call('meeting_leave', { meeting_id: id });
    await reconnected.close();
    await other.close();
  });
});

test('a reopen that commits nothing restores the existing revision and counts toward the cap', async () => {
  await withService(async (svc) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_max_reopens: 1, turn_hold_complete_ms: 0 });
    const { id, chId } = await admitted(c);
    const m = svc.meetings.active.get(id);
    await until(() => m.transcript?.state === 'live', 5000);
    const conn = el.conns.at(-1);
    commitSegment(conn, 1, 'Alice', 'This is the first turn.');
    await until(() => c.finals().length === 1, 5000);
    m.transcript.on.partial({ seq: 2, start_s: 1, end_s: 2, final: false, speaker: 'Alice', text: 'I was' });
    const control = (tag) => c.incoming.find((msg) => msg.tags.includes(`bosun:meeting-turn-${tag}`));
    await until(() => control('extended'), 5000);
    assert.equal((await c.publish(chId, 'This is too early.')).dropped, true);
    await until(() => control('restored'), 5000);
    const restored = control('restored');
    assert.equal(restored.metadata.turn_id, c.finals()[0].metadata.turn_id);
    assert.equal(restored.metadata.revision, 1);
    assert.equal(restored.metadata.reopen_attempt, control('extended').metadata.reopen_attempt);
    assert.equal(c.finals().length, 1);
    commitSegment(conn, 2, 'Alice', 'Now the speaker continues.');
    await until(() => c.finals().length === 2, 5000);
    assert.equal(c.finals()[1].metadata.revision, 1);
    assert.notEqual(c.finals()[1].metadata.turn_id, restored.metadata.turn_id);
    assert.equal((await c.publish(chId, 'Thanks for explaining.', restored.metadata.turn_seq)).delivered, true);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('which finals end a sentence (turn_hold_complete_ms): questions and full sentences; not a trailing "and", "the", "що" or "…"', () => {
  const done = (t) => Meetings.prototype.turnComplete.call(null, t);
  for (const t of ['Can you check that?', 'What do you think?”', 'The budget is fine.', 'Мені здається, що все гаразд.', 'Das passt schon!']) assert.equal(done(t), true, t);
  for (const t of ['So I was thinking about the', 'And then we went to the.', 'I think that.', 'Я думаю, що.', 'Well…', 'Wait...', 'Okay.', 'so', '']) assert.equal(done(t), false, t);
});

test('what was said of an utterance cut off: whole pieces played, and the whole words of the piece playing', () => {
  const said = (t, u) => Meetings.prototype.spokenSoFar.call({ now: () => 10_000 + t }, { startedAt: 10_000, pieces: ['Fourth.'], ...u });
  const timeline = [{ text: 'One two three.', start: 0, end: 1000 }, { text: 'Four five six seven.', start: 1000, end: 2000 }, { text: 'Eight.', start: 2000, end: 2500 }];
  assert.deepEqual(said(1500, { timeline }), { said: 'One two three. Four five', unsaid: 'six seven. Eight. Fourth.' });
  assert.deepEqual(said(100, { timeline }), { said: '', unsaid: 'One two three. Four five six seven. Eight. Fourth.' });
  assert.deepEqual(said(3000, { timeline, synthPiece: 'Ninth.' }), { said: 'One two three. Four five six seven. Eight.', unsaid: 'Ninth. Fourth.' });
  assert.deepEqual(said(500, { timeline: null }), { said: null, unsaid: '' });
});

test('two fragments within turn_hold_ms reach the agent as one merged final (one turn, merged_seqs); meeting_transcript keeps both', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_hold_ms: 1500 });
    const { id } = await admitted(c);
    phrases('So I was thinking about the', 'budget for next year.');
    // The stand-in commits after 1 s of silence; the second stretch starts 1.2 s after the first ended, so its first
    // partial comes ~0.7 s after the first final (within the 1.5 s hold).
    audio.say(Buffer.concat([tonePcm(1.5), silence(1.2), tonePcm(1.5)]));
    await until(() => c.finals().length === 1, 20_000);
    await sleep(2500);
    assert.equal(c.finals().length, 1, 'one turn');
    const f = c.finals()[0];
    assert.equal(f.content[0].text, 'So I was thinking about the budget for next year.');
    assert.deepEqual(f.metadata.merged_seqs, [1, 2]);
    assert.equal(f.metadata.seq, 2);
    assert.equal(f.messageId, `${id}:2`);
    assert.ok(f.metadata.held_ms >= 280 && f.metadata.held_ms < 800, `held ${f.metadata.held_ms} ms after the last final (a complete sentence: 300)`);
    assert.deepEqual((await segments(c, id)).map((s) => s.text), ['So I was thinking about the', 'budget for next year.']);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('a fragment after turn_hold_ms is a turn of its own (turn_extend_s 0: no reopening); turn_hold_ms 0 delivers every final at once (0.17.0)', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_hold_ms: 1000, turn_extend_s: 0 });
    const { id } = await admitted(c);
    phrases('So I was thinking about the', 'budget for next year.');
    // Second stretch 3 s after the first: its final is 2 s after the first, which went after 1 s.
    audio.say(Buffer.concat([tonePcm(1.5), silence(3), tonePcm(1.5)]));
    await until(() => c.finals().length === 2, 20_000);
    const [a, b] = c.finals();
    assert.equal(a.content[0].text, 'So I was thinking about the');
    assert.equal(b.content[0].text, 'budget for next year.');
    assert.equal(a.metadata.merged_seqs, undefined);
    assert.ok(a.metadata.held_ms >= 980 && a.metadata.held_ms < 1500, `incomplete: held ${a.metadata.held_ms} ms`);
    assert.ok(b.metadata.held_ms < 700, `complete: held ${b.metadata.held_ms} ms`);
    // Off: at once, no held_ms.
    await c.call('speech_settings_set', { turn_hold_ms: 0 });
    phrases('So I was thinking about the', 'budget for next year.');
    audio.say(Buffer.concat([tonePcm(1.5), silence(1.2), tonePcm(1.5)]));
    await until(() => c.finals().length === 4, 20_000);
    assert.deepEqual(c.finals().slice(2).map((f) => [f.content[0].text, f.metadata.held_ms]), [['So I was thinking about the', undefined], ['budget for next year.', undefined]]);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('added latency at the defaults: ~300 ms after a question or full sentence, ~900 ms after a fragment', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    const { id } = await admitted(c);
    phrases('Can you check the numbers?', 'I was thinking that', 'The plan looks good to me.');
    audio.say(Buffer.concat([tonePcm(1.5), silence(3), tonePcm(1.5), silence(3), tonePcm(1.5)]));
    await until(() => c.finals().length === 3, 25_000);
    const held = c.finals().map((f) => f.metadata.held_ms);
    console.log(`MEASURE turn hold (defaults 900/300): question ${held[0]} ms, fragment ${held[1]} ms, sentence ${held[2]} ms`);
    assert.ok(held[0] >= 295 && held[0] < 450, `question ${held[0]}`);
    assert.ok(held[1] >= 895 && held[1] < 1100, `fragment ${held[1]}`);
    assert.ok(held[2] >= 295 && held[2] < 450, `sentence ${held[2]}`);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('ack_on_final plays once per real turn: not on the first fragment, once when the merged turn ends', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { ack_on_final: true, ack_phrases: ['Mhm.'], ack_delay_ms: 0, ack_cooldown_s: 0, turn_hold_ms: 1500, turn_hold_complete_ms: 1500 });
    const { id } = await admitted(c);
    phrases('I have a few points here.', 'The first one is the budget.');
    audio.say(Buffer.concat([tonePcm(1.5), silence(1.2), tonePcm(1.5)]));
    await until(() => c.finals().length === 1, 20_000);
    await until(() => audio.players.length === 1, 5000);
    assert.ok(audio.players[0].startedAt >= c.finals()[0].at - 50, 'the clip after the turn went to the agent, not after the first fragment');
    await sleep(2500);
    assert.equal(audio.players.length, 1, 'one clip');
    assert.equal(c.finals()[0].content[0].text, 'I have a few points here. The first one is the budget.');
    assert.equal((await status(c, id)).acks, 1);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('barge-in: someone speaking over Bosun stops it at once, mutes, drops the channel text waiting, tells the channel what was said; their turn arrives as usual', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_hold_ms: 300 });
    const { id, code, chId } = await admitted(c);
    const r = await c.publish(chId, 'This is the first sentence of a rather long answer. And here is a second sentence that keeps on going for a while.');
    assert.equal(r.superseded_by_new_speech, false);
    await until(() => audio.players.length === 1, 10_000);
    await c.publish(chId, 'And a third sentence that should never be heard by anyone.');
    phrases('Wait, stop, I have a question.');
    audio.say(tonePcm(2));
    const t0 = Date.now();
    await until(() => ev.speech.length === 1, 10_000);
    const s = ev.speech[0];
    console.log(`MEASURE barge-in: stopped ${Date.now() - t0} ms after the interruption started (2 words: partials every 0.5 s)`);
    assert.equal(s.state, 'interrupted');
    assert.equal(s.barge_in, true);
    assert.ok('This is the first sentence of a rather long answer.'.startsWith(s.said) || s.said.startsWith('This is the first'), s.said);
    assert.ok(audio.players[0].stopped, 'playback stopped');
    await until(() => mics(code).length === 2);
    assert.deepEqual(mics(code), [true, false], 'muted again');
    const note = c.incoming.find((m) => m.tags.includes('bosun:meeting-interrupted'));
    assert.ok(note, 'the channel is told');
    assert.equal(note.metadata.interrupted, true);
    assert.equal(note.metadata.said, s.said);
    assert.match(note.metadata.unsaid, /third sentence/);
    assert.equal(note.author.id, 'bosun');
    assert.match(note.content[0].text, /^\(interrupted at "/);
    // Their turn comes as usual; nothing more of the answer is said.
    await until(() => c.finals().length === 1, 15_000);
    assert.equal(c.finals()[0].content[0].text, 'Wait, stop, I have a question.');
    assert.ok(c.incoming.indexOf(note) < c.incoming.indexOf(c.finals()[0]), 'the note before their turn');
    await sleep(1500);
    assert.equal(audio.players.length, 1);
    assert.equal((await status(c, id)).barge_ins, 1);
    // Off: speaking over it changes nothing.
    await c.call('speech_settings_set', { barge_in: false });
    await c.publish(chId, 'One more short answer for the record.');
    await until(() => audio.players.length === 2, 10_000);
    phrases('Wait, stop, I have a question.');
    audio.say(tonePcm(2));
    await until(() => ev.speech.length === 2, 15_000);
    assert.equal(ev.speech[1].state, 'done');
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('barge-in counts only new words: one word, or agreeing ("yeah, mhm"), doesn\'t stop Bosun; meeting_speak is stopped like channel text', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    const { id, code } = await admitted(c);
    await c.call('meeting_speak', { meeting_id: id, text: 'Here is a long statement that I am going to make right now. It has two sentences.' });
    await until(() => audio.players.length === 1, 10_000);
    phrases('Yeah mhm okay right.');
    audio.say(tonePcm(2.5));
    await sleep(2800);
    assert.equal(ev.speech.length, 0, 'still speaking');
    phrases('No no, that is wrong.');
    audio.say(tonePcm(2));
    await until(() => ev.speech.length === 1, 10_000);
    assert.equal(ev.speech[0].state, 'interrupted');
    assert.equal(ev.speech[0].barge_in, true);
    await until(() => mics(code).length === 2);
    assert.deepEqual(mics(code), [true, false]);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('echo: Bosun\'s own words coming back never barge in (and their final is marked echo_suspected); with speaker labels, speech while the page shows nobody else doesn\'t either', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    const { id, code, chId } = await admitted(c);
    const said = 'Hello Misha, this is a test of the echo in this meeting.';
    await c.publish(chId, said);
    await until(() => audio.players.length === 1, 10_000);
    phrases(said); // what someone's microphone picked up from their speakers
    audio.say(tonePcm(2.5));
    await until(() => ev.speech.length === 1, 15_000);
    assert.equal(ev.speech[0].state, 'done');
    assert.equal(ev.speech[0].barge_in, undefined);
    await until(() => c.finals().length === 1, 15_000);
    assert.equal(c.finals()[0].metadata.echo_suspected, true);
    assert.ok(c.finals()[0].tags.includes('bosun:echo-suspected'));
    assert.equal(c.finals()[0].metadata.held_ms, undefined, 'not held');
    // Speaker labels work in this call (host-1 was shown); then only Bosun's voice is in the mix (nobody else shown).
    fake.room(code).speaking = 'host-1';
    await until(async () => (await status(c, id)).speaker_labels === 'seen', 5000);
    fake.room(code).speaking = null;
    await sleep(800);
    await c.publish(chId, 'A second answer that runs for a few seconds at least.');
    await until(() => audio.players.length === 2, 10_000);
    phrases('Completely different words heard here now.');
    audio.say(tonePcm(2));
    await until(() => ev.speech.length === 2, 15_000);
    assert.equal(ev.speech[1].state, 'done', 'nobody else was shown speaking');
    // The same while host-1 is shown speaking: a barge-in.
    await c.publish(chId, 'A third answer that also runs for a few seconds at least.');
    await until(() => audio.players.length === 3, 10_000);
    fake.room(code).speaking = 'host-1';
    phrases('Completely different words heard here now.');
    audio.say(tonePcm(2));
    await until(() => ev.speech.length === 3, 15_000);
    assert.equal(ev.speech[2].state, 'interrupted');
    assert.equal(ev.speech[2].interrupted_by, 'host-1');
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('stale answer: a publish while someone has spoken since the last turn (a turn still held) is said all the same, with superseded_by_new_speech', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_hold_ms: 3000, turn_hold_complete_ms: 3000 });
    const { id, chId } = await admitted(c);
    phrases('Here is the first part.', 'And the second part.');
    audio.say(tonePcm(1.5));
    await until(() => c.finals().length === 1, 15_000);
    const r1 = await c.publish(chId, 'Okay.');
    assert.equal(r1.superseded_by_new_speech, false);
    assert.equal(r1.last_turn_seq, 1);
    await until(() => ev.speech.length === 1, 10_000);
    // More speech: held, so the agent hasn't got it; an answer now is flagged, and still spoken.
    audio.say(tonePcm(1.5));
    await until(async () => (await segments(c, id)).length === 2, 15_000);
    assert.equal(c.finals().length, 1);
    const r2 = await c.publish(chId, 'So about the first part.');
    assert.equal(r2.delivered, true);
    assert.equal(r2.superseded_by_new_speech, true);
    assert.equal(r2.last_turn_seq, 1);
    await until(() => ev.speech.length === 2, 10_000);
    assert.equal(ev.speech[1].state, 'done', 'said all the same');
    await until(() => c.finals().length === 2, 10_000);
    const r3 = await c.publish(chId, 'Got it.');
    assert.equal(r3.superseded_by_new_speech, false);
    assert.equal(r3.last_turn_seq, 2);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('a turn still held when the meeting ends reaches the channel before it closes (transcript_events never)', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_hold_ms: 5000, turn_hold_complete_ms: 5000, transcript_events: 'never' });
    const { id } = await admitted(c);
    phrases('Last words before I go.');
    audio.say(tonePcm(1.5));
    await until(async () => (await segments(c, id)).length === 1, 15_000);
    assert.equal(c.finals().length, 0, 'held');
    await c.call('meeting_leave', { meeting_id: id });
    await until(() => c.finals().length === 1, 5000);
    assert.equal(c.finals()[0].content[0].text, 'Last words before I go.');
    await c.close();
  });
});

test('Bosun\'s own voice delivered while someone\'s turn is held: the publish is still superseded, last_turn_seq doesn\'t move', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_hold_ms: 5000, turn_hold_complete_ms: 5000 });
    const { id, chId } = await admitted(c);
    phrases('Here is my question for you.');
    audio.say(tonePcm(1.5));
    await until(async () => (await segments(c, id)).length === 1, 15_000);
    const said = 'Hello Misha, this is a test of the echo in this meeting.';
    const r1 = await c.publish(chId, said);
    assert.equal(r1.superseded_by_new_speech, true);
    await until(() => audio.players.length === 1, 10_000);
    phrases(said);
    audio.say(tonePcm(2));
    await until(() => c.finals().some((f) => f.metadata.echo_suspected), 15_000);
    assert.equal(c.finals().filter((f) => !f.metadata.echo_suspected).length, 0, 'the question still held');
    const r2 = await c.publish(chId, 'More.');
    assert.equal(r2.superseded_by_new_speech, true);
    assert.equal(r2.last_turn_seq, 0);
    await until(() => c.finals().some((f) => !f.metadata.echo_suspected), 10_000);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('a segment already being said when the final before it arrives (its timestamped copy late) holds that final until it ends: one turn', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    // Without the later segment the first one (a complete sentence) would go after 300 ms.
    await c.call('speech_settings_set', { turn_hold_ms: 4000, turn_hold_complete_ms: 300 });
    const { id } = await admitted(c);
    el.st.stampDelayMs = 1200;
    try {
      phrases('Here is the first part.', 'And here comes the second part now.');
      audio.say(Buffer.concat([tonePcm(1.5), silence(1.3), tonePcm(2.5)]));
      await until(() => c.finals().length === 1, 20_000);
      await sleep(1000);
      assert.equal(c.finals().length, 1);
      assert.equal(c.finals()[0].content[0].text, 'Here is the first part. And here comes the second part now.');
    } finally { el.st.stampDelayMs = 0; }
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('a reply still being synthesized is not Bosun\'s voice yet: someone saying the same words goes on with their turn (merged, not echo)', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_hold_ms: 5000, turn_hold_complete_ms: 300 });
    const { id, chId } = await admitted(c);
    el.st.ttsDelayMs = 4000;
    try {
      phrases('So I was thinking about the', 'budget for next year.');
      audio.say(tonePcm(1.5));
      await until(async () => (await segments(c, id)).length === 1, 15_000);
      await c.publish(chId, 'The budget for next year is approved.');
      audio.say(Buffer.concat([silence(0.2), tonePcm(1.5)]));
      await until(() => c.finals().length === 1, 15_000);
      assert.equal(audio.players.length, 0, 'the reply still being synthesized');
      assert.equal(c.finals()[0].content[0].text, 'So I was thinking about the budget for next year.');
      assert.equal(c.finals()[0].metadata.echo_suspected, undefined);
    } finally { el.st.ttsDelayMs = 0; }
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('an uploaded audio file is never cut off by barge-in (no text to tell its echo by)', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    const { id } = await admitted(c);
    const up = (await c.call('upload_create', { filename: 'tone.wav' })).json();
    const put = await fetch(up.put_url, { method: 'PUT', body: toneWav(4) });
    assert.equal(put.status, 201);
    await c.call('meeting_speak', { meeting_id: id, audio_file_id: up.file_id });
    await until(() => audio.players.length === 1, 10_000);
    phrases('Wait, stop, I have a question.');
    audio.say(tonePcm(2));
    await until(() => ev.speech.length === 1, 15_000);
    assert.equal(ev.speech[0].state, 'done');
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('still thinking: the speaker goes on after their turn went to the agent and before it answered: turn_extended at once, the publish for the old turn dropped, the merged turn later; one acknowledgement', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_hold_ms: 300, ack_on_final: true, ack_phrases: ['Mhm.'], ack_delay_ms: 1500 });
    const { id, chId } = await admitted(c);
    phrases('I have a question about the budget.', 'And also about the timeline.');
    audio.say(Buffer.concat([tonePcm(1.5), silence(1.8), tonePcm(1.5)]));
    await until(() => c.finals().length === 1, 15_000);
    const first = c.finals()[0];
    assert.equal(first.content[0].text, 'I have a question about the budget.');
    assert.equal(first.metadata.turn_seq, 1);
    // The agent is still thinking; the speaker goes on.
    await until(() => c.incoming.some((m) => m.tags.includes('bosun:meeting-turn-extended')), 10_000);
    const ext = c.incoming.find((m) => m.tags.includes('bosun:meeting-turn-extended'));
    assert.equal(ext.metadata.turn_seq, 1);
    assert.equal(ext.metadata.turn_id, first.metadata.turn_id);
    assert.equal(ext.metadata.revision, 2);
    assert.equal(ext.metadata.turn_text, undefined);
    assert.equal(ext.metadata.text_so_far, undefined);
    assert.doesNotMatch(ext.content[0].text, /about the budget|about the timeline/);
    assert.equal(ext.author.id, 'bosun');
    assert.ok(ext.at - first.at < 2500, `${ext.at - first.at} ms after the first part`);
    // Its answer to the first part: not said.
    const r = await c.publish(chId, 'Sure, the budget is fine.');
    assert.deepEqual([r.delivered, r.dropped, r.reason, r.turn_seq], [false, true, 'superseded_by_new_speech', 1]);
    assert.equal(r.messageId, undefined);
    // The whole turn when they are done.
    await until(() => c.finals().length === 2, 15_000);
    const merged = c.finals()[1];
    assert.equal(merged.content[0].text, ' And also about the timeline.');
    assert.equal(merged.metadata.turn_id, first.metadata.turn_id);
    assert.equal(merged.metadata.revision, 2);
    assert.equal(merged.metadata.supersedes, first.messageId);
    assert.equal(merged.metadata.text_mode, 'append');
    assert.equal(merged.metadata.extends_turn, 1);
    assert.deepEqual(merged.metadata.merged_seqs, [1, 2]);
    assert.equal(merged.metadata.turn_seq, 2);
    // One clip, at the real end (the first part's was still waiting when they went on).
    await until(() => audio.players.length === 1, 5000);
    assert.ok(audio.players[0].startedAt >= merged.at, 'after the merged turn');
    // The answer to the merged turn is said.
    const r2 = await c.publish(chId, 'Both look fine.');
    assert.equal(r2.delivered, true);
    assert.equal(r2.superseded_by_new_speech, false);
    assert.equal(r2.turn_seq, 2);
    await until(() => ev.speech.length === 1, 15_000);
    assert.equal(ev.speech[0].state, 'done');
    // A late publish naming the old turn is still dropped.
    assert.equal((await c.publish(chId, 'About the budget again.', first.metadata.turn_seq)).dropped, true);
    const st = await status(c, id);
    assert.equal(st.turns_extended, 1);
    assert.equal(st.publishes_dropped, 2);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('superseded_publish "speak": the publish for the reopened turn is said, flagged; once answered, a turn is not reopened', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_hold_ms: 300, superseded_publish: 'speak' });
    const { id, chId } = await admitted(c);
    phrases('I have a question about the budget.', 'And also about the timeline.');
    audio.say(Buffer.concat([tonePcm(1.5), silence(1.8), tonePcm(1.5)]));
    await until(() => c.incoming.some((m) => m.tags.includes('bosun:meeting-turn-extended')), 15_000);
    const r = await c.publish(chId, 'Sure.');
    assert.equal(r.delivered, true);
    assert.equal(r.superseded_by_new_speech, true);
    assert.equal(r.turn_seq, 1);
    await until(() => audio.players.length === 1, 10_000); // said (and cut off by barge-in, as they are still talking)
    await until(() => ev.speech.length === 1, 15_000);
    await until(() => c.finals().length === 2, 15_000);
    assert.equal(c.finals()[1].metadata.extends_turn, 1);
    // Answered (a publish for turn 2) before they go on: their next words are a turn of their own.
    await c.publish(chId, 'Okay.');
    await until(() => ev.speech.length === 2, 15_000);
    phrases('A completely new topic now.');
    audio.say(tonePcm(1.5));
    await until(() => c.finals().length === 3, 15_000);
    assert.equal(c.finals()[2].metadata.extends_turn, undefined);
    assert.equal(c.finals()[2].metadata.revision, 1);
    assert.notEqual(c.finals()[2].metadata.turn_id, c.finals()[1].metadata.turn_id);
    assert.equal(c.incoming.filter((m) => m.tags.includes('bosun:meeting-turn-extended')).length, 1);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('echo vocabulary is only what has begun to play: someone saying the words of a piece still being synthesized does barge in', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    const { id, chId } = await admitted(c);
    await c.publish(chId, 'Let me check the figures first, and then I will come back to you with all of the details you asked for.');
    await until(() => audio.players.length === 1, 10_000);
    await sleep(300);
    el.st.ttsDelayMs = 6000;
    try {
      await c.publish(chId, 'The budget for next year is approved.');
      phrases('The budget for next year is approved.');
      audio.say(tonePcm(2));
      await until(() => ev.speech.length === 1, 15_000);
      assert.equal(ev.speech[0].state, 'interrupted');
      assert.equal(ev.speech[0].barge_in, true);
    } finally { el.st.ttsDelayMs = 0; }
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('a final of speech that ended before Bosun began to play (its timestamped copy late) is no barge-in', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await host(svc);
    await c.call('speech_settings_set', { turn_hold_ms: 300 });
    const { id, chId } = await admitted(c);
    el.st.stampDelayMs = 1400;
    try {
      phrases('One two three four five six seven.');
      audio.say(tonePcm(1));
      await sleep(1700); // the speech is over (its plain commit comes ~1 s after); the final comes ~1.4 s later
      await c.publish(chId, 'Here is a long answer that keeps going for several seconds at least.');
      await until(() => audio.players.length === 1, 10_000);
      await until(async () => (await segments(c, id)).length === 1, 10_000);
      await until(() => ev.speech.length === 1, 15_000);
      assert.equal(ev.speech[0].state, 'done');
    } finally { el.st.stampDelayMs = 0; }
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});
