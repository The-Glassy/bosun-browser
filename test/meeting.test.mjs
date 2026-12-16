// Meetings against a local Meet stand-in (fakemeet.mjs) with a fake audio backend: join as a guest (mic and camera
// off, name, ask to join), waiting room, admission, the announcement before recording, chat events, opt-out (stop,
// delete, confirm, leave), automatic leaving, status, retention, and what is refused. The real audio pipeline is in
// meeting-audio.test.mjs (Linux with PulseAudio).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startBosun, connect, until, sleep, TOKEN_B, tmpDir } from './helpers.mjs';
import { startFakeMeet, fakeAudio } from './fakemeet.mjs';
import { meet } from '../src/meetings/platforms/meet.mjs';
import { transition, sweepRecordings, announcement, CONFIRM_DELETED, Meetings } from '../src/meetings/index.mjs';

let fake;
before(async () => { fake = await startFakeMeet(); });
after(async () => { await fake.close(); });

async function withService(fn, { env = {}, meetings = {}, audioOpts = {} } = {}) {
  const audio = fakeAudio(audioOpts);
  const svc = await startBosun({ KEEPALIVE: '0', ...env }, { meetings: { audio, platformFor: (u) => (u.startsWith(fake.base) ? meet : null), pollMs: 200, ...meetings } });
  const ev = { chat: [], optout: [], ended: [], announce: [] };
  for (const k of Object.keys(ev)) svc.events.on(`meeting-${k}`, (e) => ev[k].push(e));
  try { return await fn(svc, ev, audio); } finally { await svc.stop(); }
}

const status = async (c, id) => (await c.call('meeting_status', { meeting_id: id })).json();

test('join as a guest: mic and camera off, name, ask to join; waiting until admitted; announcement in the chat BEFORE recording starts', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    const r = await c.call('meeting_join', { url });
    assert.equal(r.isError, false, r.text);
    const j = r.json();
    assert.match(j.meeting_id, /^m[0-9a-f]{12}$/);
    assert.equal(j.state, 'waiting');
    assert.deepEqual(fake.room(code).guest, { name: 'Notetaker', mic: false, cam: false });
    await sleep(600);
    assert.equal((await status(c, j.meeting_id)).state, 'waiting');
    assert.equal(audio.recorders.length, 0);
    fake.admit(code);
    await until(async () => (await status(c, j.meeting_id)).state === 'recording', 15_000);
    const room = fake.room(code);
    assert.deepEqual(room.chat.map((m) => m.text), announcement(null));
    assert.match(room.chat[0].text, /^An AI notetaker is recording the audio of this call for notes\. .*'please don't record'/);
    assert.match(room.chat[1].text, /^Ein KI-Notizassistent zeichnet den Ton dieses Anrufs für Notizen auf\. .*bitte nicht aufnehmen/);
    const announcedAt = room.log.filter((l) => l[0] === 'chat').at(-1)[1];
    assert.ok(audio.recorders[0].startedAt >= announcedAt, 'recording started only after the announcement');
    const s = await status(c, j.meeting_id);
    assert.deepEqual(s.announce, { mode: 'chat', source: 'default', sent_to: 'everyone' });
    assert.deepEqual(s.optout, { mode: 'on', source: 'default' });
    assert.equal(s.participants, 3);
    assert.equal(s.recording.path, path.join(svc.dataDir, 'recordings', 'alice', `${j.meeting_id}.ogg`));
    assert.equal(fs.statSync(s.recording.path).mode & 0o777, 0o600);
    // The meeting is not the agent's session: it doesn't show up there and survives the agent disconnecting.
    assert.deepEqual((await c.call('sessions')).json(), []);
    await c.close();
    await sleep(500);
    const c2 = await connect(svc);
    assert.equal((await status(c2, j.meeting_id)).state, 'recording');
    // Another tenant can't see or touch it.
    const b = await connect(svc, TOKEN_B);
    for (const [tool, args] of [['meeting_status', {}], ['meeting_leave', {}], ['meeting_chat_read', {}], ['meeting_recording_delete', {}]]) {
      assert.match((await b.call(tool, { meeting_id: j.meeting_id, ...args })).text, /no meeting/, tool);
    }
    assert.deepEqual((await b.call('meeting_status')).json(), []);
    // Leaving: the call is left, the recording kept, bosun:meeting-ended with the reference.
    const left = (await c2.call('meeting_leave', { meeting_id: j.meeting_id })).json();
    assert.equal(left.state, 'ended');
    assert.equal(left.reason, 'left');
    assert.ok(room.left, 'clicked Leave call');
    await until(() => ev.ended.length === 1);
    const e = ev.ended[0];
    assert.equal(e.meeting_id, j.meeting_id);
    assert.equal(e.reason, 'left');
    assert.ok(e.duration_s >= 0);
    assert.ok(e.bytes > 4);
    assert.equal(e.recording.path, s.recording.path);
    assert.equal(e.recording.bytes, e.bytes);
    assert.equal(e.recording.uri, undefined); // a file:// URI inside the container can't be fetched by anyone
    assert.match(e.recording.next, /recording_get/);
    assert.equal(audio.recorders[0].killed, false); // stopped cleanly, file finalized
    assert.equal(svc.manager.used, 0);
    await Promise.all([b.close(), c2.close()]);
  });
});

