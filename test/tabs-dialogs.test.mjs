// 0.30: JavaScript dialogs (handle_dialog, the timeout, the call a dialog interrupts), tabs a page opens (tabs, the
// caps, a handoff that follows the selected tab), and the read-only console and network logs. Real browser (ENGINE),
// local pages only.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { connect, startBosun, until, sleep, viewer, ENGINE } from './helpers.mjs';

const TOKEN_VALUE = 'ghp_0123456789abcdefghijABCDEFGHIJ012345';
const PAGES = {
  '/dialogs': `<title>Dialogs</title><p id="out">none</p>
    <button id="alert" onclick="alert('Hello from alert')">alert</button>
    <button id="confirm" onclick="document.getElementById('out').textContent = 'confirm=' + confirm('Proceed?')">confirm</button>
    <button id="prompt" onclick="document.getElementById('out').textContent = 'prompt=' + prompt('Your name?', 'anon')">prompt</button>
    <button id="later" onclick="setTimeout(() => alert('later ${TOKEN_VALUE}'), 300)">later</button>
    <button id="much-later" onclick="setTimeout(() => alert('much later'), 2500)">much later</button>`,
  '/popup': `<title>Opener</title><a id="blank" href="/second" target="_blank">open second</a>
    <button id="win" onclick="window.open('/third')">window.open</button>
    <button id="many" onclick="for (let i = 0; i < 6; i++) window.open('/second?n=' + i)">many</button>`,
  '/second': '<title>Second</title><p>second page</p><button id="bye" onclick="window.close()">close me</button>',
  '/third': '<title>Third</title><p>third page</p>',
  '/noisy': `<title>Noisy</title><p>noisy</p><script>
    console.log('plain log');
    console.info('info line');
    console.warn('a warning');
    console.error('an error with ${TOKEN_VALUE}');
    console.debug('debug detail');
    fetch('/api/items?q=shoes&access_token=abc123secret&page=2').then((r) => r.text());
    fetch('/api/missing');
    fetch('/refused').catch(() => {});
    setTimeout(() => { throw new Error('boom uncaught'); }, 50);
  </script><img src="/pixel.png">`,
  '/api/items': '{"items": [1, 2, 3]}',
};

async function startSite() {
  const srv = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/refused') { req.socket.destroy(); return; }
    if (p === '/pixel.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.alloc(68)); }
    const body = PAGES[p];
    res.writeHead(body ? 200 : 404, { 'content-type': p.startsWith('/api/') ? 'application/json' : 'text/html', 'set-cookie': 'sid=never-shown', 'x-secret-header': 'never-shown' });
    res.end(body || 'not found');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.close(r); srv.closeAllConnections(); }) };
}

const notices = (r) => {
  const part = (r.result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).find((x) => x.startsWith('{\n "notices"'));
  return part ? JSON.parse(part).notices : [];
};
const first = (r) => JSON.parse(r.result.content[0].text);

