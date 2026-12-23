// The Zoom chat being opened for a post (users on 0.29/0.30: messages were read, posting failed with "no chat button in
// the Zoom toolbar" and "the Zoom chat panel did not open"): the labels of the chat button, and openChat's decisions on
// small pages, one per cause: a toolbar faded out, Chat under "More", a panel already open (never toggled shut) whose
// message box is not one of the known ones, no message box at all; what the error says; then the same in a meeting.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startBosun, connect, until } from './helpers.mjs';
import { startFakeZoom } from './fakezoom.mjs';
import { fakeAudio } from './fakemeet.mjs';
import { zoom, parseZoomUrl, zoomWebClientUrl, _test as Z } from '../src/meetings/platforms/zoom.mjs';

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser.close(); });

test('Zoom chat button labels: open, close and plain, with a shortcut or a count; nothing a participant is named', () => {
  const { chat, chatOpen, chatClose, more } = Z.LABEL;
  for (const l of ['open the chat panel', 'open the chat pane', 'Open chat panel', 'open chat', 'Show chat', 'open the chat panel, Alt+H', 'open the chat panel,[2]', 'open the chat panel, 2 unread messages', 'Chat öffnen', 'відкрити чат', 'открыть чат']) {
    assert.match(l, chatOpen, l); assert.match(l, chat, l); assert.doesNotMatch(l, chatClose, l);
  }
  for (const l of ['Chat', 'chat (alt+h)', 'Chat (⌥+H)', 'Chat 3', 'Chat (99+)', 'Чат']) {
    assert.match(l, chat, l); assert.doesNotMatch(l, chatOpen, l); assert.doesNotMatch(l, chatClose, l);
  }
  for (const l of ['close the chat panel', 'Close chat', 'hide chat panel', 'close the chat panel, Alt+H', 'Chat schließen', 'закрити чат', 'закрыть чат']) {
    assert.match(l, chatClose, l); assert.doesNotMatch(l, chat, l);
  }
  for (const l of ['Chat Settings', 'Chat with Guest Two', 'Chat Noir', 'Open chat dialog', 'Meeting chat history']) {
    assert.doesNotMatch(l, chat, l); assert.doesNotMatch(l, chatClose, l);
  }
  for (const l of ['More', 'More meeting control', 'More meeting controls', 'Mehr']) assert.match(l, more, l);
  for (const l of ['More audio controls', 'More video controls', 'More options for Guest Two']) assert.doesNotMatch(l, more, l);
});

test('Zoom toolbar labels in errors keep only words of the interface: no names, no long numbers', () => {
  assert.equal(Z.uiLabel('open the chat panel, 2 unread messages'), 'open the chat panel, 2 unread messages');
  assert.equal(Z.uiLabel('Chat with Alex Example'), 'Chat with …');
  assert.equal(Z.uiLabel("Zoë O'Neil-Smith's screen 81234567890"), '… screen …');
  assert.equal(Z.uiLabel('Олена Приклад'), '…');
  assert.equal(Z.uiLabel('Chat (Alt+H)'), 'Chat (Alt+H)');
  assert.doesNotMatch(Z.uiLabel('Alex J'), /J/);
});

const BOX = '<div id="box" class="tiptap" contenteditable="true" aria-label="Type message here ...">';
const PANEL = (inner, hidden = '') => `<aside id="panel" class="chat-container" style="width:300px;height:400px" ${hidden}>${inner}</aside>`;
const MESSAGE = '<div class="chat-item-container"><div class="chat-item__sender">Alex Example</div><div class="new-chat-message__container">the secret plan</div></div>';
// A page with a chat toggle (its clicks counted) and whatever else; script runs after it.
async function on(html, fn, script = '') {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  try {
    await page.setContent(`<!doctype html><style>[hidden]{display:none!important} footer{position:fixed;bottom:0;left:0;height:50px}</style>${html}
<script>window.clicks = 0; const $ = (x) => document.getElementById(x); const toggle = () => { clicks++; $('panel').hidden = !$('panel').hidden; };
if ($('chat')) $('chat').onclick = toggle; ${script}</script>`);
    return await fn(page, () => page.evaluate(() => window.clicks), () => page.locator('#panel').isVisible());
  } finally { await page.close(); }
}
const failure = (p) => p.then(() => assert.fail('expected an error'), (e) => { assert.equal(e.code, 'chat-unavailable'); assert.ok(e.message.length <= 500, `${e.message.length}: ${e.message}`); return e.message; });