test('chat: every message from others is an event (own messages are not), readable with meeting_chat_read, and meeting_chat_send posts', async () => {
  await withService(async (svc, ev) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.open(code); // no waiting room
    const id = (await c.call('meeting_join', { url, name: 'Notes Bot', announce_text: 'Notes Bot records audio for notes.' })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    fake.say(code, 'Alex Example', 'Hello there');
    fake.say(code, 'Sam Sample', 'Agenda: budget, hiring');
    await until(() => ev.chat.length === 2, 5000);
    assert.deepEqual(ev.chat.map((e) => [e.meeting_id, e.sender, e.text]), [[id, 'Alex Example', 'Hello there'], [id, 'Sam Sample', 'Agenda: budget, hiring']]);
    assert.equal((await c.call('meeting_chat_send', { meeting_id: id, text: 'Thanks, noted.' })).isError, false);
    await until(() => fake.room(code).chat.some((m) => m.text === 'Thanks, noted.'));
    await sleep(600);
    assert.equal(ev.chat.length, 2); // the announcement and our reply are not reported back
    const read = (await c.call('meeting_chat_read', { meeting_id: id })).json();
    assert.deepEqual(read.messages.map((m) => [m.seq, m.sender, m.text]), [[1, 'Alex Example', 'Hello there'], [2, 'Sam Sample', 'Agenda: budget, hiring']]);
    assert.deepEqual((await c.call('meeting_chat_read', { meeting_id: id, since: 1 })).json().messages.map((m) => m.seq), [2]);
    // A participant writing "the call has ended" in the chat does not end it.
    fake.say(code, 'Alex Example', 'The call has ended for me soon, I have to go');
    await sleep(800);
    assert.equal((await status(c, id)).state, 'recording');
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('announce: chat turned off by the host (Meet has no chat to the host alone): recorded anyway, announce failed and an event', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.open(code);
    fake.set(code, { chatOff: true });
    const id = (await c.call('meeting_join', { url })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    const s = await status(c, id);
    assert.equal(s.error, undefined);
    assert.deepEqual([s.announce.mode, s.announce.sent_to, s.announce.reason], ['chat', 'failed', 'chat-restricted']);
    assert.deepEqual(s.announce.failures.map((f) => [f.to, f.reason]), [['everyone', 'chat-restricted'], ['host', 'host-unreachable']]);
    assert.match(s.announce.failures[0].error, /chat is turned off for participants/);
    assert.equal(fake.room(code).chat.length, 0);
    assert.equal(audio.recorders.length, 1);
    assert.deepEqual([ev.announce.length, ev.announce[0].meeting_id, ev.announce[0].sent_to, ev.announce[0].reason], [1, id, 'failed', 'chat-restricted']);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('meeting defaults resolve from call, tenant, installation, then Bosun', async () => {
  const installation = {
    bot_name: 'Installation bot', announce: 'none', announce_text: 'Installation notice',
    owner_name: 'Installation owner', optout_detection: false, alone_leave_sec: 60, first_joiner_wait_sec: 180,
  };
  const tenant = {
    bot_name: 'Tenant bot', announce: 'chat', announce_text: 'Tenant notice',
    owner_name: 'Tenant owner', optout_detection: true, alone_leave_sec: 45, first_joiner_wait_sec: 90,
  };
  const call = {
    bot_name: 'Call bot', announce: 'chat', announce_text: '', owner_name: 'Call owner',
    optout_detection: false, alone_leave_sec: 12, first_joiner_wait_sec: 24,
  };
  const defaults = {
    bot_name: 'Notetaker', announce: 'chat', announce_text: null, owner_name: null,
    optout_detection: true, alone_leave_sec: 30, first_joiner_wait_sec: 120,
  };
  async function check(client, expected, source, args = {}) {
    const { code, url } = fake.newRoom();
    fake.open(code);
    const joined = await client.call('meeting_join', { url, ...args });
    assert.equal(joined.isError, false, joined.text);
    const id = joined.json().meeting_id;
    await until(async () => (await status(client, id)).state === 'recording', 15_000);
    const notice = expected.announce_text ? [expected.announce_text] : announcement(
      expected.owner_name, { optOutDetection: expected.optout_detection },
    );
    const values = { ...expected, announce_text: notice };
    assert.deepEqual((await status(client, id)).meeting_settings, Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, { value, source }]),
    ));
    assert.equal(fake.room(code).guest.name, expected.bot_name);
    assert.deepEqual(fake.room(code).chat.map(({ text }) => text), expected.announce === 'none' ? [] : notice);
    await client.call('meeting_leave', { meeting_id: id });
  }
  await withService(async (svc) => {
    const alice = await connect(svc);
    const bob = await connect(svc, TOKEN_B);
    try {
      const saved = await alice.call('speech_settings_set', tenant);
      assert.equal(saved.isError, false, saved.text);
      assert.deepEqual(saved.json().settings, tenant);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(svc.dataDir, 'speech-settings', 'alice.json'), 'utf8')), tenant);
      await check(alice, tenant, 'tenant');
      const { bot_name, ...args } = call;
      await check(alice, call, 'call', { ...args, name: bot_name });
      await check(bob, installation, 'installation');
      const reset = await alice.call('speech_settings_set', Object.fromEntries(Object.keys(tenant).map((key) => [key, null])));
      assert.deepEqual(reset.json().settings, {});
      await check(alice, installation, 'installation');
    } finally { await Promise.all([alice.close(), bob.close()]); }
  }, { env: {
    MEETING_BOT_NAME: installation.bot_name, MEETING_ANNOUNCE: installation.announce,
    MEETING_ANNOUNCE_TEXT: installation.announce_text, MEETING_OWNER: installation.owner_name,
    MEETING_OPTOUT: 'off', MEETING_ALONE_LEAVE_SEC: '60', MEETING_FIRST_JOINER_WAIT_SEC: '180',
  } });
  await withService(async (svc) => {
    const client = await connect(svc);
    try { await check(client, defaults, 'default'); } finally { await client.close(); }
  });
});