test('dialogs: alert, confirm, prompt are held for handle_dialog; page tools wait; the call that opened one says so', { timeout: 120_000 }, async (t) => {
  const site = await startSite();
  const svc = await startBosun({ DIALOG_TIMEOUT_SEC: '3' });
  t.after(async () => { await svc.stop(); await site.close(); });
  const c = await connect(svc);
  const s = await c.open();
  await c.call('navigate', { session: s, url: `${site.base}/dialogs` });

  await t.test('alert: the click answers with the dialog; read is refused until it is answered', async () => {
    const r = await c.call('click', { session: s, selector: '#alert' });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(first(r).dialog, { tab: 0, type: 'alert', message: 'Hello from alert', dialog_id: first(r).dialog.dialog_id, untrusted: true, dismissed_in_sec: first(r).dialog.dismissed_in_sec });
    const read = await c.call('read', { session: s, mode: 'text' });
    assert.ok(read.isError && /alert dialog is open on this tab: answer it with handle_dialog/.test(read.text), read.text);
    assert.match((await c.call('sessions')).text, /"dialog": "alert"/);
    const h = await c.call('handle_dialog', { session: s, accept: true });
    assert.equal(h.isError, false, h.text);
    assert.equal(first(h).answered.type, 'alert');
    assert.equal((await c.call('read', { session: s, mode: 'text' })).isError, false);
    assert.ok((await c.call('handle_dialog', { session: s, accept: true })).isError, 'nothing left to answer');
  });

  await t.test('confirm: accept and dismiss reach the page', async () => {
    await c.call('click', { session: s, selector: '#confirm' });
    await c.call('handle_dialog', { session: s, accept: false });
    assert.match((await c.call('read', { session: s, mode: 'text' })).text, /confirm=false/);
    await c.call('click', { session: s, selector: '#confirm' });
    await c.call('handle_dialog', { session: s, accept: true });
    assert.match((await c.call('read', { session: s, mode: 'text' })).text, /confirm=true/);
  });

  await t.test('prompt: prompt_text is entered; without it the default; prompt_text on another dialog is refused', async () => {
    const r = await c.call('click', { session: s, selector: '#prompt' });
    assert.equal(first(r).dialog.type, 'prompt');
    assert.equal(first(r).dialog.default_value, 'anon');
    await c.call('handle_dialog', { session: s, accept: true, dialog_id: first(r).dialog.dialog_id, prompt_text: 'Bosun' });
    assert.match((await c.call('read', { session: s, mode: 'text' })).text, /prompt=Bosun/);
    const current = first(await c.call('click', { session: s, selector: '#prompt' })).dialog;
    const stale = await c.call('handle_dialog', { session: s, accept: true, prompt_text: 'old answer', dialog_id: first(r).dialog.dialog_id });
    assert.ok(stale.isError && /no longer open/.test(stale.text));
    const unbound = await c.call('handle_dialog', { session: s, accept: true, prompt_text: 'unbound answer' });
    assert.ok(unbound.isError && /dialog_id/.test(unbound.text));
    assert.equal(first(await c.call('handle_dialog', { session: s, accept: true, dialog_id: current.dialog_id })).answered.dialog_id, current.dialog_id);
    assert.match((await c.call('read', { session: s, mode: 'text' })).text, /prompt=anon/);
    await c.call('click', { session: s, selector: '#prompt' });
    await c.call('handle_dialog', { session: s, accept: false });
    assert.match((await c.call('read', { session: s, mode: 'text' })).text, /prompt=null/);
    await c.call('click', { session: s, selector: '#alert' });
    const bad = await c.call('handle_dialog', { session: s, accept: true, prompt_text: 'x' });
    assert.ok(bad.isError && /goes with a prompt/.test(bad.text));
    await c.call('handle_dialog', { session: s, accept: true });
  });

  await t.test('a dialog nobody answers is dismissed after DIALOG_TIMEOUT_SEC and reported; its text is masked', async () => {
    const r = await c.call('click', { session: s, selector: '#later' });
    assert.equal(r.isError, false, r.text);
    await until(() => svc.manager.sessions.get(s).tabs.current.dialog, 5000);
    await sleep(3500);
    assert.equal(svc.manager.sessions.get(s).tabs.current.dialog, null);
    const next = await c.call('wait_for', { session: s, selector: '#out' });
    const n = notices(next);
    const gone = n.find((x) => x.event === 'dialog_dismissed');
    assert.ok(gone && /nobody answered it within 3 s/.test(gone.reason), JSON.stringify(n));
    assert.ok(!JSON.stringify(n).includes(TOKEN_VALUE) && gone.message.includes('ghp_…[masked]'), gone.message);
    assert.ok(!n.some((x) => x.event === 'dialog_opened'), 'a dialog already dismissed is not reported as open');
  });

  await t.test('a dialog opened between calls is reported in the next result', async () => {
    const ml = await c.call('click', { session: s, selector: '#much-later' });
    assert.equal(ml.text.includes('"dialog"'), false, ml.text);
    await until(() => svc.manager.sessions.get(s).tabs.current.dialog, 5000);
    const r = await c.call('tabs', { session: s });
    const opened = notices(r).find((x) => x.event === 'dialog_opened');
    assert.ok(opened && opened.type === 'alert' && /handle_dialog/.test(opened.next), r.text);
    await c.call('handle_dialog', { session: s, accept: false });
  });
});

