import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { startService } from '../src/bosun.mjs';
import { startDrainRelay } from '../src/drain.mjs';
import { workerActivity } from '../src/tenant-http.mjs';
import { connect, startBosun, startPageServer, tmpDir, TOKEN_B, until, viewer } from './helpers.mjs';
import { fakeAudio, startFakeMeet } from './fakemeet.mjs';
import { meet } from '../src/meetings/platforms/meet.mjs';

const message = 'Bosun is draining for an update; try again in a minute.';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function drainFlag(t) {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'drain');
}

async function metrics(svc) {
  const response = await fetch(`http://127.0.0.1:${svc.ws.port}/metrics`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/plain; version=0\.0\.4/);
  return response.text();
}

function assertActivity(body, { draining = 0, agent = 0, meeting = 0, handoff = 0, keepalive = 0 } = {}) {
  assert.deepEqual(body.split('\n').filter((line) => /bosun_draining|bosun_sessions_active/.test(line)), [
    '# HELP bosun_draining Whether Bosun is draining for an update.',
    '# TYPE bosun_draining gauge',
    `bosun_draining ${draining}`,
    '# HELP bosun_sessions_active Active Bosun work by kind.',
    '# TYPE bosun_sessions_active gauge',
    `bosun_sessions_active{kind="agent"} ${agent}`,
    `bosun_sessions_active{kind="meeting"} ${meeting}`,
    `bosun_sessions_active{kind="handoff"} ${handoff}`,
    `bosun_sessions_active{kind="keepalive"} ${keepalive}`,
  ]);
}

async function refused(client, tool, args) {
  const result = await client.call(tool, args);
  assert.equal(result.isError, true);
  assert.equal(result.text, message);
}

test('drain refuses new sessions and handoffs, keeps existing work usable and exports only aggregate activity', async (t) => {
  const flag = drainFlag(t);
  assert.equal(loadConfig({}).drainFile, '/run/bosun-drain');
  const pages = await startPageServer();
  t.after(() => pages.close());
  const svc = await startBosun({ BOSUN_DRAIN_FILE: flag, BROWSER_TOKEN_POLICIES: 'bob=ephemeral' });
  t.after(() => svc.stop());
  const [full, helper] = await Promise.all([connect(svc), connect(svc, TOKEN_B)]);
  const session = await full.open({ profile: 'private-profile' });
  const helperSession = await helper.open();
  assert.equal((await helper.call('navigate', { session: helperSession, url: pages.base })).isError, false);
  const saved = await full.call('macro_save', {
    name: 'visit', site: [new URL(pages.base).host], steps: [{ tool: 'navigate', url: pages.base }],
  });
  assert.equal(saved.isError, false, saved.text);
  const handoff = (await full.call('request_human', { session, reason: 'private reason' })).json();
  assertActivity(await metrics(svc), { agent: 2, handoff: 1 });

  fs.writeFileSync(flag, '');
  await refused(full, 'session_open');
  await refused(helper, 'session_open');
  assert.match((await helper.call('read', { session: helperSession, mode: 'text' })).text, /Hello Bosun/);
  const body = await metrics(svc);
  assertActivity(body, { draining: 1, agent: 2, handoff: 1 });
  assert.doesNotMatch(body, /alice|bob|private-profile|private reason|127\.0\.0\.1|bosun_meetings_active|kind="macro"/);
  const human = await viewer(handoff.link);
  human.ws.send(JSON.stringify({ type: 'done' }));
  assert.equal((await full.call('handoff_wait', { session, timeoutSec: 5 })).json().status, 'human-done');
  await refused(full, 'request_human', { session, reason: 'another handoff' });
  const macro = await full.call('macro_run', { name: 'visit', session });
  assert.equal(macro.isError, false, macro.text);
  assertActivity(await metrics(svc), { draining: 1, agent: 2 });
  fs.unlinkSync(flag);
  const resumed = await helper.open();
  assertActivity(await metrics(svc), { agent: 3 });
  await helper.call('session_close', { session: resumed });
});