test('MEETING_ANNOUNCE=none suppresses the configured notice, preserves opt-out and can be overridden per call', async () => {
  await withService(async (svc, ev) => {
    const c = await connect(svc);
    const n = fake.newRoom();
    fake.open(n.code);
    const nid = (await c.call('meeting_join', { url: n.url })).json().meeting_id;
    await until(async () => (await status(c, nid)).state === 'recording', 15_000);
    assert.deepEqual((await status(c, nid)).announce, { mode: 'none', source: 'installation', sent_to: 'none' });
    assert.equal(fake.room(n.code).chat.length, 0);
    const file = (await status(c, nid)).recording.path;
    fake.say(n.code, 'Alex Example', "please don't record");
    await until(() => ev.optout.length === 1, 5000);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(fake.room(n.code).chat.filter((m) => m.self).map((m) => m.text), [CONFIRM_DELETED]);
    assert.equal(ev.announce.length, 0);
    await until(() => ev.ended.some((e) => e.meeting_id === nid), 5000);
    const room = fake.newRoom();
    fake.open(room.code);
    const id = (await c.call('meeting_join', { url: room.url, announce: 'chat' })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    assert.deepEqual((await status(c, id)).announce, { mode: 'chat', source: 'call', sent_to: 'everyone' });
    assert.deepEqual(fake.room(room.code).chat.map((m) => m.text), ['This call is recorded.']);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  }, { env: { MEETING_ANNOUNCE: 'none', MEETING_ANNOUNCE_TEXT: 'This call is recorded.' } });
});

for (const [config, args, source] of [['off', {}, 'installation'], ['on', { optout_detection: false }, 'call']]) {
  test(`opt-out detection off from ${source} delivers chat and leaves recording under manual control`, async () => {
    await withService(async (svc, ev, audio) => {
      const c = await connect(svc);
      const pushes = [];
      const detach = svc.events.attach('alice', async (event) => { pushes.push(event); return true; });
      const { code, url } = fake.newRoom();
      fake.open(code);
      const joined = await c.call('meeting_join', { url, ...args });
      assert.equal(joined.isError, false, joined.text);
      const id = joined.json().meeting_id;
      await until(async () => (await status(c, id)).state === 'recording', 15_000);
      const initial = await status(c, id);
      assert.deepEqual(initial.optout, { mode: 'off', source });
      const room = fake.room(code);
      assert.match(room.chat[0].text, /tell the meeting organizer\.$/);
      assert.match(room.chat[1].text, /sagt der Meeting-Leitung Bescheid\.$/);

      const objection = "please don't record";
      fake.say(code, 'Alex Example', objection);
      fake.say(code, 'Sam Sample', 'Hello');
      await until(() => pushes.length >= 2, 5000);
      assert.deepEqual(pushes.map((e) => [e.tags[0], e.origin.meeting_id, e.origin.sender, e.origin.text]), [
        ['bosun:meeting-chat', id, 'Alex Example', objection],
        ['bosun:meeting-chat', id, 'Sam Sample', 'Hello'],
      ]);
      const chat = (await c.call('meeting_chat_read', { meeting_id: id })).json();
      assert.deepEqual(chat.messages.map((m) => m.text), [objection, 'Hello']);
      const s = await status(c, id);
      assert.equal(s.state, 'recording');
      assert.equal(s.opted_out, undefined);
      assert.equal(s.recording.path, initial.recording.path);
      assert.ok(fs.existsSync(initial.recording.path));
      assert.equal(audio.recorders[0].killed, false);
      assert.equal(room.over, null);
      assert.equal(room.chat.some((m) => m.text === CONFIRM_DELETED), false);
      assert.deepEqual([ev.optout, ev.ended], [[], []]);

      const stopped = (await c.call('meeting_stop_recording', { meeting_id: id, delete: true })).json();
      assert.deepEqual([stopped.stopped, stopped.deleted, stopped.state], [true, true, 'admitted']);
      assert.equal(fs.existsSync(initial.recording.path), false);
      assert.equal((await c.call('meeting_leave', { meeting_id: id })).json().reason, 'left');
      detach();
      await c.close();
    }, { env: { MEETING_OPTOUT: config } });
  });
}

test('optout_detection: true overrides MEETING_OPTOUT=off and respects leave_on_optout', async () => {
  await withService(async (svc, ev) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.open(code);
    const invalid = await c.call('meeting_join', { url, optout_detection: 'true' });
    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /optout_detection/);
    const joined = await c.call('meeting_join', { url, announce: 'none', optout_detection: true, leave_on_optout: false });
    assert.equal(joined.isError, false, joined.text);
    const id = joined.json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    const file = (await status(c, id)).recording.path;
    fake.say(code, 'Alex Example', "please don't record");
    await until(() => ev.optout.length === 1, 5000);
    assert.equal(ev.optout[0].left, false);
    assert.equal(fs.existsSync(file), false);
    const s = await status(c, id);
    assert.deepEqual(s.optout, { mode: 'on', source: 'call' });
    assert.deepEqual([s.state, s.recording, s.opted_out.sender], ['admitted', 'deleted', 'Alex Example']);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  }, { env: { MEETING_OPTOUT: 'off' } });
});