test('tabs: a page opens tabs, the session follows them; select, close, caps; closing the selected one hands the selection back', { timeout: 120_000 }, async (t) => {
  const site = await startSite();
  // The session cap equals the sessions these subtests open, so no tab slot is kept back for a further session.
  const svc = await startBosun({ MAX_TABS_PER_TENANT: '4', MAX_SESSIONS_PER_TENANT: '2' });
  t.after(async () => { await svc.stop(); await site.close(); });
  const c = await connect(svc);
  const s = await c.open();
  await c.call('navigate', { session: s, url: `${site.base}/popup` });

  await t.test('target=_blank: reported, not selected; select makes the tools act on it', async () => {
    const r = await c.call('click', { session: s, selector: '#blank' });
    await until(async () => svc.manager.sessions.get(s).tabs.count === 2);
    let n = notices(r);
    if (!n.length) n = notices(await c.call('tabs', { session: s }));
    const opened = n.find((x) => x.event === 'tab_opened');
    assert.ok(opened && opened.tab === 1, JSON.stringify(n));
    const list = first(await c.call('tabs', { session: s })).tabs;
    assert.equal(list.length, 2);
    assert.equal(list[0].selected, true);
    assert.equal(list[1].opened_by, 0);
    assert.match((await c.call('read', { session: s, mode: 'text' })).text, /title: Opener/);
    const sel = await c.call('tabs', { session: s, action: 'select', index: 1 });
    assert.equal(sel.isError, false, sel.text);
    assert.match((await c.call('read', { session: s, mode: 'text' })).text, /second page/);
    assert.match((await c.call('sessions')).text, /"tabs": 2/);
  });

  await t.test('the selected tab closing itself selects its opener; the last tab cannot be closed with tabs', async () => {
    const bye = await c.call('click', { session: s, selector: '#bye' });
    await until(() => svc.manager.sessions.get(s).tabs.count === 1);
    const r = await c.call('read', { session: s, mode: 'text' });
    assert.match(r.text, /title: Opener/);
    const closed = [...notices(bye), ...notices(r)].find((x) => x.event === 'tab_closed');
    assert.ok(closed && closed.selected === 0, r.text);
    const last = await c.call('tabs', { session: s, action: 'close', index: 0 });
    assert.ok(last.isError && /session_close/.test(last.text));
    assert.ok((await c.call('tabs', { session: s, action: 'select', index: 5 })).isError);
  });

  await t.test('tabs close; caps: the token\'s tabs together, more are closed as they open', async () => {
    await c.call('click', { session: s, selector: '#win' });
    await until(() => svc.manager.sessions.get(s).tabs.count === 2);
    const closed = await c.call('tabs', { session: s, action: 'close', index: 1 });
    assert.equal(closed.isError, false, closed.text);
    assert.equal(first(closed).tabs.length, 1);
    const s2 = await c.open(); // one tab of the token's 4
    // One tab per click (patchright lets a page open one popup per user gesture).
    const clicks = [];
    for (let i = 0; i < 3; i++) { clicks.push(await c.call('click', { session: s, selector: '#win' })); await sleep(300); }
    await sleep(800);
    assert.equal(svc.manager.sessions.get(s).tabs.count, 3);
    assert.equal(svc.manager.sessions.get(s).ctx.pages().length, 3);
    const n = [...clicks.flatMap(notices), ...notices(await c.call('tabs', { session: s }))];
    assert.ok(n.some((x) => x.event === 'tab_closed' && /MAX_TABS_PER_TENANT/.test(x.reason)), JSON.stringify(n));
    await c.call('session_close', { session: s2 });
  });

});

