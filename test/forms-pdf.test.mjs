// 0.30: fill_form (several fields, checkboxes, radios, selects, secrets, the first failure), the visibility check
// before a secret is taken (a two-step login, as Zoom's: the password field is hidden until "Next"), and pdf_save.
// Real browser (ENGINE), local pages, a file store.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { connect, startBosun, tmpDir, TOKEN_B, ENGINE } from './helpers.mjs';

const STORE_SECRET = 'Zoom-like-Passw0rd!';
const TOKEN_VALUE = 'ghp_0123456789abcdefghijABCDEFGHIJ012345';
const PAGES = {
  // Two steps on one page: the password field is in the page from the start, hidden until Next.
  '/two-step': `<title>Sign in</title><form method="post" action="/signin">
    <div id="step1"><input id="email" name="email" type="email"><button type="button" id="next" onclick="document.getElementById('step1').style.display='none'; document.getElementById('step2').style.display='block'">Next</button></div>
    <div id="step2" style="display:none"><input id="password" name="password" type="password"><button id="go">Sign in</button></div>
  </form>`,
  '/hidden-kinds': `<title>Hidden</title><form method="post" action="/signin">
    <input id="pw-vis" type="password" name="a" style="visibility:hidden">
    <input id="pw-op" type="password" name="b" style="opacity:0">
    <input id="pw-off" type="password" name="c" style="position:absolute;left:-9999px">
    <input id="pw-sr" type="password" name="d" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">
    <div style="height:0;overflow:hidden"><input id="pw-clip" type="password" name="e"></div>
    <input id="pw-ro" type="password" name="f" readonly>
    <input id="pw-ok" type="password" name="g">
  </form>`,
  '/form': `<title>Form</title><form method="post" action="/signup">
    <label>Name <input id="name" name="name"></label>
    <label>Email <input id="email" name="email" type="email"></label>
    <label>Password <input id="password" name="password" type="password"></label>
    <label>Country <select id="country" name="country"><option value="at">Austria</option><option value="de">Germany</option><option value="ua">Ukraine</option></select></label>
    <label><input id="terms" name="terms" type="checkbox"> I agree</label>
    <input id="news" name="news" type="checkbox" style="display:none"><label for="news" id="news-label">Newsletter</label>
    <label><input type="radio" name="plan" value="free" checked> Free</label><label><input id="pro" type="radio" name="plan" value="pro"> Pro</label>
    <textarea id="bio" name="bio"></textarea>
    <button id="submit">Sign up</button>
  </form>`,
  // A page that shows what is typed at once: in a dialog and on the console.
  '/echo': `<title>Echo</title><input id="pw" type="password" oninput="console.log('typed ' + this.value); alert('you typed ' + this.value)">`,
  '/print-title': `<title>Report ${TOKEN_VALUE}</title><h1>Titled</h1>`,
  '/print': `<title>Report</title><h1>Quarterly report</h1><a id="lnk" href="https://example.org/?k=${TOKEN_VALUE}">link</a><p>Public paragraph.</p><p>API token: <span id="tok">${TOKEN_VALUE}</span></p>
    <label>Password <input type="password" value="pw-in-page-123"></label>`,
};

async function startSite() {
  const posts = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST') {
        posts.push({ path: u.pathname, body: Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))) });
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<title>Done</title><p>posted</p>');
      }
      const page = PAGES[u.pathname];
      res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
      res.end(page || 'not found');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, posts, close: () => new Promise((r) => { srv.close(r); srv.closeAllConnections(); }) };
}