test('opt-out in natural language: the recording stops and is deleted at once, confirmed in the chat, an event, and Bosun leaves', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.open(code);
    const id = (await c.call('meeting_join', { url })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    const file = (await status(c, id)).recording.path;
    assert.ok(fs.existsSync(file));
    fake.say(code, 'Alex Example', 'Bitte nicht aufnehmen!');
    await until(() => ev.optout.length === 1, 5000);
    assert.equal(fs.existsSync(file), false);
    assert.equal(audio.recorders[0].killed, true);
    assert.deepEqual([ev.optout[0].sender, ev.optout[0].text, ev.optout[0].left], ['Alex Example', 'Bitte nicht aufnehmen!', true]);
    assert.ok(fake.room(code).chat.some((m) => m.text === CONFIRM_DELETED));
    await until(() => ev.ended.length === 1, 10_000);
    assert.equal(ev.ended[0].reason, 'opted-out');
    assert.equal(ev.ended[0].recording, null);
    assert.equal(ev.ended[0].bytes, 0);
    const s = await status(c, id);
    assert.deepEqual([s.state, s.recording, s.opted_out.sender], ['ended', 'deleted', 'Alex Example']);
    assert.ok(fake.room(code).left);
    // No audio is left, only the marker that keeps a recorder's late file from coming back (Meetings.forget).
    assert.deepEqual(fs.readdirSync(path.join(svc.dataDir, 'recordings', 'alice')).filter((f) => !f.endsWith('.deleted')), []);
    await c.close();
  });
});

test('opt-out with leave_on_optout=false: stays, unrecorded, and never records again; the agent can stop (and keep) a recording itself', async () => {
  await withService(async (svc, ev) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.open(code);
    const id = (await c.call('meeting_join', { url, leave_on_optout: false })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    fake.say(code, 'Alex Example', 'Не записуйте, будь ласка');
    await until(() => ev.optout.length === 1, 5000);
    await sleep(800);
    const s = await status(c, id);
    assert.deepEqual([s.state, s.recording], ['admitted', 'deleted']);
    fake.say(code, 'Sam Sample', 'stop recording'); // nothing left to stop: no second opt-out
    await sleep(800);
    assert.equal(ev.optout.length, 1);
    await c.call('meeting_leave', { meeting_id: id });
    // Agent-side stop: delete=false keeps the file, then meeting_recording_delete removes it.
    const { code: code2, url: url2 } = fake.newRoom();
    fake.open(code2);
    const id2 = (await c.call('meeting_join', { url: url2 })).json().meeting_id;
    await until(async () => (await status(c, id2)).state === 'recording', 15_000);
    await sleep(300);
    const st = (await c.call('meeting_stop_recording', { meeting_id: id2, delete: false })).json();
    assert.equal(st.stopped, true);
    assert.equal(st.deleted, false);
    assert.ok(st.bytes > 4);
    assert.equal(st.state, 'admitted');
    const f = (await status(c, id2)).recording.path;
    assert.ok(fs.existsSync(f));
    assert.deepEqual((await c.call('meeting_recording_delete', { meeting_id: id2 })).json(), { meeting_id: id2, deleted: true });
    assert.equal(fs.existsSync(f), false);
    assert.match((await c.call('meeting_recording_delete', { meeting_id: 'm000000000000' })).text, /no recording/);
    assert.match((await c.call('meeting_recording_delete', { meeting_id: '../../etc' })).text, /no meeting/);
    await c.call('meeting_leave', { meeting_id: id2 });
    await c.close();
  });
});

test('leaves by itself: the meeting ends, the bot is removed, or it is alone too long', async () => {
  await withService(async (svc, ev) => {
    const c = await connect(svc);
    const run = async (act, reason) => {
      const { code, url } = fake.newRoom();
      fake.open(code);
      const id = (await c.call('meeting_join', { url })).json().meeting_id;
      await until(async () => (await status(c, id)).state === 'recording', 15_000);
      act(code);
      await until(() => ev.ended.some((e) => e.meeting_id === id), 10_000);
      const e = ev.ended.find((x) => x.meeting_id === id);
      assert.equal(e.reason, reason);
      assert.ok(e.recording.bytes > 0); // kept: these are normal ends
      assert.equal(fake.room(code).left, reason === 'alone' ? true : undefined);
    };
    await run((code) => fake.end(code), 'meeting-ended');
    await run((code) => fake.remove(code), 'removed');
    await run((code) => fake.setOthers(code, []), 'alone');
    assert.equal(svc.manager.used, 0);
    await c.close();
  }, { meetings: { aloneMs: 1000, aloneLeaveMs: 1000 } });
});