for (const [how, off, back] of [['taken out of view', "f.style.visibility = 'hidden'", "f.style.visibility = ''"],
  ['transparent, clicks going through', "f.style.opacity = '0'; f.style.pointerEvents = 'none'", "f.style.opacity = ''; f.style.pointerEvents = ''"]]) {
  test(`Zoom openChat: a toolbar faded out (${how}) is brought back, the chat opened with one click`, async () => {
    // A message's preview over the call is no open panel.
    await on(`${MESSAGE}<footer><button id="chat" aria-label="open the chat panel">Chat</button></footer>${PANEL(BOX, 'hidden')}`, async (page, clicks, open) => {
      await zoom.openChat(page);
      assert.deepEqual([await clicks(), await open()], [1, true]);
    }, `const f = document.querySelector('footer'); ${off}; document.addEventListener('mousemove', () => { ${back}; });`);
  });
}

test('Zoom openChat: Chat under "More"; the "More" of a message or a video tile is not the toolbar\'s', async () => {
  await on(`<div class="video-avatar__avatar-footer"><button onclick="window.wrong = 1">More</button></div><footer><button id="chat" hidden>Chat</button><button id="more" aria-label="More meeting control">More</button>
<div role="menu" id="menu" hidden><div role="menuitem">Chat Settings</div><div role="menuitem" id="item">Chat</div></div></footer>${PANEL(`${MESSAGE}<button onclick="window.wrong = 1">More</button>${BOX}`, 'hidden')}`, async (page, clicks, open) => {
    await zoom.openChat(page);
    assert.deepEqual([await clicks(), await open(), await page.evaluate(() => window.wrong)], [1, true, undefined]);
  }, "$('more').onclick = () => { $('menu').hidden = !$('menu').hidden; }; $('item').onclick = () => { $('menu').hidden = true; toggle(); };");
});

for (const [what, field] of [['a bare contenteditable', '<div id="box" contenteditable="true"></div>'], ['a textarea', '<textarea id="box" placeholder="Write here"></textarea>'],
  ['role=textbox', '<div id="box" role="textbox" contenteditable="plaintext-only" aria-label="Compose"></div>']]) {
  test(`Zoom openChat: a panel already open with an unknown message box (${what}) is used as it is, not toggled`, async () => {
    for (const label of ['close the chat panel', 'Chat', 'open the chat panel']) { // the last: a label that never changes
      await on(`<footer><button id="chat" aria-label="${label}">Chat</button></footer>${PANEL(`<textarea aria-label="Search messages"></textarea>${MESSAGE}${field}`)}`, async (page, clicks) => {
        await zoom.openChat(page);
        assert.equal(await clicks(), 0, label);
        await zoom.sendChat(page, 'hello');
        assert.equal(await clicks(), 0, label);
      }, `$('box').onkeydown = (e) => { if (e.key !== 'Enter') return; e.preventDefault(); const b = $('box'), t = b.value ?? b.innerText;
$('panel').insertAdjacentHTML('beforeend', '<div class="chat-item-container"><div class="chat-item__sender">Me</div><div class="new-chat-message__container">' + t + '</div></div>');
if ('value' in b) b.value = ''; else b.textContent = ''; };`);
    }
  });
}

test('Zoom openChat: open panel without a message box: not toggled; the error says so, with no names and no message text', async () => {
  await on(`<footer><button id="chat" aria-label="Chat">Chat</button><button>Participants</button><button>Alex Example</button></footer>
${PANEL(`${MESSAGE}<div role="textbox" aria-disabled="true" aria-label="Alex Example, secret"></div>`)}`, async (page, clicks) => {
    const e = await failure(zoom.openChat(page));
    assert.equal(await clicks(), 0);
    assert.match(e, /^the Zoom chat panel is open but has no message box .*\[chat panel shown, 1 messages, fields: div read-only hidden; toolbar: "Chat", "Participants", "…"\]$/);
    assert.doesNotMatch(e, /Alex|Example|secret/);
  });
});

test('Zoom openChat: an empty chat frame kept in the page, with the toggle saying "open", is no open panel', async () => {
  await on(`<footer><button id="chat" aria-label="open the chat panel">Chat</button></footer><div class="chat-container" style="width:300px;height:400px"></div>${PANEL(BOX, 'hidden')}`, async (page, clicks, open) => {
    await zoom.openChat(page);
    assert.deepEqual([await clicks(), await open()], [1, true]);
  });
});

