// A local stand-in for Google Meet with the labels and markers platforms/meet.mjs relies on: a lobby (mic and camera
// toggles, guest name, "Ask to join"), the waiting room, admission or denial, an in-call toolbar, participant tiles, a
// chat panel, the end of the call and removal. The test plays host through the returned object (admit, deny, say,
// end, ...). With tone: true the admitted page plays a 440 Hz tone (audio pipeline test). In the call: a microphone
// button (as the lobby left it) and "Raise hand"; the page listens to its microphone (getUserMedia -> analyser) and
// reports to the server when it hears something while unmuted (heard), and plays a fixture file (test/fixtures/<name>.wav)
// as the meeting's audio when the test says so (play).
import http from 'http';
import { PassThrough } from 'stream';
import { wavSeconds } from '../src/meetings/speech.mjs';
import fs from 'fs';
import path from 'path';

// UI texts per language. de mirrors what a German-locale server saw on real Meet: "Wie heißen Sie?", placeholder
// "Ihr Name", "Teilnahme erbitten", no devices ("Kamera nicht gefunden").
const UI = {
  en: { ready: 'Ready to join?', name: 'Your name', ask: 'Ask to join', joinNow: 'Join now', micOff: 'Turn off microphone', micOn: 'Turn on microphone',
    camOff: 'Turn off camera', camOn: 'Turn on camera', noCam: 'Camera not found', noMic: 'Microphone not found', waiting: 'Asking to be let in…',
    cantJoin: 'You can’t join this video call', home: 'Return to home screen', safe: 'Your meeting is safe', denied: 'Someone in the call denied your request to join',
    chat: 'Chat with everyone', send: 'Send a message', leave: 'Leave call', ended: 'The call has ended', removed: 'You’ve been removed from the meeting', left: 'You left the meeting' },
  de: { ready: 'Wie heißen Sie?', name: 'Ihr Name', ask: 'Teilnahme erbitten', joinNow: 'Jetzt teilnehmen', micOff: 'Mikrofon deaktivieren', micOn: 'Mikrofon aktivieren',
    camOff: 'Kamera deaktivieren', camOn: 'Kamera aktivieren', noCam: 'Kamera nicht gefunden', noMic: 'Mikrofon nicht gefunden', waiting: 'Teilnahme wird angefragt…',
    cantJoin: 'Sie können nicht an diesem Videoanruf teilnehmen.', home: 'Zurück zum Startbildschirm', safe: 'Ihre Besprechung ist sicher', denied: 'Jemand im Anruf hat Ihre Anfrage abgelehnt',
    chat: 'Chat mit allen', send: 'Nachricht senden', leave: 'Anruf verlassen', ended: 'Der Anruf wurde beendet', removed: 'Sie wurden aus dem Meeting entfernt', left: 'Sie haben das Meeting verlassen' },
};
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