test('leave timers use tenant settings and per-join overrides in both participant states', async () => {
  let now = Date.now();
  await withService(async (svc, ev) => {
    const alice = await connect(svc);
    const bob = await connect(svc, TOKEN_B);
    const timers = ({ alone_leave_sec, first_joiner_wait_sec }) => [alone_leave_sec, first_joiner_wait_sec];
    try {
      const settings = await alice.call('speech_settings_set', { alone_leave_sec: 7, first_joiner_wait_sec: 20 });
      assert.equal(settings.isError, false, settings.text);
      assert.deepEqual(timers(settings.json().effective), [7, 20]);
      assert.deepEqual(timers((await bob.call('speech_settings_get')).json().effective), [30, 120]);

      for (const [alone, overrides, effective, timeout] of [
        [true, { first_joiner_wait_sec: 12 }, [7, 12], 12],
        [false, { alone_leave_sec: 5 }, [5, 22], 5],
      ]) {
        const { code, url } = fake.newRoom();
        fake.open(code);
        if (alone) fake.setOthers(code, []);
        if (alone) assert.equal((await alice.call('meeting_join', { url, first_joiner_wait_sec: 4 })).isError, true);
        const joined = await alice.call('meeting_join', { url, ...overrides });
        assert.equal(joined.isError, false, joined.text);
        const id = joined.json().meeting_id;
        await until(async () => (await status(alice, id)).state === 'recording', 15_000);
        assert.deepEqual(timers(await status(alice, id)), effective);
        await alice.call('speech_settings_set', { alone_leave_sec: 8, first_joiner_wait_sec: 22 });
        assert.deepEqual(timers(await status(alice, id)), effective, 'active meetings keep their resolved timers');
        if (!alone) fake.setOthers(code, []);
        const meeting = svc.meetings.get('alice', id);
        await until(() => meeting.aloneSince !== null);
        now = meeting.aloneSince + timeout * 1000 - 1;
        await sleep(350);
        assert.equal((await status(alice, id)).state, 'recording');
        now += 2;
        await until(() => ev.ended.some((e) => e.meeting_id === id));
        const ended = await status(alice, id);
        assert.equal(ended.reason, 'alone');
        assert.deepEqual(timers(ended), effective);
      }
    } finally { await Promise.all([alice.close(), bob.close()]); }
  }, { meetings: { now: () => now } });
});

test("denied, can't join, not admitted in time: clear errors and an ended event without recording", async () => {
  await withService(async (svc, ev, audio) => {
    const c = await connect(svc);
    const a = fake.newRoom();
    fake.deny(a.code); // the host already said no: "You can't join this call" + "Someone in the call denied your request"
    const r = await c.call('meeting_join', { url: a.url });
    assert.equal(r.isError, true);
    assert.match(r.text, /the request to join was denied/);
    const b = fake.newRoom();
    const id = (await c.call('meeting_join', { url: b.url })).json().meeting_id;
    fake.deny(b.code);
    await until(() => ev.ended.some((e) => e.meeting_id === id), 10_000);
    assert.equal(ev.ended.find((e) => e.meeting_id === id).reason, 'denied');
    assert.match((await status(c, id)).error, /denied/);
    const t = fake.newRoom();
    const m = await svc.meetings.join('alice', { url: t.url, maxWaitAdmitMin: 0.02 });
    await until(() => ev.ended.some((e) => e.meeting_id === m.meeting_id), 10_000);
    assert.equal(ev.ended.find((e) => e.meeting_id === m.meeting_id).reason, 'not-admitted');
    assert.equal(audio.recorders.length, 0);
    assert.ok(ev.ended.every((e) => e.recording === null));
    assert.equal(svc.manager.used, 0);
    await c.close();
  });
});

test('refused: links that are not Google Meet, camoufox, no audio support, headless with real audio', async () => {
  await withService(async (svc) => {
    const c = await connect(svc);
    assert.match((await c.call('meeting_join', { url: 'https://zoom.example.com/j/123' })).text, /only Google Meet \(.*\) and Zoom \(https:\/\/zoom.us\/j\/<id>\?pwd=…\) links are supported/);
    assert.match((await c.call('meeting_join', { url: 'file:///etc/passwd' })).text, /http|url/i);
    assert.match((await c.call('meeting_join', { url: fake.newRoom().url, engine: 'camoufox' })).text, /meetings need a Chromium engine/);
    assert.equal(svc.manager.used, 0);
    const m = (audio) => new Meetings({ cfg: { ...svc.cfg, dataDir: tmpDir(), headless: true }, manager: svc.manager, audio, platformFor: () => meet });
    await assert.rejects(m({ unsupported: async () => 'pulseaudio is not installed' }).join('alice', { url: 'https://meet.google.com/abc-defg-hij' }), /pulseaudio is not installed/);
    await assert.rejects(m({ unsupported: async () => null, needsHeadful: true }).join('alice', { url: 'https://meet.google.com/abc-defg-hij' }), /headful/);
    await c.close();
  });
  assert.equal(meet.matches('https://meet.google.com/abc-defg-hij'), true);
  for (const u of ['http://meet.google.com/abc-defg-hij', 'https://meet.google.com.evil.example/abc-defg-hij', 'https://meet.google.com/landing', 'https://example.com/abc-defg-hij']) assert.equal(meet.matches(u), false, u);
});

test('state machine: only the documented transitions', () => {
  const m = { id: 'm1', state: 'joining' };
  for (const to of ['waiting', 'admitted', 'recording', 'admitted', 'recording', 'ended']) transition(m, to);
  assert.throws(() => transition(m, 'recording'), /ended -> recording is not allowed/);
  for (const [from, to] of [['joining', 'recording'], ['waiting', 'recording'], ['admitted', 'waiting'], ['recording', 'waiting']]) {
    assert.throws(() => transition({ id: 'x', state: from }, to), /not allowed/, `${from} -> ${to}`);
  }
  for (const from of ['joining', 'waiting', 'admitted', 'recording']) { const x = { id: 'x', state: from }; transition(x, 'ended'); assert.equal(x.state, 'ended'); }
});

