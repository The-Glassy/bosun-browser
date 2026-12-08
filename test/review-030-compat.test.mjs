// Review of 0.30 before the merge: what the new tabs, dialogs and secret placement must keep working for callers of
// 0.29. A secret fill tells the page what typing did (input, then change); a one-time secret_id keeps downloads
// (review-030.test.mjs); a page's "leave this page?" prompt does not hold a person or an unanswered call on the
// page; a macro runs over a dialog as before; a page's popups do not take the tab slot of the tenant's next
// session; a refused store save marks nothing; a dialog's text is masked like read; a dialog that was never shown
// is not accepted unseen.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { connect, startBosun, tmpDir, until, sleep, TOKEN, ENGINE } from './helpers.mjs';

const PAGES = {
  // A model bound on change (Knockout value:, Vue v-model.lazy, Blazor, a plain onchange): what a submit sends.
  '/events': `<title>Events</title><form onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'submitted model=' + model">
    <input type="password" id="pw"><input id="other"><button id="sub">go</button></form><p id="out">none</p><pre id="log"></pre>
    <script>var model = 'EMPTY'; const pw = document.getElementById('pw'); const L = [];
    for (const ev of ['input', 'change']) pw.addEventListener(ev, (e) => {
      L.push(ev + '/' + e.constructor.name + (e.inputType ? '/' + e.inputType : ''));
      document.getElementById('log').textContent = L.join(' ');
    });
    pw.addEventListener('change', () => { model = 'len' + pw.value.length; });</script>`,
  '/dirty': `<title>Dirty</title><button id="arm" onclick="window.onbeforeunload = (e) => { e.preventDefault(); e.returnValue = 'x'; return 'x'; }; this.textContent = 'armed'">arm</button><a id="go" href="/second">go</a>`,
  '/second': '<title>Second</title><p>second page</p>',
  '/alert': `<title>Alert</title><button id="a" onclick="alert('saved'); document.getElementById('out').textContent = 'after-alert'">a</button><button id="b" onclick="document.getElementById('out').textContent += ' b-clicked'">b</button><p id="out">none</p>`,
  '/login': `<title>Login</title><input type="password" id="pw">
    <button id="weak" onclick="alert('The password ' + document.getElementById('pw').value + ' is too weak')">check</button>`,
  '/popups': `<title>Popups</title><script>for (let i = 0; i < 10; i++) window.open('/second?' + i)</script>`,
  '/gen': `<title>Generated</title><h1 id="h">Dashboard</h1><p id="p">Dashboard of the team</p>`,
  '/later': `<title>Later</title><button id="del" onclick="setTimeout(() => { document.getElementById('out').textContent = confirm('Delete everything?') ? 'deleted' : 'kept'; }, 2500)">delete</button><p id="out">pending</p>`,
};