test('a session can open and use a popup tab and answer dialogs while draining', async (t) => {
  const flag = drainFlag(t);
  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.url === '/popup' ? '<h1>Popup content</h1>' : `
      <a id="open" href="/popup" target="_blank">Open tab</a>
      <button id="dialog" onclick="alert('Still working')">Show dialog</button>`);
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { site.close(resolve); site.closeAllConnections(); }));
  const svc = await startBosun({ BOSUN_DRAIN_FILE: flag, MAX_SESSIONS_PER_TENANT: '3', MAX_TABS_PER_TENANT: '3' });
  t.after(() => svc.stop());
  const client = await connect(svc);
  const session = await client.open();
  const url = `http://127.0.0.1:${site.address().port}`;
  assert.equal((await client.call('navigate', { session, url })).isError, false);

  fs.writeFileSync(flag, '');
  const click = await client.call('click', { session, selector: '#open' });
  assert.equal(click.isError, false, click.text);
  const s = svc.manager.sessions.get(session);
  await until(() => s.tabs.count === 2);
  assertActivity(await metrics(svc), { draining: 1, agent: 1 });
  assert.equal((await client.call('tabs', { session, action: 'select', index: 1 })).isError, false);
  assert.equal((await client.call('wait_for', { session, text: 'Popup content' })).isError, false);
  assert.match((await client.call('read', { session, mode: 'text' })).text, /Popup content/);
  assert.equal((await client.call('tabs', { session, action: 'select', index: 0 })).isError, false);

  // The tenant's last tab slot is still reserved for a future session.
  const [overflow] = await Promise.all([
    s.ctx.waitForEvent('page', { timeout: 5000 }),
    client.call('click', { session, selector: '#open' }),
  ]);
  await until(() => overflow.isClosed());
  assert.equal(s.tabs.count, 2);
  await refused(client, 'session_open');
  const dialog = (await client.call('click', { session, selector: '#dialog' })).json().dialog;
  assert.equal(dialog.message, 'Still working');
  const answered = await client.call('handle_dialog', { session, accept: true, dialog_id: dialog.dialog_id });
  assert.equal(answered.isError, false, answered.text);
  assertActivity(await metrics(svc), { draining: 1, agent: 1 });
  assert.equal((await client.call('session_close', { session })).isError, false);
  assertActivity(await metrics(svc), { draining: 1 });
});

test('fill_form and pdf_save require an existing owned session while draining', async (t) => {
  const flag = drainFlag(t);
  const pages = await startPageServer();
  t.after(() => pages.close());
  const svc = await startBosun({ BOSUN_DRAIN_FILE: flag, BROWSER_TOKEN_POLICIES: 'bob=ephemeral' });
  t.after(() => svc.stop());
  const [full, ephemeral] = await Promise.all([connect(svc), connect(svc, TOKEN_B)]);
  const session = await full.open();
  assert.equal((await full.call('navigate', { session, url: `${pages.base}/login` })).isError, false);
  const fields = [{ selector: '#email', value: 'drain@example.org' }];

  fs.writeFileSync(flag, '');
  await refused(ephemeral, 'session_open');
  for (const [tool, args] of [['fill_form', { fields }], ['pdf_save', {}]]) {
    for (const id of [session, 's000000000000']) {
      const result = await ephemeral.call(tool, { ...args, session: id });
      assert.equal(result.isError, true);
      assert.match(result.text, /no session/);
    }
  }
  const filled = await full.call('fill_form', { session, fields });
  assert.equal(filled.isError, false, filled.text);
  assert.equal(await svc.manager.sessions.get(session).page.locator('#email').inputValue(), 'drain@example.org');
  const pdf = await full.call('pdf_save', { session, filename: 'draining.pdf' });
  if (svc.cfg.engine === 'camoufox') {
    assert.equal(pdf.isError, true);
    assert.match(pdf.text, /needs a Chromium engine/);
  } else {
    assert.equal(pdf.isError, false, pdf.text);
    assert.equal(pdf.json().filename, 'draining.pdf');
    assert.ok(pdf.json().bytes > 0);
  }
  assertActivity(await metrics(svc), { draining: 1, agent: 1 });
});

test('a meeting accepted before drain stays counted through recording and browser cleanup', async (t) => {
  const flag = drainFlag(t);
  const fake = await startFakeMeet();
  t.after(() => fake.close());
  const audio = fakeAudio();
  const opening = deferred();
  const sealing = deferred();
  const closing = deferred();
  const open = audio.open;
  audio.open = async () => { await opening.promise; return open(); };
  const svc = await startBosun({ BOSUN_DRAIN_FILE: flag }, { meetings: {
    audio, platformFor: (url) => url.startsWith(fake.base) ? meet : null, pollMs: 100,
  } });
  t.after(() => svc.stop());
  const client = await connect(svc);
  const { code, url } = fake.newRoom();
  try {
    const joining = client.call('meeting_join', { url });
    await until(() => svc.meetings.active.size === 1);
    fs.writeFileSync(flag, '');
    assertActivity(await metrics(svc), { draining: 1, meeting: 1 });
    await refused(client, 'meeting_join', { url });
    await refused(client, 'meeting_join', { url, dry_run: true });

    opening.resolve();
    const joined = (await joining).json();
    assert.equal(joined.state, 'waiting');
    fake.admit(code);
    await until(() => audio.recorders.length === 1, 15_000);
    const [rec] = audio.recorders;
    const stop = rec.stop;
    rec.stop = async () => { await sealing.promise; return stop(); };
    const leaving = client.call('meeting_leave', { meeting_id: joined.meeting_id });
    const m = svc.meetings.active.get(joined.meeting_id);
    await until(() => !!m.finishing);
    assert.equal(rec.ended, undefined);
    assertActivity(await metrics(svc), { draining: 1, meeting: 1 });

    // The browser can start closing independently of leave, for example after a page crash.
    const close = m.session.ctx.close.bind(m.session.ctx);
    m.session.ctx.close = async () => { await closing.promise; return close(); };
    const disposed = svc.manager.dispose(m.session, 'page-crashed');
    const finishingDisposal = deferred();
    const dispose = svc.manager.dispose.bind(svc.manager);
    svc.manager.dispose = (session, reason) => {
      if (session === m.session && reason === 'meeting-ended') finishingDisposal.resolve();
      return dispose(session, reason);
    };
    sealing.resolve();
    await Promise.race([
      finishingDisposal.promise,
      leaving.then(() => assert.fail('leave finished before waiting for the browser to close')),
    ]);
    assertActivity(await metrics(svc), { draining: 1, meeting: 1 });
    closing.resolve();
    await disposed;
    assert.equal((await leaving).json().state, 'ended');
    assertActivity(await metrics(svc), { draining: 1 });
  } finally { opening.resolve(); sealing.resolve(); closing.resolve(); }
});