test('retention: recordings older than RECORDING_RETENTION_DAYS are deleted, recent and active ones kept', () => {
  const dir = tmpDir();
  const now = Date.now();
  const mk = (t, id, ageDays) => { fs.mkdirSync(path.join(dir, t), { recursive: true }); const f = path.join(dir, t, `${id}.ogg`); fs.writeFileSync(f, 'x'); const at = (now - ageDays * 86_400_000) / 1000; fs.utimesSync(f, at, at); return f; };
  const old = mk('alice', 'm000000000001', 31), recent = mk('alice', 'm000000000002', 29), active = mk('bob', 'm000000000003', 40), other = mk('bob', 'notes.txt', 400);
  const removed = sweepRecordings(dir, 30, { now, keep: new Set([active]) });
  assert.deepEqual(removed, [old]);
  for (const f of [recent, active, other]) assert.ok(fs.existsSync(f), f);
  assert.deepEqual(sweepRecordings(dir, 1, { now, keep: new Set() }).sort(), [active, recent].sort());
  fs.rmSync(dir, { recursive: true, force: true });
});

test('recording retention and explicit meeting display name and announcement defaults', async () => {
  const { loadConfig } = await import('../src/config.mjs');
  assert.equal(loadConfig({}).recordingRetentionDays, 30);
  assert.equal(loadConfig({ RECORDING_RETENTION_DAYS: '7' }).recordingRetentionDays, 7);
  assert.throws(() => loadConfig({ RECORDING_RETENTION_DAYS: '0' }), /RECORDING_RETENTION_DAYS/);
  assert.equal(loadConfig({ MEETING_OWNER: ' Alex ' }).meetingOwner, 'Alex');
  const [en, de] = announcement('Alex');
  assert.match(en, /^Alex's AI notetaker is recording/);
  assert.match(de, /^Der KI-Notizassistent von Alex zeichnet/);
  await withService(async (svc) => {
    const c = await connect(svc);
    try {
      for (const [options, name, text] of [
        [{}, 'Team Notes', 'This call is recorded.'],
        [{ name: 'Project Notes', announce_text: 'Project audio is recorded.' }, 'Project Notes', 'Project audio is recorded.'],
      ]) {
        const { code, url } = fake.newRoom();
        fake.open(code);
        const joined = await c.call('meeting_join', { url, ...options });
        assert.equal(joined.isError, false, joined.text);
        const { meeting_id } = joined.json();
        await until(async () => (await status(c, meeting_id)).state === 'recording', 15_000);
        assert.equal(fake.room(code).guest.name, name);
        assert.deepEqual(fake.room(code).chat.map((entry) => entry.text), [text]);
        await c.call('meeting_leave', { meeting_id });
      }
    } finally { await c.close(); }
  }, { env: { MEETING_BOT_NAME: 'Team Notes', MEETING_ANNOUNCE_TEXT: 'This call is recorded.' } });
});

test('own messages are recognized by what Bosun just sent, not by name: a participant called "You" or "Notetaker" can still opt out', async () => {
  for (const name of ['You', 'Notetaker']) {
    await withService(async (svc, ev) => {
      const c = await connect(svc);
      const { code, url } = fake.newRoom();
      fake.open(code);
      const id = (await c.call('meeting_join', { url })).json().meeting_id;
      await until(async () => (await status(c, id)).state === 'recording', 15_000);
      fake.say(code, name, "Please don't record");
      await until(() => ev.optout.length === 1, 5000);
      assert.equal(ev.chat[0].sender, name);
      // Repeating the bot's own announcement is forwarded as chat, but is not an objection.
      await c.close();
    });
  }
  await withService(async (svc, ev) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.open(code);
    const id = (await c.call('meeting_join', { url })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    fake.say(code, 'Alex Example', announcement(null)[0]);
    await until(() => ev.chat.length === 1, 5000);
    await sleep(500);
    assert.equal(ev.optout.length, 0);
    assert.equal((await status(c, id)).state, 'recording');
    await c.close();
  });
});

test('a chat message rendered empty first and filled in later still counts (opt-out included)', async () => {
  await withService(async (svc, ev) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.open(code);
    const id = (await c.call('meeting_join', { url })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    fake.say(code, 'Alex Example', 'stop recording please', { lateMs: 700 });
    await until(() => ev.optout.length === 1, 6000);
    assert.equal(ev.optout[0].text, 'stop recording please');
    await c.close();
  });
});

test('microphone and camera must be verifiably off, or Bosun does not join', async () => {
  await withService(async (svc) => {
    const c = await connect(svc);
    // No control at all; a control that won't switch; one showing "on" but disabled; a stale "not found" banner next
    // to a control that still shows the microphone on.
    for (const mode of ['none', 'stuck', 'disabledOn', 'staleBanner']) {
      const { code, url } = fake.newRoom();
      fake.toggles(code, mode);
      const r = await c.call('meeting_join', { url });
      assert.equal(r.isError, true, mode);
      assert.match(r.text, /could not make sure the microphone is off/, mode);
      assert.equal(fake.room(code).guest, null, `${mode}: never asked to join`);
    }
    await until(() => svc.manager.used === 0, 10_000);
    await c.close();
  });
});

test('a lobby whose microphone toggle says "Microphone problem" (no usable audio input) joins with the microphone off', async () => {
  await withService(async (svc) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.set(code, { micProblem: true });
    const d = await c.call('meeting_join', { url, dry_run: true });
    assert.equal(d.isError, false, d.text);
    assert.deepEqual({ microphone: d.json().microphone, camera: d.json().camera }, { microphone: 'no device', camera: 'on' });
    const r = await c.call('meeting_join', { url });
    assert.equal(r.isError, false, r.text);
    const id = r.json().meeting_id;
    assert.equal(r.json().state, 'waiting');
    assert.deepEqual(fake.room(code).guest, { name: 'Notetaker', mic: false, cam: false });
    fake.admit(code);
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    await c.call('meeting_leave', { meeting_id: id });
    await until(() => svc.manager.used === 0, 10_000);
    await c.close();
  });
});