async function site(t) {
  const server = http.createServer((req, res) => {
    const body = PAGES[req.url.split('?')[0]];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    res.end(body ?? 'not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}
async function start(t, env = {}) {
  const svc = await startBosun({ KEEPALIVE: '0', ...env });
  t.after(() => svc.stop());
  const c = await connect(svc, TOKEN);
  t.after(() => c.close());
  return { svc, c };
}
async function put(c, value) {
  const x = (await c.call('secret_create')).json();
  assert.equal((await fetch(x.put_url, { method: 'PUT', body: value })).status, 201);
  return x.secret_id;
}
// The notices a result carries (its second text part), or [].
const notices = (r) => (r.result.content || []).filter((x) => x.type === 'text').slice(1).flatMap((x) => { try { return JSON.parse(x.text).notices ?? []; } catch { return []; } });
const text = (page, sel) => page.locator(sel).innerText();

test('a secret fill sends input and then change, so a model bound on change has the value when the form is submitted', async (t) => {
  const base = await site(t);
  const { svc, c } = await start(t);
  const session = await c.open();
  const page = svc.manager.sessions.get(session).page;
  await c.call('navigate', { session, url: `${base}/events` });
  assert.equal((await c.call('type', { session, selector: '#pw', secret_id: await put(c, 'hunter2-secret') })).isError, false);
  assert.equal(await text(page, '#log'), 'input/InputEvent/insertText change/Event');
  await c.call('navigate', { session, url: `${base}/events` });
  assert.equal((await c.call('type', { session, selector: '#pw', secret_id: await put(c, 'hunter2-secret'), submit: true })).isError, false);
  assert.equal(await text(page, '#out'), 'submitted model=len14');
  await c.call('navigate', { session, url: `${base}/events` });
  assert.equal((await c.call('fill_form', { session, fields: [{ selector: '#pw', secret_id: await put(c, 'hunter2-secret') }] })).isError, false);
  await c.call('click', { session, selector: '#sub' });
  assert.equal(await text(page, '#out'), 'submitted model=len14');
});

test('a leave prompt (beforeunload) does not keep a person on the page during a handoff', async (t) => {
  const base = await site(t);
  const { svc, c } = await start(t);
  const session = await c.open();
  await c.call('navigate', { session, url: `${base}/dirty` });
  await c.call('click', { session, selector: '#arm' });
  assert.equal((await c.call('request_human', { session, reason: 'x' })).isError, false);
  const s = svc.manager.sessions.get(session);
  await s.page.click('#go', { noWaitAfter: true }); // what the live view does for the person
  await until(() => s.page.url() === `${base}/second`, 10_000);
  const h = s.handoff;
  h.cancel();
  await h.settled;
  const n = notices(await c.call('read', { session, mode: 'text' }));
  assert.ok(n.some((x) => x.event === 'dialog_accepted' && x.type === 'beforeunload' && x.message === undefined), JSON.stringify(n));
});

test('a leave prompt nobody answers is accepted at the timeout: the navigation goes on, and a notice says so', async (t) => {
  const base = await site(t);
  const { svc, c } = await start(t, { DIALOG_TIMEOUT_SEC: '2' });
  const session = await c.open();
  await c.call('navigate', { session, url: `${base}/dirty` });
  await c.call('click', { session, selector: '#arm' });
  const nav = await c.call('navigate', { session, url: `${base}/second` });
  assert.equal(nav.json().dialog.type, 'beforeunload', nav.text);
  const s = svc.manager.sessions.get(session);
  await until(() => s.page.url() === `${base}/second`, 15_000);
  let r;
  await until(async () => { r = await c.call('read', { session, mode: 'text' }); return !r.isError; }, 15_000);
  assert.match(r.text, /second page/);
  assert.ok(notices(r).some((x) => x.event === 'dialog_accepted' && /nobody answered/.test(x.reason)), r.text);
  // Answered by the agent, it does what the agent says: dismissed keeps the page.
  await c.call('navigate', { session, url: `${base}/dirty` });
  await c.call('click', { session, selector: '#arm' });
  const again = await c.call('navigate', { session, url: `${base}/second` });
  assert.equal(again.json().dialog.type, 'beforeunload', again.text);
  assert.equal((await c.call('handle_dialog', { session, accept: false })).isError, false);
  await sleep(500);
  assert.equal(s.page.url(), `${base}/dirty`);
});

test('a macro runs over a dialog as before 0.30: dismissed at once, every step runs, and a notice says so', async (t) => {
  const base = await site(t);
  const { svc, c } = await start(t, { DIALOG_TIMEOUT_SEC: '20' });
  const session = await c.open();
  await c.call('navigate', { session, url: `${base}/alert` });
  const saved = await c.call('macro_save', { name: 'alerting', site: [new URL(base).host], steps: [{ tool: 'click', selector: '#a' }, { tool: 'click', selector: '#b' }] });
  assert.equal(saved.isError, false, saved.text);
  const started = Date.now();
  const run = await c.call('macro_run', { name: 'alerting', session });
  assert.equal(run.isError, false, run.text);
  assert.ok(Date.now() - started < 15_000, 'no step waited for the dialog timeout');
  assert.equal(await text(svc.manager.sessions.get(session).page, '#out'), 'after-alert b-clicked');
  const n = [...notices(run), ...notices(await c.call('read', { session, mode: 'text' }))];
  assert.ok(n.some((x) => x.event === 'dialog_dismissed' && x.type === 'alert' && /macro/.test(x.reason)), JSON.stringify(n));
  // Outside a macro the same click still hands the dialog to the agent.
  const click = await c.call('click', { session, selector: '#a' });
  assert.equal(click.json().dialog.type, 'alert', click.text);
  assert.equal((await c.call('handle_dialog', { session, accept: true })).isError, false);
});

test('the popups of a page never take the last tab slot while the tenant may open another session', async (t) => {
  const base = await site(t);
  const { svc, c } = await start(t);
  const cap = svc.manager.cfg.maxTabsPerTenant;
  const session = await c.open();
  await c.call('navigate', { session, url: `${base}/popups` });
  const s = svc.manager.sessions.get(session);
  // The page asks for 10 popups: one fewer than the cap are let in. (Patchright blocks popups a page opens without
  // a user gesture, so there the slot is free anyway.)
  if (ENGINE !== 'patchright') await until(() => s.tabs.count === cap - 1, 10_000);
  await sleep(1500);
  assert.ok(s.tabs.count <= cap - 1, `${s.tabs.count} tabs`);
  if (ENGINE !== 'patchright') assert.equal(s.tabs.count, cap - 1);
  const second = await c.call('session_open');
  assert.equal(second.isError, false, second.text);
});

test('MAX_TABS_PER_TENANT follows the session cap by default, so session_open is not refused below it', () => {
  assert.equal(loadConfig({}).maxTabsPerTenant, 8);
  assert.equal(loadConfig({ MAX_SESSIONS: '12' }).maxTabsPerTenant, 12);
  assert.equal(loadConfig({ MAX_SESSIONS: '12', MAX_SESSIONS_PER_TENANT: '4' }).maxTabsPerTenant, 8);
  assert.equal(loadConfig({ MAX_SESSIONS: '12', MAX_TABS_PER_TENANT: '3' }).maxTabsPerTenant, 3);
});

test('a store save the target refuses marks nothing: no guarded value, no masked page text, exports as before', async (t) => {
  const base = await site(t);
  const dir = tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'tenants', 'alice'), { recursive: true });
  const doc = { stores: { files: { type: 'file', dir } }, tenants: { alice: { save_targets: { generated: { store: 'files', path_prefix: 'tenants/alice/generated/', origins: ['https://github.com'] } } } } };
  const { svc, c } = await start(t, { BOSUN_SECRET_STORES: JSON.stringify(doc) });
  const session = await c.open();
  await c.call('navigate', { session, url: `${base}/gen` });
  const save = await c.call('secret_save', { session, selector: '#h', store_target: 'generated', store_key: 'k1' });
  assert.equal(save.isError, true, save.text);
  const s = svc.manager.sessions.get(session);
  assert.notEqual(s.blockPageExports, true);
  assert.deepEqual(svc.manager.guard.values(session), []);
  assert.match((await c.call('read', { session, mode: 'text' })).text, /Dashboard of the team/);
});

test('a dialog that quotes a sensitive field is masked like read masks it', async (t) => {
  const base = await site(t);
  const { svc, c } = await start(t, { DIALOG_TIMEOUT_SEC: '20' });
  const session = await c.open();
  await c.call('navigate', { session, url: `${base}/login` });
  // As a person leaves it after a handoff: typed into the page, never through a tool.
  await svc.manager.sessions.get(session).page.locator('#pw').fill('Human-Typed-Pw-77');
  const click = await c.call('click', { session, selector: '#weak' });
  assert.ok(!click.text.includes('Human-Typed-Pw-77'), click.text);
  assert.equal(click.json().dialog.message, 'The password [masked] is too weak');
  assert.equal((await c.call('handle_dialog', { session, accept: true })).isError, false);
});

test('handle_dialog does not accept unseen a dialog that was never shown to the caller', async (t) => {
  const base = await site(t);
  const { svc, c } = await start(t, { DIALOG_TIMEOUT_SEC: '30' });
  const session = await c.open();
  await c.call('navigate', { session, url: `${base}/later` });
  const s = svc.manager.sessions.get(session);
  const click = await c.call('click', { session, selector: '#del' });
  assert.equal(click.isError, false);
  assert.equal(click.json().dialog, undefined, 'the dialog opens after the call that led to it has returned');
  await until(() => !!s.tabs.current.dialog, 10_000);
  // The caller only knows that some dialog is open (a page tool was refused): accepting shows it first.
  const refused = await c.call('read', { session, mode: 'text' });
  assert.ok(refused.isError && /dialog is open/.test(refused.text), refused.text);
  const shown = await c.call('handle_dialog', { session, accept: true });
  assert.equal(shown.isError, false, shown.text);
  assert.equal(shown.json().answered, null);
  assert.equal(shown.json().dialog.message, 'Delete everything?');
  assert.ok(s.tabs.current.dialog, 'still open');
  const id = shown.json().dialog.dialog_id;
  const done = await c.call('handle_dialog', { session, accept: true, dialog_id: id });
  assert.equal(done.isError, false, done.text);
  await until(async () => (await text(s.page, '#out')) === 'deleted', 5000);
});