// opts: lang (en|de), toggles ('ok' | 'none': no mic/camera buttons | 'stuck': the mic button does nothing |
// 'nodevices': no buttons, Meet says no camera/microphone found | 'disabledOn': the mic shows "turn off" but is
// disabled | 'staleBanner': "Microphone not found" while a stuck mic control still shows it on), signedIn (no name
// field, "Join now"), bareName (a name field without label or placeholder, under "What's your name?"), searchBox (an
// unrelated text box in the lobby), bigChallenge (the refusal page shows a visible challenge frame). Signed in, as seen
// on real Meet: account (the account's address and "Switch account" shown), dialog (a modal "Do you want people to
// hear you in the meeting?" over the lobby, so a click on the join button is intercepted until it is closed),
// readyMs (the join button is disabled, "Getting ready...", that long), elsewhere (the account is in the call on
// another device: "Switch here", and "Join here too" under "Other ways to join").
// As live Meet showed it on 2026-10-23 (meet.google.com/<code> redirected to /meet/<code>, set meetPath): live (the
// "Microphone not found" popover with Close, the "Camera not found" alert, device pickers "Microphone: Mic not found",
// "Ask to use Companion mode", the Gemini footer, reCAPTCHA's invisible badge and its parked challenge frame);
// joinName 'without' (the join button's accessible name is "Ask to join without microphone & camera", its text "Ask
// to join") or 'devices' (plain "Ask to join" while the microphone or camera is on, "… without microphone & camera"
// once both are off). liveChat: chat bubbles as live Meet rendered them (2026-10-23): "10:07 AM: <text>" with the pin
// control's tooltip, icon names and label inside the message element; Bosun's own messages carry no sender at all,
// others' sit under a plain header line with the name.
// liveChat 'twice': each of Bosun's own messages is rendered twice, as sent and again under a new id once confirmed
// (live Meet, 2026-10-23 11:14: the second copy came through as a chat event from "someone"). chatOff: the host
// turned chat off for participants (the message box is shown, disabled).
// The chat button is a toggle (aria-pressed), as on live Meet (2026-11-02): a second click closes the panel; Ctrl+Alt+C
// toggles it too. chatUi varies the panel: 'frame' (the box and the messages sit in an iframe, as an embedded chat
// would), 'blocked' (the panel says only hosts can send messages, "Let participants send messages" off, no box),
// 'lost' (Enter empties the box but nothing is posted), 'enterNewline' (Enter adds a line break; only the send button
// sends), 'hiddenToolbar' (the toolbar is invisible until the mouse moves), 'noButton' (no chat button: only Ctrl+Alt+C),
// 'slowClear' (Enter posts at once, but the box empties only 3.5 s later). Links in messages are rendered as <a>.
// selfName: the name on our own tile (default "self"; a signed-in account shows its name there). selfMark 'controls':
// our tile is told by its "Backgrounds and effects" button, not data-self-name (live Meet, 2026-11-02).
// chatReadyMs: clicks on the chat button in the first that many ms of the call do nothing (Meet still settling).
// direct: a host lands in the call on load. shareDialog covers the call controls; cameraProblem replaces the toggle.
// micProblem: the microphone toggle is "Microphone problem. Show more info" in the lobby and the call (Meet in a container
// without a usable audio input, with no "not found" text), and clicking it does nothing.
function app({ title = '', lang = 'en', toggles = 'ok', signedIn = false, bareName = false, searchBox = false, bigChallenge = false, account = false, dialog = false, readyMs = 0, elsewhere = false, live = false, joinName = null, liveChat = false, chatOff = false, chatUi = null, chatReadyMs = 0, selfName = 'self', selfMark = null, direct = false, shareDialog = false, cameraProblem = false, micProblem = false }) {
  const L = UI[lang];
  const de = lang === 'de';
  const joinButtons = elsewhere
    ? `<button id="switch">${de ? 'Hierher wechseln' : 'Switch here'}</button><button id="other" aria-haspopup="menu">${de ? 'Weitere Möglichkeiten zur Teilnahme' : 'Other ways to join'}</button>
       <div role="menu" id="menu" hidden><div role="menuitem" id="too" tabindex="0">${de ? 'Auch hier teilnehmen' : 'Join here too'}</div><div role="menuitem" tabindex="0">${de ? 'Präsentieren' : 'Present'}</div></div>`
    : `<button id="ask"${readyMs ? ' disabled' : ''}${joinName === 'without' ? ` aria-label="${esc(L.ask)} without microphone &amp; camera"` : ''}><span>${esc(joinName ? L.ask : signedIn ? L.joinNow : L.ask)}</span></button>
       <button id="other">${de ? 'Weitere Möglichkeiten zur Teilnahme' : 'Other ways to join'}</button>`;
  const frame = bigChallenge ? '<iframe src="/recaptcha/api2/anchor?k=x" title="reCAPTCHA" width="300" height="300"></iframe>' : '<iframe src="/recaptcha/api2/anchor?k=x" title="reCAPTCHA" width="10" height="10"></iframe>';
  const nameField = signedIn ? '' : bareName ? '<input type="text">' : `<input type="text" placeholder="${esc(L.name)}"${lang === 'en' ? ` aria-label="${esc(L.name)}"` : ''}>`;
  return `<!doctype html><meta charset="utf-8"><title>Meet</title>
<style>[hidden]{display:none!important} .tile{display:inline-block;width:80px;height:60px;background:#333;margin:4px}</style>
<div id="lobby"${direct ? ' hidden' : ''}><h1>${esc(bareName ? "What's your name?" : L.ready)}</h1>
  <button id="mic" aria-label="${micProblem ? 'Microphone problem. Show more info' : esc(L.micOff)}"${toggles === 'disabledOn' ? ' disabled' : ''}>mic</button><button id="cam" aria-label="${esc(L.camOff)}">cam</button>
  ${toggles === 'nodevices' ? `<p>${esc(L.noCam)}</p><p>${esc(L.noMic)}</p>` : toggles === 'staleBanner' ? `<p>${esc(L.noMic)}</p>` : ''}
  ${searchBox ? '<input type="text" id="search" aria-label="Search">' : ''}
  ${nameField}${joinButtons}
  ${readyMs ? `<p id="ready">${de ? 'Wird vorbereitet…' : 'Getting ready...'}</p>` : ''}
  ${account ? '<div id="acct"><span>glassy@smartie.team</span> <a href="#">Switch account</a></div>' : signedIn ? '' : '<a href="#" id="signin">Sign in</a>'}</div>
${dialog ? `<div id="dlg" role="dialog" aria-modal="true" style="position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:10"><div style="background:#fff;margin:80px auto;width:360px;padding:16px">
  <h2>${de ? 'Möchten Sie, dass andere Sie in der Besprechung hören?' : 'Do you want people to hear you in the meeting?'}</h2>
  <button id="dlgOk">${de ? 'Ohne Mikrofon und Kamera fortfahren' : 'Continue without microphone and camera'}</button></div></div>` : ''}
${live ? `<div role="alert"><h2><span aria-hidden="true">error</span>${esc(L.noCam)}</h2><div>Make sure your camera is plugged in</div></div>
<button aria-label="Microphone: Mic not found"><span aria-hidden="true">Mic not found</span></button><button aria-label="Speaker: Speaker not found"><span aria-hidden="true">Speaker not found</span></button><button aria-label="Camera: Camera not found"><span aria-hidden="true">Camera not found</span></button>
<button aria-label="Ask to use Companion mode">meeting_room</button><button aria-label="Ask to present">present_to_all</button>
<div role="dialog" id="micPop" style="position:fixed;top:40px;left:20px;z-index:5;background:#fff;padding:8px"><button aria-label="Close" id="micPopClose">close</button><h2>Microphone not found</h2><div>Make sure your microphone is plugged in</div></div>
<footer role="contentinfo"><p>Gemini in Meetings: Gemini will analyze your conversation via temporary access to meeting content. The meeting host can turn it off. <a href="#">Learn more about Gemini in Meetings.</a></p></footer>
<div aria-live="polite">Your camera is off. Your microphone is on.</div>
<div class="grecaptcha-badge" style="position:fixed;bottom:14px;right:0;width:256px;height:60px"><iframe src="/recaptcha/api2/anchor?ar=1&amp;k=x&amp;size=invisible" title="reCAPTCHA" width="256" height="60"></iframe></div>
<div style="visibility:hidden;position:absolute;top:-10000px"><iframe src="/recaptcha/api2/bframe?k=x" title="recaptcha challenge expires in two minutes" width="400" height="580"></iframe></div>` : ''}
<div id="waiting" hidden><p>${esc(L.waiting)}</p></div>
<div id="denied" hidden><h1>${esc(L.cantJoin)}</h1><p>${esc(L.denied)}</p></div>
<div id="refused" hidden><h1>${esc(L.cantJoin)}</h1><button>${esc(L.home)}</button><p>${esc(L.safe)}</p>${frame}</div>
<div id="pending" hidden></div>
<div id="call"${direct ? '' : ' hidden'}${shareDialog ? ' inert aria-hidden="true"' : ''}><div id="topic">${esc(title || '')}</div><div id="tiles"></div><div id="captions" class="caption-text"></div>
  <div role="toolbar" id="toolbar"${chatUi === 'hiddenToolbar' ? ' style="visibility:hidden"' : ''}><button id="callMic">mic</button><button id="hand" aria-label="Raise hand (ctrl + alt + h)">hand</button>${chatUi === 'noButton' ? '' : `<button id="chatBtn" aria-label="${esc(L.chat)}" aria-pressed="false">chat</button>`}<button aria-label="${esc(L.leave)}">leave</button></div>
  ${direct ? `<button id="callCam" aria-label="${cameraProblem ? 'Camera problem. Show more info' : esc(L.camOff)}">videocam</button>` : ''}
  <aside id="panel" hidden><h2>In-call messages</h2>${chatUi === 'blocked'
    ? '<div role="switch" aria-label="Let participants send messages" aria-checked="false" aria-disabled="true"></div><p>Only hosts can send messages</p>'
    : chatUi === 'frame' ? '<iframe id="chatFrame" title="Chat" style="width:320px;height:240px"></iframe>'
    : `<div role="list" id="msgs"></div><textarea aria-label="${esc(L.send)}"${chatOff ? ' disabled' : ''}></textarea><button id="sendBtn" aria-label="${esc(L.send)}">send</button>`}</aside></div>
${shareDialog ? `<dialog id="share" aria-labelledby="shareTitle"><h2 id="shareTitle">Your meeting’s ready</h2><button>Copy joining info</button><button id="shareClose" aria-label="Close dialog">close</button></dialog>` : ''}
<div id="over" hidden><h1 id="overText"></h1></div>
<script>
const L = ${JSON.stringify(L)}, TOGGLES = ${JSON.stringify(toggles)};
const code = location.pathname.split('/').pop(), $ = (id) => document.getElementById(id);
if (${live ? 'true' : 'false'}) { document.title = 'Meet - ' + code; $('micPopClose').onclick = () => $('micPop').remove(); }
// joinName 'devices': the join button is named after the devices it would join without.
const JOIN_NAME = ${JSON.stringify(joinName)}, LIVE_CHAT = ${liveChat ? 'true' : 'false'}, TWICE = ${liveChat === 'twice' ? 'true' : 'false'};
const nameJoin = () => { if (JOIN_NAME === 'devices' && $('ask')) { if (!mic && !cam) $('ask').setAttribute('aria-label', L.ask + ' without microphone & camera'); else $('ask').removeAttribute('aria-label'); } };
const post = (p, b) => fetch('/api/' + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, ...b }) });
let mic = true, cam = true, shown = new Set(), toned = false;
if ($('share')) {
  $('share').showModal();
  $('shareClose').onclick = () => {
    $('share').remove();
    $('call').inert = false;
    $('call').removeAttribute('aria-hidden');
    post('media', { shareClosed: true });
  };
}
$('mic').onclick = () => { mic = !mic; $('mic').setAttribute('aria-label', mic ? L.micOff : L.micOn); nameJoin(); };
$('cam').onclick = () => { cam = !cam; $('cam').setAttribute('aria-label', cam ? L.camOff : L.camOn); nameJoin(); };
if (TOGGLES === 'none' || TOGGLES === 'nodevices') { $('mic').hidden = $('cam').hidden = true; }
if (TOGGLES === 'nodevices') { mic = cam = false; }
if (TOGGLES === 'stuck' || TOGGLES === 'staleBanner') $('mic').onclick = null;
const MIC_PROBLEM = ${micProblem ? 'true' : 'false'};
if (MIC_PROBLEM) { mic = false; $('mic').onclick = null; }
const ask = (via) => () => { const f = document.querySelector('#lobby input:not(#search)'), q = $('search'); post('ask', { name: f ? f.value : null, mic, cam, via, ...(q ? { search: q.value } : {}) }); };
if ($('ask')) $('ask').onclick = ask('ask');
if ($('switch')) { $('switch').onclick = ask('switch'); $('too').onclick = ask('too'); $('other').onclick = () => { $('menu').hidden = !$('menu').hidden; }; }
if ($('dlgOk')) $('dlgOk').onclick = () => $('dlg').remove();
if (${readyMs}) setTimeout(() => { $('ask').disabled = false; $('ready')?.remove(); }, ${readyMs});
const SELF_NAME = ${JSON.stringify(selfName)}, SELF_MARK = ${JSON.stringify(selfMark)};
const CHAT_UI = ${JSON.stringify(chatUi)}, CHAT_READY_MS = ${Number(chatReadyMs) || 0};
let inCallAt = 0;
const toggleChat = () => { const open = $('panel').hidden; $('panel').hidden = !open; $('chatBtn')?.setAttribute('aria-pressed', String(open)); if (open && CHAT_UI === 'frame' && !$('chatFrame').src) $('chatFrame').src = '/chatframe?code=' + code; };
if ($('chatBtn')) $('chatBtn').onclick = () => { if (!inCallAt || Date.now() < inCallAt + CHAT_READY_MS) return; toggleChat(); };
document.addEventListener('keydown', (e) => { if (e.ctrlKey && e.altKey && e.code === 'KeyC' && inCallAt && Date.now() >= inCallAt + CHAT_READY_MS) toggleChat(); });
let toolbarTimer = null;
if (CHAT_UI === 'hiddenToolbar') document.addEventListener('mousemove', () => { $('toolbar').style.visibility = 'visible'; clearTimeout(toolbarTimer); toolbarTimer = setTimeout(() => { $('toolbar').style.visibility = 'hidden'; }, 3000); });
document.querySelector('[aria-label="' + L.leave + '"]').onclick = () => post('leave', {});
// In the call: the microphone as the lobby left it, a hand to raise (also Ctrl+Alt+H), and an ear on the microphone.
let callMic = null, hand = false, played = 0, ear = null;
const micLabel = () => $('callMic').setAttribute('aria-label', MIC_PROBLEM ? 'Microphone problem. Show more info' : (callMic ? L.micOff : L.micOn) + ' (ctrl + d)');
// micStuckOn (room option, read from the state): the call's microphone won't turn off again.
let micStuckOn = false;
$('callMic').onclick = () => { if ((callMic && micStuckOn) || MIC_PROBLEM) return; callMic = !callMic; micLabel(); post('media', { mic: callMic }); };
if ($('callCam') && !${cameraProblem}) $('callCam').onclick = () => {
  cam = !cam;
  $('callCam').setAttribute('aria-label', cam ? L.camOff : L.camOn);
  post('media', { cam });
};
const toggleHand = () => { hand = !hand; $('hand').setAttribute('aria-label', (hand ? 'Lower hand' : 'Raise hand') + ' (ctrl + alt + h)'); post('media', { hand }); };
$('hand').onclick = toggleHand;
document.addEventListener('keydown', (e) => { if (e.ctrlKey && e.altKey && e.code === 'KeyH') toggleHand(); });
async function listen() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  const c = new AudioContext(), an = c.createAnalyser();
  an.fftSize = 1024;
  c.createMediaStreamSource(stream).connect(an);
  const buf = new Float32Array(an.fftSize);
  let last = 0;
  setInterval(() => {
    an.getFloatTimeDomainData(buf);
    let sum = 0; for (const x of buf) sum += x * x;
    const rms = Math.sqrt(sum / buf.length);
    if (callMic && rms > 0.01 && Date.now() - last > 100) { last = Date.now(); post('heard', { rms, at: Date.now() }); }
  }, 10);
}
const box = document.querySelector('#panel textarea');
const send = () => { const t = box.value.trim(); box.value = ''; if (t) post('chat', { text: t }); };
if (box) box.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || CHAT_UI === 'enterNewline') return;
  e.preventDefault();
  if (CHAT_UI === 'lost') { box.value = ''; return; }
  if (CHAT_UI === 'slowClear') { const t = box.value.trim(); if (t) post('chat', { text: t }); setTimeout(() => { box.value = ''; }, 3500); return; }
  send();
});
if ($('sendBtn')) $('sendBtn').onclick = send;
async function poll() {
  const s = await (await fetch('/api/state?code=' + code)).json();
  for (const id of ['lobby', 'waiting', 'denied', 'refused', 'pending', 'call', 'over']) $(id).hidden = s.view !== id;
  if (s.view === 'over') $('overText').textContent = L[s.over];
  if (s.view === 'call') {
    inCallAt ||= Date.now();
    $('captions').textContent = s.caption || '';
    const want = s.participants.join();
    if (!$('share') && $('tiles').dataset.p !== want) {
      $('tiles').dataset.p = want;
      $('tiles').replaceChildren(...s.participants.map((p) => {
        const t = document.createElement('div'); t.className = 'tile'; t.dataset.participantId = p;
        const n = document.createElement('span'); n.className = 'notranslate'; n.textContent = p === 'self' ? SELF_NAME : p;
        const ind = document.createElement('div'); ind.className = 'ind';
        // SELF_MARK 'controls': no data-self-name (live Meet, 2026-11-02); our tile has "Backgrounds and effects".
        if (p === 'self') { if (SELF_MARK === 'controls') { const b = document.createElement('button'); b.setAttribute('aria-label', 'Backgrounds and effects'); b.textContent = 'visual_effects'; t.append(b); } else { t.dataset.selfName = 'You'; ind.dataset.selfName = 'You'; } }
        t.append(n, ind);
        return t;
      }));
    }
    // speaking: the tile of whoever speaks gets Meet's speaking-animation class (selfSpeaking: ours lights up too).
    for (const t of document.querySelectorAll('#tiles [data-participant-id]')) t.querySelector('.ind').className = 'ind' + (s.speaking === t.dataset.participantId || (s.selfSpeaking && t.dataset.participantId === 'self') ? ' Oaajhc' : '');
    for (const m of CHAT_UI === 'frame' || CHAT_UI === 'blocked' ? [] : s.chat) {
      if (shown.has(m.id)) { const d = document.querySelector('[data-message-id="' + m.id + '"]'); if (!LIVE_CHAT && d.textContent !== m.text) d.textContent = m.text; continue; }
      shown.add(m.id);
      const g = document.createElement('div');
      const d = document.createElement('div');
      d.dataset.messageId = m.id;
      if (LIVE_CHAT) {
        if (!m.self) { const h = document.createElement('div'); h.textContent = m.sender + ' 10:07 AM'; g.append(h); }
        const t = document.createElement('div'); t.textContent = '10:07 AM: ' + m.text;
        const tip = document.createElement('div'); tip.setAttribute('role', 'tooltip'); tip.textContent = 'Hover over a message to pin it';
        const icon = document.createElement('div'); icon.setAttribute('aria-hidden', 'true'); icon.textContent = 'keep';
        const pin = document.createElement('button'); pin.innerHTML = '<div aria-hidden="true">keep</div><div>Pin message</div>';
        d.append(t, tip, icon, pin);
        if (m.self && TWICE) { const d2 = d.cloneNode(true); d2.dataset.messageId = m.id + '-confirmed'; g.append(d2); }
      } else {
        g.dataset.senderName = m.self ? 'You' : m.sender;
        // may be empty at first and filled in by a later poll (lateMs); links inline, as Meet renders them
        m.text.split(' ').forEach((w, i) => {
          if (i) d.append(' ');
          const url = w.startsWith('http') ? (w.endsWith('.') || w.endsWith(',') ? w.slice(0, -1) : w) : null;
          if (!url) return d.append(w);
          const a = document.createElement('a'); a.href = url; a.textContent = url; d.append(a, w.slice(url.length));
        });
      }
      g.append(d);
      $('msgs').append(g);
    }
    micStuckOn = !!s.micStuckOn;
    if (callMic === null) { callMic = mic; micLabel(); listen().catch((e) => post('heard', { error: String(e) })); }
    if (s.play && s.play.n !== played) { played = s.play.n; const a = new Audio('/fixture/' + s.play.name + '.wav'); a.play().then(() => post('media', { playing: s.play.name, at: Date.now() }), (e) => post('media', { playError: String(e) })); }
    if (s.tone && !toned) { toned = true; const c = new AudioContext(); const o = c.createOscillator(); o.frequency.value = 440; o.connect(c.destination); o.start(); }
  }
  setTimeout(poll, 150);
}
poll();
</script>`;
}