const audit = (svc) => { try { return fs.readFileSync(path.join(svc.dataDir, 'audit', 'secrets.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const putSecret = async (c, value) => {
  const x = JSON.parse((await c.call('secret_create', {})).text);
  const r = await fetch(x.put_url, { method: 'PUT', body: value });
  assert.equal(r.status, 201);
  return x.secret_id;
};

test('secret visibility: secret_fill and type secret_id refuse a hidden field before the store is asked or the secret taken', { timeout: 150_000 }, async (t) => {
  const site = await startSite();
  const storeDir = tmpDir();
  fs.mkdirSync(path.join(storeDir, 'tenants', 'alice'), { recursive: true });
  fs.writeFileSync(path.join(storeDir, 'tenants', 'alice', 'zoom'), `${STORE_SECRET}\n`, { mode: 0o600 });
  const doc = { stores: { files: { type: 'file', dir: storeDir } }, tenants: { alice: { recipes: {
    'two-step': { store: 'files', path: 'tenants/alice/zoom', origin: site.base, selector: '#password', submit: true, submit_to: [`${site.base}/signin`] },
  } } } };
  const svc = await startBosun({ BOSUN_SECRET_STORES: JSON.stringify(doc) });
  t.after(async () => { await svc.stop(); await site.close(); fs.rmSync(storeDir, { recursive: true, force: true }); });
  const c = await connect(svc);
  const s = await c.open();

  await t.test('secret_fill before Next: TARGET_NOT_VISIBLE, no store read, the audit line says so', async () => {
    await c.call('navigate', { session: s, url: `${site.base}/two-step` });
    await c.call('type', { session: s, selector: '#email', value: 'me@example.org' });
    const r = await c.call('secret_fill', { session: s, recipe: 'two-step' });
    assert.ok(r.isError && /not visible \(inside an element with display: none\)/.test(r.text) && /store was not asked/.test(r.text), r.text);
    const lines = audit(svc);
    assert.ok(!lines.some((l) => l.action === 'resolve'), JSON.stringify(lines));
    assert.deepEqual(lines.filter((l) => l.action === 'fill').map((l) => [l.status, l.code]), [['refused', 'TARGET_NOT_VISIBLE']]);
    assert.equal(site.posts.length, 0);
  });

  await t.test('after Next: the same recipe fills and submits', async () => {
    await c.call('click', { session: s, selector: '#next' });
    const r = await c.call('secret_fill', { session: s, recipe: 'two-step' });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(site.posts.at(-1), { path: '/signin', body: { email: 'me@example.org', password: STORE_SECRET } });
    assert.equal(audit(svc).filter((l) => l.action === 'resolve').length, 1);
  });

  await t.test('type secret_id into the hidden field: refused, the secret is not taken; after Next it is typed', async () => {
    await c.call('navigate', { session: s, url: `${site.base}/two-step` });
    const id = await putSecret(c, 'typed-two-step-1');
    const r = await c.call('type', { session: s, selector: '#password', secret_id: id });
    assert.ok(r.isError && /not visible \(inside an element with display: none\)/.test(r.text) && /not used/.test(r.text), r.text);
    await c.call('type', { session: s, selector: '#email', value: 'two@example.org' });
    await c.call('click', { session: s, selector: '#next' });
    const ok2 = await c.call('type', { session: s, selector: '#password', secret_id: id, submit: true });
    assert.equal(ok2.isError, false, ok2.text);
    assert.equal(site.posts.at(-1).body.password, 'typed-two-step-1');
  });

  await t.test('other ways of hiding a field, and a read-only one, are refused; a shown one takes it', async () => {
    await c.call('navigate', { session: s, url: `${site.base}/hidden-kinds` });
    const id = await putSecret(c, 'hidden-kinds-1');
    const expect = { '#pw-vis': /visibility: hidden/, '#pw-op': /opacity 0/, '#pw-off': /outside the page/, '#pw-sr': /too small|clipped/, '#pw-clip': /clipped/, '#pw-ro': /read-only/ };
    for (const [sel, why] of Object.entries(expect)) {
      const t0 = Date.now();
      const r = await c.call('type', { session: s, selector: sel, secret_id: id });
      assert.ok(r.isError && why.test(r.text) && /not used/.test(r.text), `${sel}: ${r.text}`);
      assert.ok(Date.now() - t0 < 6000, `${sel}: refused at once`);
    }
    const r = await c.call('type', { session: s, selector: '#pw-ok', secret_id: id });
    assert.equal(r.isError, false, r.text);
  });
});

test('a secret typed with secret_id is masked from the moment it is typed: a dialog and the console that echo it show [masked]', { timeout: 60_000 }, async (t) => {
  const site = await startSite();
  const svc = await startBosun();
  t.after(async () => { await svc.stop(); await site.close(); });
  const c = await connect(svc);
  const s = await c.open();
  await c.call('navigate', { session: s, url: `${site.base}/echo` });
  const id = await putSecret(c, 'echo-Secret-77');
  const r = await c.call('type', { session: s, selector: '#pw', secret_id: id });
  const all = [r.text];
  const h = await c.call('handle_dialog', { session: s, accept: true });
  all.push(h.text, (await c.call('console_messages', { session: s })).text, (await c.call('sessions')).text);
  for (const x of all) assert.ok(!x.includes('echo-Secret-77') && !x.includes('Secret-77'), x);
  assert.ok(all.join('\n').includes('[masked]'), all.join('\n'));
});

test('fill_form: text, select, checkbox, a styled checkbox, radio, textarea and a secret in one call; the first failure stops it', { timeout: 120_000 }, async (t) => {
  const site = await startSite();
  const svc = await startBosun();
  t.after(async () => { await svc.stop(); await site.close(); });
  const c = await connect(svc);
  const s = await c.open();
  await c.call('navigate', { session: s, url: `${site.base}/form` });

  await t.test('all kinds at once', async () => {
    const id = await putSecret(c, 'form-Secret-42');
    const r = await c.call('fill_form', { session: s, fields: [
      { role: 'textbox', name: 'Name', value: 'Ada' },
      { selector: '#email', value: 'ada@example.org' },
      { selector: '#password', secret_id: id },
      { selector: '#country', value: 'Ukraine' },
      { text: 'I agree', value: true },
      { selector: '#news', value: 'on' },
      { selector: '#pro', value: true },
      { selector: '#bio', value: 'line one\nline two' },
    ] });
    assert.equal(r.isError, false, r.text);
    const out = JSON.parse(r.result.content[0].text);
    assert.deepEqual(out.filled.map((f) => f.kind), ['text', 'text', 'secret', 'select', 'checkbox', 'checkbox', 'radio', 'text']);
    assert.deepEqual(out.filled[3].selected, ['ua']);
    assert.ok(!r.text.includes('form-Secret-42'));
    await c.call('click', { session: s, selector: '#submit' });
    assert.deepEqual(site.posts.at(-1), { path: '/signup', body: { name: 'Ada', email: 'ada@example.org', password: 'form-Secret-42', country: 'ua', terms: 'on', news: 'on', plan: 'pro', bio: 'line one\r\nline two' } });
  });

  await t.test('stops at the first failure and says which; earlier fields stay filled, later ones are not tried', async () => {
    await c.call('navigate', { session: s, url: `${site.base}/form` });
    const r = await c.call('fill_form', { session: s, timeoutMs: 1000, fields: [
      { selector: '#name', value: 'Bob' },
      { selector: '#nope', value: 'x' },
      { selector: '#email', value: 'never@example.org' },
    ] });
    assert.ok(r.isError && /field 1 \(selector #nope\) failed: nothing matches/.test(r.text) && /field 0 filled before it; field 2 was not tried/.test(r.text), r.text);
    const page = svc.manager.sessions.get(s).page;
    assert.equal(await page.inputValue('#name'), 'Bob');
    assert.equal(await page.inputValue('#email'), '');
  });

  await t.test('checks before the page is touched: a missing secret_id, value and secret_id together, the same secret twice', async () => {
    const page = svc.manager.sessions.get(s).page;
    await page.fill('#name', '');
    const bad = [
      [{ selector: '#name', value: 'x' }, { selector: '#password', secret_id: 'nope' }],
      [{ selector: '#name', value: 'x', secret_id: 'y' }],
      [{ selector: '#name' }],
      [{ value: 'x' }],
    ];
    for (const fields of bad) assert.ok((await c.call('fill_form', { session: s, fields })).isError, JSON.stringify(fields));
    const id = await putSecret(c, 'twice-twice');
    assert.match((await c.call('fill_form', { session: s, fields: [{ selector: '#password', secret_id: id }, { selector: '#password', secret_id: id }] })).text, /each secret_id once/);
    assert.equal(await page.inputValue('#name'), '');
    // The password rules of type: not into a text field without allow_non_password.
    const r = await c.call('fill_form', { session: s, fields: [{ selector: '#name', secret_id: id }] });
    assert.ok(r.isError && /allow_non_password/.test(r.text), r.text);
    assert.equal((await c.call('fill_form', { session: s, fields: [{ selector: '#name', secret_id: id, allow_non_password: true }] })).isError, false);
    assert.equal((await c.call('read', { session: s, mode: 'text' })).text.includes('twice-twice'), false);
  });

  await t.test('a radio cannot be unchecked; a button is not a field', async () => {
    assert.match((await c.call('fill_form', { session: s, fields: [{ selector: '#pro', value: false }] })).text, /checking another one/);
    assert.match((await c.call('fill_form', { session: s, fields: [{ selector: '#submit', value: 'x' }] })).text, /not a form field/);
  });
});

test('pdf_save: a PDF in the downloads (download_get), masked like a screenshot; inline for a token without downloads', { timeout: 120_000 }, async (t) => {
  const site = await startSite();
  const svc = await startBosun({ BROWSER_TOKEN_POLICIES: 'bob=ephemeral' });
  t.after(async () => { await svc.stop(); await site.close(); });
  const c = await connect(svc);
  const s = await c.open();
  await c.call('navigate', { session: s, url: `${site.base}/print` });

  if (ENGINE === 'camoufox') {
    const r = await c.call('pdf_save', { session: s });
    assert.ok(r.isError && /PDF_UNSUPPORTED_ENGINE|needs a Chromium engine/.test(r.text), r.text);
    return;
  }
  await t.test('kept: download_get gives the file; %PDF- header; the token and the password are not in its text', async () => {
    const r = await c.call('pdf_save', { session: s, filename: 'report' });
    assert.equal(r.isError, false, r.text);
    const info = JSON.parse(r.result.content[0].text);
    assert.equal(info.filename, 'report.pdf');
    assert.equal(info.mime, 'application/pdf');
    assert.equal(info.state, 'ready');
    assert.equal(info.allowed_by, 'pdf_save');
    const gr = await c.call('download_get', { download_id: info.download_id });
    assert.equal(gr.isError, false, gr.text);
    const g = gr.json();
    const buf = Buffer.from(await (await fetch(g.get_url)).arrayBuffer());
    assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
    assert.equal(buf.length, info.size);
    let text = null;
    try { const f = path.join(tmpDir(), 'r.pdf'); fs.writeFileSync(f, buf); text = execFileSync('pdftotext', [f, '-'], { encoding: 'utf8' }); } catch {}
    if (text !== null) {
      assert.match(text, /Quarterly report/);
      assert.ok(!text.includes(TOKEN_VALUE) && !text.includes('ghp_') && !text.includes('pw-in-page-123'), text);
    }
    // The page is as it was: the mask is gone again.
    const page = svc.manager.sessions.get(s).page;
    assert.equal(await page.locator('[data-bosun-pdf-style],[data-bosun-sensitive]').count(), 0);
    assert.equal(await page.locator('#tok').getAttribute('style'), null);
    assert.ok(!buf.toString('latin1').includes(TOKEN_VALUE), 'not in the title metadata or a link annotation');
    assert.equal(await page.locator('#lnk').getAttribute('href'), `https://example.org/?k=${TOKEN_VALUE}`);
    // A secret in the title: not in the PDF's metadata, and the page keeps its title.
    await c.call('navigate', { session: s, url: `${site.base}/print-title` });
    const tr = JSON.parse((await c.call('pdf_save', { session: s })).result.content[0].text);
    const tg = JSON.parse((await c.call('download_get', { download_id: tr.download_id })).result.content[0].text);
    const tbuf = Buffer.from(await (await fetch(tg.get_url)).arrayBuffer());
    assert.ok(!tbuf.toString('latin1').includes(TOKEN_VALUE) && !tbuf.toString('utf16le').includes(TOKEN_VALUE));
    assert.equal(await svc.manager.sessions.get(s).page.title(), `Report ${TOKEN_VALUE}`);
    await c.call('navigate', { session: s, url: `${site.base}/print` });
  });

  await t.test('an ephemeral token gets it in the result, nothing on disk', async () => {
    const b = await connect(svc, TOKEN_B);
    const sb = await b.open();
    await b.call('navigate', { session: sb, url: `${site.base}/print` });
    const r = await b.call('pdf_save', { session: sb });
    assert.equal(r.isError, false, r.text);
    const res = r.result.content.find((x) => x.type === 'resource');
    assert.equal(res.resource.mimeType, 'application/pdf');
    assert.equal(Buffer.from(res.resource.blob, 'base64').subarray(0, 5).toString(), '%PDF-');
    assert.ok(!fs.existsSync(path.join(svc.dataDir, 'downloads', 'bob')));
  });
});
