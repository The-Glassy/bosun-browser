import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Tabs } from '../src/tabs.mjs';
import { buildServer } from '../src/tools.mjs';
import { connect, startBosun, tmpDir, until, TOKEN, TOKEN_B, ENGINE } from './helpers.mjs';

const freshValue = () => randomBytes(18).toString('hex');
const form = '<form action="/login"><input type="password" id="password"><input id="email"><input hidden type="password" id="hidden"><input id="last"></form>';

async function site(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, env = {}) {
  const svc = await startBosun({ KEEPALIVE: '0', ...env });
  t.after(() => svc.stop());
  return svc;
}

async function launch(t, svc, token = TOKEN) {
  const c = await connect(svc, token);
  t.after(() => c.close());
  return c;
}

async function put(c, value) {
  const created = await c.call('secret_create');
  assert.equal(created.isError, false);
  const x = created.json();
  assert.equal((await fetch(x.put_url, { method: 'PUT', body: value })).status, 201);
  return x.secret_id;
}

async function localStore(t, origin, tenant = 'alice', value = freshValue()) {
  const dir = tmpDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'tenants', tenant), { recursive: true });
  await fs.writeFile(path.join(dir, 'tenants', tenant, 'fixture'), value, { mode: 0o600 });
  const login = { store: 'files', path: `tenants/${tenant}/fixture`, origin, selector: '#password', submit_to: [`${origin}/login`] };
  const doc = { stores: { files: { type: 'file', dir } }, tenants: { [tenant]: { recipes: { login } } } };
  return { BOSUN_SECRET_STORES: JSON.stringify(doc) };
}

test('primary tabs reserve capacity across connections and tenant counts are independent', async (t) => {
  const svc = await setup(t, { MAX_TABS_PER_TENANT: '1' });
  const [alice, otherAlice, bob] = await Promise.all([launch(t, svc), launch(t, svc), launch(t, svc, TOKEN_B)]);
  const results = await Promise.all([alice.call('session_open'), otherAlice.call('session_open')]);
  assert.equal(results.filter((r) => !r.isError).length, 1);
  assert.match(results.find((r) => r.isError).text, /MAX_TABS_PER_TENANT/);
  const b = await bob.open();
  const a = results.find((r) => !r.isError).json().session;
  assert.ok((await bob.call('tabs', { session: a })).isError);
  assert.equal((await bob.call('tabs', { session: b })).json().tabs.length, 1);
});

test('a popup stays in its own browser context and uses the tenant proxy rules', async (t) => {
  let deniedHits = 0;
  let allowedHits = 0;
  const denied = await site(t, (_req, res) => { deniedHits++; res.end('separate local site'); });
  const allowed = await site(t, (req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/help') {
      allowedHits++;
      res.end('<title>Help</title>');
    } else res.end(`<a id="help" href="/help" target="_blank">Help</a>
      <a id="another" href="${denied}" target="_blank">Another local site</a>`);
  });
  const svc = await setup(t, { BROWSER_TENANT_ALLOW: `alice=${new URL(allowed).host}` });
  const [a, b] = await Promise.all([launch(t, svc), launch(t, svc, TOKEN_B)]);
  const [session, other] = await Promise.all([a.open(), b.open()]);
  assert.equal((await a.call('navigate', { session, url: allowed })).isError, false);
  assert.equal((await a.call('click', { session, selector: '#help' })).isError, false);
  const own = svc.manager.sessions.get(session);
  await until(() => allowedHits > 0 && own.tabs.count === 2);
  assert.equal(own.tabs.at(1).page.context(), own.ctx);
  assert.equal(own.tabs.indexOf(own.tabs.current), 0);
  assert.equal((await a.call('click', { session, selector: '#another' })).isError, false);
  await until(() => own.tabs.count === 3);
  await own.tabs.at(2).page.waitForLoadState('domcontentloaded');
  assert.equal(deniedHits, 0);
  assert.equal((await b.call('tabs', { session: other })).json().tabs.length, 1);
  for (const name of ['tabs', 'console_messages', 'network_requests', 'handle_dialog']) {
    assert.ok((await b.call(name, { session, ...(name === 'handle_dialog' ? { accept: false } : {}) })).isError);
  }
});