test('the keepalive scheduler pauses due visits, lets the running visit finish and resumes after removal', async (t) => {
  const flag = drainFlag(t);
  const pages = await startPageServer();
  t.after(() => pages.close());
  const check = deferred();
  const svc = await startBosun({ BOSUN_DRAIN_FILE: flag, KEEPALIVE: '0' }, { keepalive: {
    tickMs: 50, gapMs: [0, 0], activityMs: [0, 0], wall: () => check.promise,
  } });
  t.after(() => svc.stop());
  const client = await connect(svc);
  const profile = 'keepalive-profile';
  const session = await client.open({ profile });
  await client.call('session_close', { session });
  const schedule = await client.call('keepalive_set', { profile, url: pages.base, logged_in_check: { text: 'Hello Bosun' } });
  assert.equal(schedule.isError, false, schedule.text);
  const entry = svc.keepalive.store.entries.get(`alice/${profile}`);
  try {
    entry.nextAt = Date.now() - 1;
    const running = svc.keepalive.tick();
    await until(() => !!svc.keepalive.current?.session);
    fs.writeFileSync(flag, '');
    svc.keepalive.start();
    assertActivity(await metrics(svc), { draining: 1, keepalive: 1 });
    check.resolve(null);
    assert.equal((await running).status, 'ok');

    const due = entry.nextAt = Date.now() - 1;
    assert.equal(await svc.keepalive.tick(), null);
    assert.equal(entry.nextAt, due);
    assert.equal(entry.history.length, 1);
    assertActivity(await metrics(svc), { draining: 1 });
    fs.unlinkSync(flag);
    await until(() => entry.history.length === 2);
    assert.equal(entry.history.at(-1).status, 'ok');
    assertActivity(await metrics(svc));
  } finally { check.resolve(null); }
});

test('a worker uses the gateway flag and serves fresh activity over its private socket', async (t) => {
  if (process.platform !== 'linux') return t.skip('requires Linux Unix-socket pinning');
  const flag = drainFlag(t);
  const dir = path.dirname(flag);
  const drainSocket = path.join(dir, 'relay');
  const mcp = path.join(dir, 'mcp');
  const closeRelay = await startDrainRelay({ drainFile: flag }, drainSocket);
  t.after(closeRelay);
  const cfg = { ...loadConfig({ BROWSER_DATA: path.join(dir, 'data'), CHROMIUM_SANDBOX: '0' }), drainFile: null, drainSocket };
  const svc = await startService(cfg, { wsSocket: mcp, engines: { checkLaunch: async () => {} } });
  t.after(() => svc.shutdown());

  fs.writeFileSync(flag, '');
  const session = { owner: 'worker-client', tenant: 'default' };
  await assert.rejects(svc.manager.open(session), { message });
  assert.deepEqual(await workerActivity(mcp), { agent: 0, meeting: 0, handoff: 0, keepalive: 0 });
  fs.unlinkSync(flag);
  // Hold a real admitted open at the engine so the scrape must see it even before there is a session.
  const launch = deferred();
  const entered = deferred();
  svc.manager.engines.get = () => ({ name: cfg.engine });
  svc.manager.engines.open = async () => {
    entered.resolve();
    await launch.promise;
    throw new Error('test launch failed');
  };
  const opening = svc.manager.open(session);
  try {
    await entered.promise;
    fs.writeFileSync(flag, '');
    assert.deepEqual(await workerActivity(mcp), { agent: 1, meeting: 0, handoff: 0, keepalive: 0 });
  } finally {
    launch.resolve();
    await assert.rejects(opening, /test launch failed/);
  }
  assert.deepEqual(await workerActivity(mcp), { agent: 0, meeting: 0, handoff: 0, keepalive: 0 });
});