test('Zoom openChat: a click that opens nothing is made once; no chat button anywhere is said within 6 s', async () => {
  await on('<footer><button id="chat" aria-label="Chat">Chat</button></footer><aside id="panel" hidden></aside>', async (page, clicks) => {
    assert.match(await failure(zoom.openChat(page)), /^the Zoom chat panel did not open \[chat panel not shown, 0 messages, fields: none; toolbar: "Chat"\]$/);
    assert.equal(await clicks(), 1);
  }, "$('chat').onclick = () => { clicks++; };");
  await on('<footer><button hidden aria-label="Chat Settings"></button><button id="more">More</button><button>Leave</button><div role="menu" id="menu" hidden><div role="menuitem">Apps</div></div></footer>', async (page) => {
    const t0 = Date.now();
    assert.match(await failure(zoom.openChat(page)), /^no chat button in the Zoom toolbar or under "More" .*toolbar \(1 hidden\): "Chat Settings \(hidden\)", "More", "Leave"\]$/);
    assert.ok(Date.now() - t0 < 6000, `${Date.now() - t0} ms`);
    assert.equal(await page.locator('#menu').isVisible(), false, 'the menu is closed again');
  }, "$('more').onclick = () => { $('menu').hidden = false; }; document.onkeydown = (e) => { if (e.key === 'Escape') $('menu').hidden = true; };");
});

// In a meeting, against the stand-in.
async function inMeeting(opts, fn) {
  const fake = await startFakeZoom();
  const platform = { ...zoom, accountUrl: `${fake.base}/profile`, joinUrl: (u) => zoomWebClientUrl(u).replace('https://app.zoom.us', fake.base), origins: () => [fake.base] };
  const svc = await startBosun({ KEEPALIVE: '0' }, { meetings: { audio: fakeAudio(), platformFor: (u) => (parseZoomUrl(u) ? platform : null), pollMs: 200 } });
  const c = await connect(svc);
  try {
    const { id: zid, url } = fake.newRoom({ open: true, ...opts });
    const id = (await c.call('meeting_join', { url })).json().meeting_id;
    const status = async () => (await c.call('meeting_status', { meeting_id: id })).json();
    await until(async () => (await status()).state === 'recording', 60_000);
    await fn({ c, id, status, room: fake.room(zid), fake, zid });
  } finally { await c.close(); await svc.stop(); await fake.close(); }
}

for (const chatUi of ['more', 'openBare']) {
  test(`Zoom meeting, chat ${chatUi === 'more' ? 'under "More"' : 'open already, its message box unknown'}: announced to everyone, meeting_chat_send works, toggled at most once`, async () => {
    await inMeeting({ chatUi, autoHideMs: 1000 }, async ({ c, id, status, room }) => {
      const s = await status();
      assert.deepEqual([s.announce.sent_to, s.chat_error], ['everyone', undefined]);
      const r = await c.call('meeting_chat_send', { meeting_id: id, text: 'Notes follow.' });
      assert.equal(r.isError, false, r.text);
      assert.equal(room.chat.at(-1).text, 'Notes follow.');
      assert.deepEqual(room.chatToggles || [], chatUi === 'more' ? [true] : []);
    });
  });
}

test('Zoom chat: a message box that takes no text is chat-unavailable, with what the page showed', async () => {
  await on(`<footer><button id="chat" aria-label="close the chat panel">Chat</button></footer>${PANEL('<textarea class="chat-box__chat-textarea" disabled></textarea>')}`, async (page) => {
    assert.match(await failure(zoom.sendChat(page, 'hello')), /^the Zoom chat box takes no text \[chat panel shown, 0 messages, fields: textarea read-only; toolbar: "close the chat panel"\]$/);
  });
});

test('Zoom meeting, chat without a message box: opened once and left open, messages read; chat_error says what is missing', async () => {
  await inMeeting({ chatUi: 'noBox' }, async ({ c, id, status, room, fake, zid }) => {
    let s = await status();
    assert.deepEqual([s.announce.sent_to, s.announce.reason], ['failed', 'chat-unavailable']);
    const said = /^the Zoom chat panel is open but has no message box .*\[chat panel shown, \d messages, fields: none; toolbar.*: "close the chat panel", /;
    assert.match(s.chat_error, said);
    fake.say(zid, 'Guest Two', 'can you hear me?');
    await until(async () => (await status()).chat_messages === 1, 10_000);
    const r = await c.call('meeting_chat_send', { meeting_id: id, text: 'Yes.' });
    assert.equal(r.isError, true);
    s = await status();
    assert.match(s.chat_error, said);
    assert.match(s.chat_error, /, 1 messages,/, 'chat_error is that of the last send');
    assert.doesNotMatch(s.chat_error, /Guest|hear me/);
    assert.deepEqual(room.chatToggles, [true]);
  });
});