test('the recipe waits for visibility, checks the selected tab origin, and rechecks editability after resolution', { timeout: 30000 }, async (t) => {
  const other = await site(t, (_req, res) => { res.setHeader('content-type', 'text/html'); res.end(form); });
  const origin = await site(t, (_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`${form}<a id="help" href="${other}" target="_blank">Help</a>`);
  });
  const svc = await setup(t, await localStore(t, origin));
  const store = svc.manager.secretStores.forTenant('alice');
  const broker = svc.manager.secretStores;
  let reads = 0;
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.after(() => resume.resolve());
  svc.manager.secretStores = { close: () => broker.close(), forTenant: (tenant) => tenant === 'alice'
    ? { ...store, async resolve(...args) { reads++; started.resolve(); await resume.promise; return store.resolve(...args); } }
    : broker.forTenant(tenant) };
  const c = await launch(t, svc);
  const session = await c.open();
  await c.call('navigate', { session, url: origin });
  await c.call('click', { session, selector: '#help' });
  const s = svc.manager.sessions.get(session);
  await until(() => s.tabs.count === 2);
  await c.call('tabs', { session, action: 'select', index: 1 });
  assert.match((await c.call('secret_fill', { session, recipe: 'login' })).text, /recipe login is for/);
  await c.call('tabs', { session, action: 'select', index: 0 });
  const field = s.page.locator('#password');
  await field.evaluate((el) => { el.hidden = true; });
  assert.match((await c.call('secret_fill', { session, recipe: 'login', timeoutMs: 200 })).text, /store was not asked/);
  assert.equal(reads, 0);
  await field.evaluate((el) => { el.hidden = false; });
  const filling = c.call('secret_fill', { session, recipe: 'login' });
  await Promise.race([started.promise, filling.then(() => assert.fail('recipe returned before reaching the store'))]);
  await field.evaluate((el) => { el.readOnly = true; });
  resume.resolve();
  assert.match((await filling).text, /read-only/);
  assert.equal(await field.evaluate((el) => el.value === ''), true);
  assert.equal(reads, 1);
});

test('handoff scrubs store-filled controls in the selected tab and in its opener', async (t) => {
  const origin = await site(t, (_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`${form}<a id="help" href="/help" target="_blank">Help</a>`);
  });
  const svc = await setup(t, await localStore(t, origin));
  const c = await launch(t, svc);
  const session = await c.open();
  assert.equal((await c.call('navigate', { session, url: origin })).isError, false);
  assert.equal((await c.call('secret_fill', { session, recipe: 'login' })).isError, false);
  assert.equal((await c.call('click', { session, selector: '#help' })).isError, false);
  const s = svc.manager.sessions.get(session);
  await until(() => s.tabs.count === 2);
  assert.equal((await c.call('tabs', { session, action: 'select', index: 1 })).isError, false);
  assert.equal((await c.call('secret_fill', { session, recipe: 'login' })).isError, false);
  assert.equal((await c.call('request_human', { session, reason: 'review fixture' })).isError, false);
  assert.equal(s.tabs.indexOf(s.tabs.current), 1);
  assert.ok(s.handoff);
  for (const p of s.tabs.pages()) assert.equal(await p.locator('#password').evaluate((el) => el.value === ''), true);
  const h = s.handoff;
  const switches = [];
  const setPage = h.setPage;
  h.setPage = (page) => { switches.push(page); setPage(page); };
  await s.page.locator('#help').click();
  await until(() => switches.some(Boolean));
  assert.equal(switches[0], null);
  assert.equal(switches.at(-1), s.page);
  assert.equal(s.tabs.indexOf(s.tabs.current), 2);
  h.cancel();
  await h.settled;
});