test('handoff follows a popup the handed-over tab opens, and returns to it when the popup closes', { timeout: 90_000 }, async (t) => {
  const site = await startSite();
  const svc = await startBosun();
  t.after(async () => { await svc.stop(); await site.close(); });
  const c = await connect(svc);
  const s = await c.open();
  await c.call('navigate', { session: s, url: `${site.base}/popup` });
  const sess = svc.manager.sessions.get(s);
  const opener = sess.page;
  const h = await c.call('request_human', { session: s, reason: 'sign in' });
  const v = await viewer(JSON.parse(h.text).link);
  await until(() => v.frames > 0, 10000);
  await opener.evaluate(() => { window.open('/second'); });
  await until(() => sess.page !== opener, 10000);
  assert.match(sess.page.url(), /\/second$/);
  await until(() => v.closed, 10000); // the viewer was let go; a browser reconnects to the new tab by itself
  const v2 = await viewer(JSON.parse(h.text).link);
  await until(() => v2.frames > 0, 10000);
  await sess.page.close();
  await until(() => sess.page === opener, 10000);
  v2.ws.close();
});

test('console_messages and network_requests: read-only, masked, no bodies or headers, since and filters', { timeout: 90_000 }, async (t) => {
  const site = await startSite();
  const svc = await startBosun();
  t.after(async () => { await svc.stop(); await site.close(); });
  const c = await connect(svc);
  const s = await c.open();
  await c.call('navigate', { session: s, url: `${site.base}/noisy` });
  await sleep(800);

  await t.test('console: levels, uncaught errors, masking, since', async () => {
    const r = await c.call('console_messages', { session: s });
    assert.equal(r.isError, false, r.text);
    const out = first(r);
    const texts = out.entries.map((e) => `${e.level}:${e.text}`);
    if (ENGINE === 'patchright') {
      // Patchright keeps the console API off (pages would see it): only the browser's own messages, and a note.
      assert.match(out.note, /patchright/);
      assert.ok(texts.some((x) => /^error:Failed to load resource/.test(x)), texts.join('|'));
      return;
    }
    assert.ok(texts.includes('info:plain log') && texts.includes('info:info line') && texts.includes('warning:a warning'), texts.join('|'));
    assert.ok(!texts.some((x) => x.startsWith('debug:')), 'debug only with level debug');
    assert.ok(texts.some((x) => /^error:.*boom uncaught/.test(x)), texts.join('|'));
    assert.ok(!r.text.includes(TOKEN_VALUE) && r.text.includes('ghp_…[masked]'));
    const errors = first(await c.call('console_messages', { session: s, level: 'error' })).entries;
    assert.ok(errors.length >= 2 && errors.every((e) => e.level === 'error'));
    assert.ok(first(await c.call('console_messages', { session: s, level: 'debug' })).entries.some((e) => e.level === 'debug'));
    const none = first(await c.call('console_messages', { session: s, since: out.last_seq }));
    assert.deepEqual(none.entries, []);
    assert.equal(first(await c.call('console_messages', { session: s, limit: 1 })).more, true);
  });

  await t.test('network: url, method, status, type, size, timing; no bodies or headers; credential parameters masked', async () => {
    const r = await until(async () => {
      const result = await c.call('network_requests', { session: s });
      return !result.isError && first(result).entries.some((e) => e.url.endsWith('/refused') && e.state === 'failed') && result;
    });
    const out = first(r).entries;
    const items = out.find((e) => e.url.includes('/api/items'));
    assert.ok(items, r.text);
    assert.equal(items.method, 'GET');
    assert.equal(items.status, 200);
    assert.equal(items.content_type, 'application/json');
    assert.equal(items.state, 'done');
    assert.ok(items.size >= PAGES['/api/items'].length && items.size < 100, `size ${items.size}`); // as received (here chunked)
    assert.ok(Number.isInteger(items.ms));
    assert.match(items.url, /q=shoes&access_token=\[masked\]&page=2$/);
    assert.ok(!r.text.includes('abc123secret') && !r.text.includes('never-shown') && !r.text.includes('"items"'));
    assert.equal(out.find((e) => e.url.endsWith('/api/missing')).status, 404);
    assert.equal(out.find((e) => e.url.endsWith('/refused'))?.state, 'failed');
    assert.ok(!out.some((e) => e.url.endsWith('/pixel.png')), 'a static resource that loaded is left out by default');
    assert.ok(first(await c.call('network_requests', { session: s, include_static: true })).entries.some((e) => e.url.endsWith('/pixel.png')));
    const f = first(await c.call('network_requests', { session: s, filter: '/API/' })).entries;
    assert.ok(f.length === 2 && f.every((e) => e.url.includes('/api/')));
    // A filter is matched against the masked URL: it cannot find out a masked value.
    assert.deepEqual(first(await c.call('network_requests', { session: s, filter: 'abc123' })).entries, []);
  });

  await t.test('per tab; a closed tab\'s entries stay; nothing during a handoff', async () => {
    await svc.manager.sessions.get(s).page.evaluate(() => { window.open('/noisy?again'); });
    await until(() => svc.manager.sessions.get(s).tabs.count === 2);
    await sleep(800);
    const two = first(await c.call('console_messages', { session: s, tab: 1 })).entries;
    assert.ok(two.length > 0 && two.every((e) => e.tab === 1));
    await c.call('tabs', { session: s, action: 'close', index: 1 });
    assert.ok(first(await c.call('network_requests', { session: s })).entries.some((e) => e.tab === 'closed'));
    await c.call('request_human', { session: s, reason: 'x' });
    assert.ok((await c.call('console_messages', { session: s })).isError);
    assert.ok((await c.call('network_requests', { session: s })).isError);
  });
});