test('meeting state comes from the page, not from what participants control: names and chat lines', async () => {
  await withService(async (svc, ev) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.open(code);
    fake.setOthers(code, ['The call has ended', 'You have been removed']);
    const id = (await c.call('meeting_join', { url })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    fake.say(code, 'Alex Example', 'The call has ended');
    await sleep(1000);
    assert.equal((await status(c, id)).state, 'recording');
    fake.end(code); // the real banner, with the same words already in the chat
    await until(() => ev.ended.length === 1, 10_000);
    assert.equal(ev.ended[0].reason, 'meeting-ended');
    await c.close();
  });
});

test('meeting_stop_recording before recording has started: it never starts', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    const id = (await c.call('meeting_join', { url })).json().meeting_id;
    assert.equal((await status(c, id)).state, 'waiting');
    assert.deepEqual((await c.call('meeting_stop_recording', { meeting_id: id })).json(), { stopped: false, deleted: false, recording_disabled: true, state: 'waiting' });
    fake.admit(code);
    await until(async () => (await status(c, id)).announce.sent_to === 'everyone', 15_000);
    await sleep(800);
    assert.equal((await status(c, id)).state, 'admitted');
    assert.equal(audio.recorders.length, 0);
    await c.call('meeting_leave', { meeting_id: id });
    await until(() => ev.ended.length === 1);
    assert.equal(ev.ended[0].recording, null);
    await c.close();
  });
});

test('an objection during a graceful stop kills the recorder and deletes the file at once', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.open(code);
    const id = (await c.call('meeting_join', { url, leave_on_optout: false })).json().meeting_id;
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    const file = (await status(c, id)).recording.path;
    const keep = c.call('meeting_stop_recording', { meeting_id: id, delete: false }); // takes 5 s to finish cleanly
    await sleep(300);
    fake.say(code, 'Alex Example', 'Nenahrávajte ma, prosím');
    await until(() => ev.optout.length === 1, 4000);
    assert.equal(audio.recorders[0].killed, true);
    assert.equal(fs.existsSync(file), false);
    await keep;
    assert.equal(fs.existsSync(file), false);
    assert.equal((await status(c, id)).recording, 'deleted');
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  }, { audioOpts: { stopMs: 5000 } });
});

test('leaving while the meeting is still setting up releases its audio server and browser; capacity is checked before anything starts', async () => {
  await withService(async (svc, ev, audio) => {
    const { url } = fake.newRoom();
    const p = svc.meetings.join('alice', { url });
    await until(() => svc.meetings.active.size === 1);
    const [m] = svc.meetings.active.values();
    await svc.meetings.leave('alice', m.id); // the audio server is still starting
    assert.equal(svc.manager.activity().meeting, 1, 'drain still counts startup cleanup after leave returns');
    await p.catch(() => {});
    await until(() => audio.stats.closed === audio.stats.opened && svc.manager.used === 0, 10_000);
    assert.equal(svc.manager.activity().meeting, 0);
    assert.equal(audio.stats.opened, 1);
    // MAX_SESSIONS is 4 here: four meetings setting up hold the four slots; a fifth starts nothing.
    const joins = Array.from({ length: 4 }, () => svc.meetings.join('alice', { url: fake.newRoom().url }).catch((e) => e));
    await until(() => svc.meetings.active.size === 4);
    await assert.rejects(svc.meetings.join('alice', { url: fake.newRoom().url }), /session limit/);
    await sleep(100);
    assert.equal(audio.stats.opened, 5);
    for (const x of [...svc.meetings.active.values()]) await svc.meetings.leave('alice', x.id);
    await Promise.all(joins);
    await until(() => audio.stats.closed === audio.stats.opened && svc.manager.used === 0, 15_000);
  }, { audioOpts: { openMs: 1500 } });
});