test('form batches apply password, visibility, tenant and one-time rules field by field', async (t) => {
  const origin = await site(t, (_req, res) => { res.setHeader('content-type', 'text/html'); res.end(form); });
  const svc = await setup(t, await localStore(t, origin));
  const [c, b] = await Promise.all([launch(t, svc), launch(t, svc, TOKEN_B)]);
  const session = await c.open();
  await c.call('navigate', { session, url: origin });
  const firstValue = freshValue();
  const first = await put(c, firstValue);
  const second = await put(c, freshValue());
  const foreign = await put(b, freshValue());
  for (const secret_id of [foreign, 'login']) {
    assert.ok((await c.call('fill_form', { session, fields: [{ selector: '#password', secret_id }] })).isError);
  }
  const result = await c.call('fill_form', { session, timeoutMs: 200, fields: [
    { selector: '#password', secret_id: first },
    { selector: '#hidden', secret_id: second },
    { selector: '#last', value: 'later' },
  ] });
  assert.equal(result.isError, true);
  assert.match(result.text, /field 0 filled before it.*field 2 was not tried/);
  assert.equal(result.text.includes(firstValue), false);
  const s = svc.manager.sessions.get(session);
  assert.equal(await s.page.locator('#last').inputValue(), '');
  assert.equal(svc.secrets.items.has(first), false);
  assert.equal(svc.secrets.items.has(second), true);
  const plain = { selector: '#email', secret_id: second };
  assert.match((await c.call('fill_form', { session, fields: [plain] })).text, /not a password field/);
  assert.equal((await c.call('fill_form', { session, fields: [{ ...plain, allow_non_password: true }] })).isError, false);
  assert.equal(svc.secrets.items.has(second), false);
});