test('ephemeral tokens: dialogs, tabs, fill_form and pdf_save, not the console and network logs', { timeout: 60_000 }, async (t) => {
  const svc = await startBosun({ BROWSER_TOKEN_POLICIES: 'bob=ephemeral' });
  t.after(() => svc.stop());
  const { TOKEN_B } = await import('./helpers.mjs');
  const names = (await (await connect(svc, TOKEN_B)).listTools()).tools.map((x) => x.name);
  for (const n of ['handle_dialog', 'tabs', 'fill_form', 'pdf_save']) assert.ok(names.includes(n), n);
  for (const n of ['console_messages', 'network_requests']) assert.ok(!names.includes(n), n);
  const fill = (await (await connect(svc, TOKEN_B)).listTools()).tools.find((x) => x.name === 'fill_form');
  assert.ok(!JSON.stringify(fill.inputSchema).includes('secret_id'));
  const full = (await (await connect(svc)).listTools()).tools.map((x) => x.name);
  for (const n of ['handle_dialog', 'tabs', 'fill_form', 'pdf_save', 'console_messages', 'network_requests']) assert.ok(full.includes(n), n);
  assert.equal(names.length, 22);
});

test(`engine ${ENGINE}: dialogs and tabs behave the same`, { timeout: 60_000 }, async (t) => {
  // Runs under every engine the suite runs with (ENGINE=patchright / camoufox npm test).
  const site = await startSite();
  const svc = await startBosun();
  t.after(async () => { await svc.stop(); await site.close(); });
  const c = await connect(svc);
  const s = await c.open();
  await c.call('navigate', { session: s, url: `${site.base}/dialogs` });
  assert.equal(first(await c.call('click', { session: s, selector: '#confirm' })).dialog.type, 'confirm');
  await c.call('handle_dialog', { session: s, accept: true });
  assert.match((await c.call('read', { session: s, mode: 'text' })).text, /confirm=true/);
  await c.call('navigate', { session: s, url: `${site.base}/popup` });
  await c.call('click', { session: s, selector: '#win' });
  await until(() => svc.manager.sessions.get(s).tabs.count === 2, 10000);
  await c.call('tabs', { session: s, action: 'select', index: 1 });
  assert.match((await c.call('read', { session: s, mode: 'text' })).text, /third page/);
});