test('the meeting browser asks for English: hl=en on the URL and Accept-Language en-US', async () => {
  await withService(async (svc) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    const id = (await c.call('meeting_join', { url })).json().meeting_id;
    const [load] = fake.room(code).loads;
    assert.equal(load.hl, 'en');
    assert.match(load.acceptLanguage, /^en-US/);
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('a German Meet UI without devices (as on a de-AT server): "Ihr Name", "Teilnahme erbitten", "Kamera nicht gefunden" -> joins, chats, ends', async () => {
  await withService(async (svc, ev) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.set(code, { lang: 'de', toggles: 'nodevices' });
    const r = await c.call('meeting_join', { url });
    assert.equal(r.isError, false, r.text);
    const id = r.json().meeting_id;
    assert.equal(r.json().state, 'waiting');
    assert.deepEqual(fake.room(code).guest, { name: 'Notetaker', mic: false, cam: false });
    fake.admit(code);
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    assert.deepEqual(fake.room(code).chat.map((entry) => entry.text), announcement(null)); // posted through the German UI
    fake.say(code, 'Alex Example', 'Bitte nicht aufnehmen');
    await until(() => ev.optout.length === 1, 5000);
    await until(() => ev.ended.length === 1, 10_000);
    assert.ok(fake.room(code).left, 'left through "Anruf verlassen"');
    const { code: code2, url: url2 } = fake.newRoom();
    fake.set(code2, { lang: 'de', toggles: 'nodevices', open: true });
    const id2 = (await c.call('meeting_join', { url: url2 })).json().meeting_id;
    await until(async () => (await status(c, id2)).state === 'recording', 15_000);
    fake.end(code2); // "Der Anruf wurde beendet"
    await until(() => ev.ended.some((e) => e.meeting_id === id2), 10_000);
    assert.equal(ev.ended.find((e) => e.meeting_id === id2).reason, 'meeting-ended');
    await c.close();
  });
});

test('a name field without label or placeholder is found as the only text box', async () => {
  await withService(async (svc) => {
    const c = await connect(svc);
    const { code, url } = fake.newRoom();
    fake.set(code, { bareName: true });
    const id = (await c.call('meeting_join', { url, name: 'Notes Bot' })).json().meeting_id;
    assert.equal(fake.room(code).guest.name, 'Notes Bot');
    await c.call('meeting_leave', { meeting_id: id });
    await c.close();
  });
});

test('Google refusing the guest ("You can\'t join this video call", EN and DE) ends with refused_by_google and a clear hint; navigate does not call it a captcha', async () => {
  await withService(async (svc, ev, audio) => {
    const c = await connect(svc);
    for (const lang of ['en', 'de']) {
      const { code, url } = fake.newRoom();
      fake.set(code, { lang, refuse: true });
      const r = await c.call('meeting_join', { url });
      assert.equal(r.isError, true, lang);
      assert.match(r.text, /Google refused to let this guest join .*signed in to a Google account.*residential IP/, lang);
      assert.doesNotMatch(r.text, /captcha/i);
      assert.ok(fake.room(code).guest, `${lang}: asked to join first`);
    }
    await until(() => ev.ended.length === 2, 10_000);
    assert.deepEqual(ev.ended.map((e) => e.reason), ['refused_by_google', 'refused_by_google']);
    assert.equal(audio.recorders.length, 0);
    await until(() => svc.manager.used === 0, 10_000);
    // Refused only after a while, with no waiting room in between: still Google, not the host.
    const late = fake.newRoom();
    fake.set(late.code, { refuse: true, refuseAfterMs: 7000 });
    const lid = (await c.call('meeting_join', { url: late.url })).json().meeting_id;
    await until(() => ev.ended.some((e) => e.meeting_id === lid), 20_000);
    assert.equal(ev.ended.find((e) => e.meeting_id === lid).reason, 'refused_by_google');
    assert.match((await status(c, lid)).error, /signed in to a Google account/);
    await c.close();
  });
});

test('the bot-wall check: Meet\'s refusal page (on Meet, as a heading, invisible reCAPTCHA) is a refusal; a shown challenge stays a captcha', async () => {
  const { wall, MEET_REFUSED } = await import('../src/tools.mjs');
  await withService(async (svc) => {
    const c = await connect(svc);
    const s = await c.open();
    const page = svc.manager.sessions.get(s).page;
    const show = async (opts) => {
      const { code, url } = fake.newRoom();
      fake.set(code, { phase: 'refused', ...opts });
      await page.goto(url);
      await until(async () => (await page.locator('#refused').isVisible()), 5000);
    };
    const meetHost = new URL(fake.base).hostname;
    await show({ lang: 'de' });
    assert.equal(await wall(page, { meetHost }), MEET_REFUSED);
    // Not on Meet: the refusal is not Meet's, and its 10x10 reCAPTCHA frame is no challenge (only a shown one is).
    assert.equal(await wall(page), null);
    await show({ bigChallenge: true }); // a visible challenge on the refusal page: a captcha after all
    assert.equal(await wall(page, { meetHost }), 'captcha');
    await page.setContent('<h1>Help</h1><p>If you see "You can’t join this video call", try again.</p><iframe src="/recaptcha/api2/anchor"></iframe>');
    assert.equal(await wall(page, { meetHost }), 'captcha'); // quoted in text, not Meet's heading (and setContent keeps the URL)
    await c.close();
  });
});

test('joining with a signed-in profile: no name field (the account name is used), "Join now"; unknown profiles are refused', async () => {
  await withService(async (svc) => {
    const c = await connect(svc);
    const s = await c.open({ profile: 'google', engine: 'chromium' }); // where the human signed in to Google earlier
    await c.call('session_close', { session: s });
    const { code, url } = fake.newRoom();
    fake.set(code, { signedIn: true, open: true, searchBox: true });
    const r = await c.call('meeting_join', { url, profile: 'google' });
    assert.equal(r.isError, false, r.text);
    const id = r.json().meeting_id;
    assert.deepEqual(fake.room(code).guest, { name: null, mic: false, cam: false, search: '' }); // the search box is left alone
    const session = [...svc.manager.sessions.values()].find((x) => x.owner === `meeting:${id}`);
    assert.equal(session.profile, 'google');
    await until(async () => (await status(c, id)).state === 'recording', 15_000);
    await c.call('meeting_leave', { meeting_id: id });
    assert.match((await c.call('meeting_join', { url: fake.newRoom().url, profile: 'nobody' })).text, /no profile nobody: open it with session_open/);
    if (process.env.ENGINE === 'camoufox') { // a Firefox profile can't host a meeting
      const f = await c.open({ profile: 'firefox' });
      await c.call('session_close', { session: f });
      assert.match((await c.call('meeting_join', { url: fake.newRoom().url, profile: 'firefox' })).text, /Firefox \(camoufox\) profile; meetings need a Chromium profile/);
    }
    await c.close();
  });
});