test('a dialog stops later fields in a form batch', async (t) => {
  const origin = await site(t, (_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<input id="first" oninput="confirm('Continue?')"><input id="last">`);
  });
  const svc = await setup(t);
  const c = await launch(t, svc);
  const session = await c.open();
  await c.call('navigate', { session, url: origin });
  const r = await c.call('fill_form', { session, fields: [
    { selector: '#first', value: 'sample' }, { selector: '#last', value: 'later' },
  ] });
  assert.equal(r.isError, false);
  assert.equal(r.json().dialog.type, 'confirm');
  assert.equal((await c.call('handle_dialog', { session, dialog_id: r.json().dialog.dialog_id, accept: false })).isError, false);
  const p = svc.manager.sessions.get(session).page;
  assert.equal(await p.locator('#last').inputValue(), '');
});

test('protected sessions refuse PDF and browser downloads before producing an artifact', async (t) => {
  const origin = await site(t, (req, res) => {
    if (req.url === '/download') {
      res.writeHead(200, { 'content-disposition': 'attachment; filename="fixture.txt"', 'content-type': 'text/plain' });
      res.end('ordinary local fixture');
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(`${form}<a id="get" href="/download">Download</a>`);
  });
  const svc = await setup(t, { ...await localStore(t, origin), BROWSER_TENANT_DOWNLOAD_ALLOW: 'alice=127.0.0.1' });
  const c = await launch(t, svc);
  const session = await c.open();
  await c.call('navigate', { session, url: origin });
  assert.equal((await c.call('secret_fill', { session, recipe: 'login' })).isError, false);
  const s = svc.manager.sessions.get(session);
  let printed = false;
  s.page.pdf = () => { printed = true; throw new Error('test renderer was called'); };
  assert.match((await c.call('pdf_save', { session })).text, /exports \(downloads, PDFs\) are unavailable/);
  assert.equal(printed, false);
  assert.equal((await c.call('click', { session, selector: '#get' })).isError, false);
  await until(() => [...svc.manager.downloads.files.values()].some((f) => f.session === session && f.state === 'refused'));
  assert.ok([...svc.manager.downloads.files.values()].every((f) => f.session !== session || f.state === 'refused'));

  // The same server builder also serves stdio, where full tokens receive inline PDFs.
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  svc.manager.downloads.cfg.downloadAllow.delete('alice');
  const cfg = { ...svc.manager.cfg, ws: null };
  const server = buildServer({ manager: svc.manager, owner: 'inline-test', tenant: 'alice', cfg });
  const inline = new Client({ name: 'local-review', version: '0' });
  t.after(() => inline.close());
  await server.connect(serverTransport);
  await inline.connect(clientTransport);
  const call = (name, args) => inline.callTool({ name, arguments: args });
  const opened = await call('session_open', {});
  const inlineId = JSON.parse(opened.content[0].text).session;
  assert.ok(!(await call('navigate', { session: inlineId, url: origin })).isError);
  assert.ok(!(await call('secret_fill', { session: inlineId, recipe: 'login' })).isError);
  const pdf = await call('pdf_save', { session: inlineId });
  assert.equal(pdf.isError, true);
  assert.match(pdf.content[0].text, /exports \(downloads, PDFs\) are unavailable/);
  assert.ok(pdf.content.every((part) => part.type === 'text'));
});

test('a one-time secret_id keeps the session\'s downloads and PDFs (log in, then download); the value stays masked', async (t) => {
  const origin = await site(t, (req, res) => {
    if (req.url === '/download') {
      res.writeHead(200, { 'content-disposition': 'attachment; filename="invoice.txt"', 'content-type': 'text/plain' });
      res.end('invoice 42');
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(`${form}<a id="get" href="/download">Download</a>`);
  });
  const svc = await setup(t, { BROWSER_TENANT_DOWNLOAD_ALLOW: 'alice=127.0.0.1' });
  const c = await launch(t, svc);
  const session = await c.open();
  await c.call('navigate', { session, url: origin });
  const value = freshValue();
  assert.equal((await c.call('type', { session, selector: '#password', secret_id: await put(c, value) })).isError, false);
  assert.equal((await c.call('fill_form', { session, fields: [{ selector: '#last', secret_id: await put(c, freshValue()), allow_non_password: true }] })).isError, false);
  const s = svc.manager.sessions.get(session);
  assert.notEqual(s.blockPageExports, true);
  const clicked = await c.call('click', { session, selector: '#get' });
  assert.equal(clicked.isError, false, clicked.text);
  await until(() => [...svc.manager.downloads.files.values()].some((f) => f.session === session && f.state === 'ready'));
  const file = [...svc.manager.downloads.files.values()].find((f) => f.session === session);
  assert.equal(file.name, 'invoice.txt');
  // The PDF is made (its renderer is reached), and what the session returns still masks the typed value.
  s.page.pdf = async () => Buffer.from('%PDF-1.4 fixture');
  const pdf = await c.call('pdf_save', { session });
  // Camoufox cannot print at all; what matters there is that the refusal is not the export block.
  if (ENGINE === 'camoufox') assert.match(pdf.text, /needs a Chromium engine/);
  else assert.equal(pdf.isError, false, pdf.text);
  await s.page.evaluate((v) => { document.title = `echo ${v}`; }, value);
  const read = await c.call('read', { session, mode: 'text' });
  assert.ok(!read.text.includes(value) && /\[masked\]/.test(read.text), 'the one-time value is masked in results');
});

test('a browser download still in progress becomes unavailable if a recipe secret is used', { timeout: 15000 }, async (t) => {
  const origin = await site(t, (_req, res) => { res.setHeader('content-type', 'text/html'); res.end(form); });
  const svc = await setup(t, { ...await localStore(t, origin), BROWSER_TENANT_DOWNLOAD_ALLOW: 'alice=127.0.0.1' });
  const c = await launch(t, svc);
  const session = await c.open();
  await c.call('navigate', { session, url: origin });
  const s = svc.manager.sessions.get(session);
  const downloads = svc.manager.downloads;
  const started = Promise.withResolvers();
  const finished = Promise.withResolvers();
  t.after(() => finished.resolve(null));
  let cancelled = false;
  const pending = downloads.onDownload(s, {
    url: () => `${origin}/file`,
    page: () => s.page,
    suggestedFilename: () => 'fixture.txt',
    failure: () => { started.resolve(); return finished.promise; },
    cancel: async () => { cancelled = true; finished.resolve(null); },
    delete: async () => {},
  });
  await started.promise;
  assert.equal((await c.call('secret_fill', { session, recipe: 'login' })).isError, false);
  finished.resolve(null);
  await pending;
  const record = [...downloads.files.values()].find((f) => f.session === session);
  assert.equal(cancelled, true);
  assert.equal(record.state, 'refused');
  assert.equal(record.name, 'download');
  assert.throws(() => downloads.get('alice', record.id));
});

test('diagnostic storage is bounded and filters only sanitized URLs', () => {
  const state = { engine: 'chromium', page: null };
  const value = freshValue();
  const tabs = new Tabs(state, { dialogTimeoutMs: 500, scrub: (text) => text.replaceAll(value, '[masked]') });
  const page = state.page = new EventEmitter();
  page.url = () => 'http://127.0.0.1/';
  const t = tabs.add(page);
  for (let i = 0; i < 510; i++) page.emit('console', { type: () => 'log', text: () => 'ordinary console entry', location: () => null });
  assert.equal(t.console.items.length, 500);
  assert.ok(tabs.consoleSince({ since: 0 }).dropped);
  for (let i = 0; i < 2010; i++) page.emit('request', {
    method: () => 'GET', resourceType: () => 'fetch', url: () => `http://127.0.0.1/local?token=${value}&page=${i}`,
  });
  assert.equal(t.network.items.length, 1000);
  assert.equal(t.pending.size, 2000);
  assert.deepEqual(tabs.networkSince({ filter: value }).entries, []);
  const shown = tabs.networkSince({ filter: '/local', limit: 1 }).entries[0];
  assert.ok(shown.url.includes('token=[masked]'));
  assert.equal(shown.url.includes(value), false);
  for (let i = 0; i < 6; i++) tabs.remove(tabs.add(new EventEmitter()));
  assert.equal(tabs.closed.length, 4);
});