export async function startFakeMeet({ tone = false } = {}) {
  const rooms = new Map();
  const room = (code) => {
    if (!rooms.has(code)) rooms.set(code, { phase: 'lobby', guest: null, chat: [], others: ['host-1', 'guest-2'], over: null, tone, log: [], seq: 0, loads: [], media: [], heard: [] });
    return rooms.get(code);
  };
  const body = (req) => new Promise((r) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => r(b ? JSON.parse(b) : {})); });
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    // meetPath: like live Meet since 2026, /<code> redirects to /meet/<code>.
    if (/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(u.pathname) && room(u.pathname.slice(1)).meetPath) {
      res.writeHead(302, { location: `/meet${u.pathname}${u.search}` });
      return res.end();
    }
    if (/^\/(?:meet\/)?[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(u.pathname)) {
      const r = room(u.pathname.split('/').pop());
      r.loads.push({ hl: u.searchParams.get('hl'), acceptLanguage: req.headers['accept-language'] || null });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(app(r));
    }
    // chatUi 'frame': the chat (box and messages) as a page of its own inside the panel.
    if (u.pathname === '/chatframe') {
      const code = JSON.stringify(u.searchParams.get('code'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><meta charset="utf-8"><div role="list" id="msgs"></div><div contenteditable="true" role="textbox" aria-label="Send a message" id="box"></div>
<script>
const code = ${code}, box = document.getElementById('box'), shown = new Set();
box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); const t = box.innerText.trim(); box.textContent = ''; if (t) fetch('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, text: t }) }); } });
async function poll() {
  const s = await (await fetch('/api/state?code=' + code)).json();
  for (const m of s.chat) { if (shown.has(m.id)) continue; shown.add(m.id); const d = document.createElement('div'); d.dataset.messageId = m.id; d.textContent = m.text; document.getElementById('msgs').append(d); }
  setTimeout(poll, 150);
}
poll();
</script>`);
    }
    if (u.pathname === '/api/state') {
      const r = room(u.searchParams.get('code'));
      if (r.phase === 'pending' && Date.now() >= r.refuseAt) r.phase = 'refused';
      const view = r.over ? 'over' : ['waiting', 'denied', 'refused', 'pending'].includes(r.phase) ? r.phase : r.direct || r.phase === 'admitted' ? 'call' : 'lobby';
      const chat = r.chat.map((m) => (m.fillAt && Date.now() < m.fillAt ? { ...m, text: '' } : m));
      return json({ view, over: r.over, participants: ['self', ...r.others], chat, tone: r.tone, caption: r.caption || null, play: r.play || null, micStuckOn: !!r.micStuckOn, speaking: r.speaking || null, selfSpeaking: !!r.selfSpeaking });
    }
    if (/^\/fixture\/[a-z0-9-]+\.wav$/.test(u.pathname)) {
      const f = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', path.basename(u.pathname));
      if (fs.existsSync(f)) { res.writeHead(200, { 'content-type': 'audio/wav' }); return res.end(fs.readFileSync(f)); }
    }
    if (req.method === 'POST') {
      const b = await body(req);
      const r = room(b.code);
      if (u.pathname === '/api/ask') {
        r.guest = { name: b.name, mic: b.mic, cam: b.cam, ...('search' in b ? { search: b.search } : {}) };
        r.via = b.via;
        // refuseAfterMs: a blank page first (no waiting room), then Google's refusal.
        r.phase = r.refuse ? (r.refuseAfterMs ? 'pending' : 'refused') : r.open ? 'admitted' : 'waiting';
        if (r.refuseAfterMs) r.refuseAt = Date.now() + r.refuseAfterMs;
        r.log.push(['ask', Date.now()]);
      }
      if (u.pathname === '/api/chat') { r.chat.push({ id: `c${++r.seq}`, sender: r.guest?.name, self: true, text: b.text }); r.log.push(['chat', Date.now(), b.text]); }
      if (u.pathname === '/api/leave') { r.left = true; r.over = 'left'; r.log.push(['leave', Date.now()]); }
      if (u.pathname === '/api/media') { delete b.code; r.media.push({ ...b, at: b.at || Date.now() }); }
      if (u.pathname === '/api/heard') { delete b.code; r.heard.push(b); if (r.heard.length > 2000) r.heard.shift(); }
      return json({ ok: true });
    }
    // A body: full Chromium replaces an empty error page with its own (chrome-error://), another URL.
    res.writeHead(404, { 'content-type': 'text/html' }); res.end('<title>Not found</title><p>not found</p>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  let n = 0;
  return {
    base,
    newRoom: () => { const c = `abc-defg-h${String.fromCharCode(97 + (n++ % 26))}${String.fromCharCode(97 + Math.floor(n / 26) % 26)}`; room(c); return { code: c, url: `${base}/${c}` }; },
    room,
    admit: (c) => { room(c).phase = 'admitted'; room(c).log.push(['admit', Date.now()]); },
    open: (c) => { room(c).open = true; },
    deny: (c) => { room(c).phase = 'denied'; },
    // lateMs: the message shows up empty first and gets its text that much later (incremental rendering).
    say: (c, sender, text, { lateMs = 0 } = {}) => { const r = room(c); r.chat.push({ id: `c${++r.seq}`, sender, text, ...(lateMs ? { fillAt: Date.now() + lateMs } : {}) }); },
    toggles: (c, mode) => { room(c).toggles = mode; },
    setOthers: (c, others) => { room(c).others = others; },
    end: (c) => { room(c).over = 'ended'; },
    caption: (c, text) => { room(c).caption = text; },
    remove: (c) => { room(c).over = 'removed'; },
    // The meeting plays test/fixtures/<name>.wav (someone speaking).
    play: (c, name) => { const r = room(c); r.play = { name, n: (r.play?.n || 0) + 1 }; },
    // Variants of a room (set before the page loads): lang, toggles, signedIn, bareName; refuse = Google turns the
    // guest away right after "Ask to join".
    set: (c, opts) => { Object.assign(room(c), opts); },
    close: () => new Promise((r) => { srv.close(r); srv.closeAllConnections(); }),
  };
}

// Fake audio backend for hosts without PulseAudio: no audio server, the browser is muted, and the "recorder" writes a
// growing Ogg-looking file until stopped. capture() streams PCM (16 kHz mono s16le) in real time: silence, and what
// say(pcm) queued; play(file) "plays" a file for as long as it lasts (players lists them).
// openMs: the audio server takes that long to start; stopMs: a graceful stop takes that long (a kill is immediate).
export function fakeAudio({ openMs = 0, stopMs = 0 } = {}) {
  const recorders = [], captures = [], players = [];
  const stats = { opened: 0, closed: 0 };
  let queued = Buffer.alloc(0);
  const audio = {
    recorders,
    captures,
    players,
    stats,
    say(pcm) { queued = Buffer.concat([queued, pcm]); },
    unsupported: async () => null,
    needsHeadful: false,
    async open() {
      stats.opened++;
      if (openMs) await new Promise((r) => setTimeout(r, openMs));
      let closed = false;
      return {
        browserEnv: undefined,
        // Chromium's fake microphone and camera: the stand-ins show live devices, and the browser has them on every host.
        args: ['--mute-audio', '--use-fake-device-for-media-stream'],
        record(file) {
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          fs.writeFileSync(file, 'OggS', { mode: 0o600 });
          let done;
          const exited = new Promise((r) => { done = r; });
          const t = setInterval(() => fs.appendFileSync(file, Buffer.alloc(200, 1)), 100);
          const rec = { file, startedAt: Date.now(), exited, killed: false, error: () => null };
          let stopping = null;
          const end = async (killed) => { clearInterval(t); rec.killed = rec.killed || killed; rec.ended = Date.now(); done({}); };
          rec.stop = () => (stopping ??= (async () => { if (stopMs) await Promise.race([new Promise((r) => setTimeout(r, stopMs)), exited]); await end(false); })());
          rec.kill = () => end(true);
          recorders.push(rec);
          return rec;
        },
        capture() {
          const stream = new PassThrough();
          let done;
          const exited = new Promise((r) => { done = r; });
          const STEP = 3200; // 100 ms
          const t = setInterval(() => {
            const chunk = Buffer.alloc(STEP);
            const n = Math.min(STEP, queued.length);
            queued.copy(chunk, 0, 0, n);
            queued = queued.subarray(n);
            stream.write(chunk);
          }, 100);
          const c = { stream, exited, error: () => null, stopped: false, stop: async () => { clearInterval(t); c.stopped = true; stream.end(); done(true); } };
          captures.push(c);
          return c;
        },
        // input {file} or {pcm: {rate, channels}} (write, end): "plays" for as long as the audio lasts.
        play(input) {
          let done, t = null;
          const p = { ...input, bytes: input.file ? fs.readFileSync(input.file) : Buffer.alloc(0), startedAt: Date.now(), stopped: false, done: new Promise((r) => { done = r; }), error: () => null };
          // stuckPlayers: never ends by itself (an ffmpeg that hangs).
          const finish = (sec) => { if (!audio.stuckPlayers) t = setTimeout(() => done(true), Math.max(0, p.startedAt + sec * 1000 - Date.now())); };
          if (input.file) finish(wavSeconds(p.bytes) ?? 1);
          p.write = (b) => { p.bytes = Buffer.concat([p.bytes, b]); };
          p.end = () => finish(p.bytes.length / (input.pcm.rate * input.pcm.channels * 2));
          // hang: a player whose end is never reported (an ffmpeg that won't die).
          p.stop = async () => { clearTimeout(t); p.stopped = true; if (!audio.hangPlayers) done(false); };
          players.push(p);
          return p;
        },
        close: async () => { if (!closed) { closed = true; stats.closed++; } },
      };
    },
  };
  return audio;
}