test('dialog metadata is masked, tagged, and omitted during a handoff', async () => {
  const value = freshValue();
  const state = { engine: 'chromium', page: null };
  const page = state.page = new EventEmitter();
  page.url = () => 'http://127.0.0.1/';
  const tabs = new Tabs(state, { dialogTimeoutMs: 500, scrub: (s) => s.replaceAll(value, '[masked]') });
  const tab = tabs.add(page);
  let reads = 0, dismissed = 0;
  const dialog = {
    type: () => 'prompt',
    message: () => { reads++; return `Local fixture ${value}`; },
    defaultValue: () => { reads++; return value; },
    dismiss: async () => { dismissed++; },
  };
  page.emit('dialog', dialog);
  const info = tabs.describe(tab, tab.dialog);
  assert.equal(info.untrusted, true);
  assert.match(info.message, /\[masked\]/);
  assert.equal(info.default_value, '[masked]');
  assert.equal(reads, 2);
  await tabs.settle(tab, tab.dialog, false, null, 'agent');
  state.handoff = true;
  page.emit('dialog', dialog);
  assert.equal(dismissed, 2);
  assert.equal(reads, 2);
  assert.equal(tabs.drain().some((n) => 'message' in n || 'default_value' in n), false);
});

test('PR-READY tool exposure and direct-call policy for every configured tenant class', async (t) => {
  const names = ['glassy', 'junga', 'ima', 'glassy-swarm', 'junga-swarm', 'ima-swarm', 'lexahead'];
  const tokens = names.map((name) => [name, freshValue()]);
  const origin = await site(t, (_req, res) => res.end());
  const svc = await setup(t, {
    ...await localStore(t, origin, 'glassy'),
    BROWSER_TENANT_DOWNLOAD_ALLOW: names.slice(0, 3).map((name) => `${name}=127.0.0.1`).join(';'),
    BROWSER_TOKENS: tokens.map(([name, token]) => `${name}:${token}`).join(','),
    BROWSER_TOKEN_POLICIES: names.slice(3).map((name) => `${name}=ephemeral`).join(','),
  });
  const pageTools = ['handle_dialog', 'tabs', 'fill_form', 'pdf_save'];
  const logs = ['console_messages', 'network_requests'];
  for (const [i, [, token]] of tokens.entries()) {
    const c = await launch(t, svc, token);
    const { tools } = await c.listTools();
    const available = new Set(tools.map((tool) => tool.name));
    const ephemeral = i >= 3;
    assert.equal(available.size, ephemeral ? 22 : (i === 0 ? 56 : 54));
    assert.ok(pageTools.every((name) => available.has(name)));
    assert.ok(logs.every((name) => available.has(name) === !ephemeral));
    const schema = JSON.stringify(tools.find((tool) => tool.name === 'fill_form').inputSchema);
    assert.equal(schema.includes('secret_id'), !ephemeral);
    if (ephemeral) {
      for (const name of logs) assert.match((await c.call(name, { session: 'local-placeholder' })).text, /not allowed/);
    }
    if (names[i] === 'lexahead') {
      const session = await c.open();
      const fill = await c.call('fill_form', { session, fields: [{ selector: '#password', secret_id: 'local-placeholder' }] });
      assert.match(fill.text, /give value/);
    }
  }
});
