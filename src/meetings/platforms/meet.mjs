// Google Meet, joined as an unauthenticated guest, or with a Bosun profile that is signed in to a Google account
// (then Meet takes the name from the account and shows no name field). Everything Meet-specific (texts, labels, DOM
// markers) lives here; the meeting manager only uses the platform interface:
//
//   name, matches(url), locale
//   joinUrl(url)          the URL to load: forces Meet's English UI (hl=en)
//   lobby(page, {name, info})  mic and camera off, guest name filled in (if asked), join clicked; info.joinedAs:
//                         'account' | 'guest'
//                         -> 'waiting' (knock seen) | 'asked' (no waiting room seen yet) | 'admitted' | 'denied' | 'refused' | 'ended'
//                            (a platform may also return 'invalid' | 'sign-in' | 'captcha'; see index.mjs)
//   state(page)           'lobby' | 'waiting' | 'admitted' | 'denied' | 'refused' | 'removed' | 'ended' | 'unknown'
//   afterAdmit(page)      optional: what has to happen once in the call before the chat (Zoom joins computer audio)
//   messages              optional: {refused, invalid, signIn, captcha} texts for those outcomes
//   openChat(page), sendChat(page, text, {selfName, names, to, openTimeoutMs})  to: 'everyone' | 'host'; a message not posted throws a
//                         chatError (common.mjs) whose code says why
//   watchChat(page, key)  install a MutationObserver that queues new chat messages; drainChat(page, key) -> [{id, sender, text}]
//   participants(page)    number of people in the call (incl. the bot), or null if the page doesn't show it
//   setMic(page, on), setHand(page, on)  the call's microphone, the raised hand: -> {state: 'on' | 'off', changed}, or
//                         throws (common.mjs setControl)
//   leave(page)
//
// Meet's markup changes without notice and its language follows the account, the browser and the hl parameter. The
// session asks for English (joinUrl, locale), and every text and label is still matched in English, German, Slovak,
// Ukrainian and Russian, so a UI that comes up in another of those languages works too. Markers are labels, roles
// and texts a person sees; a run against real Meet that fails here is fixed here.

import { norm, any, pageText as textOutside, visible, button, disabled, firstVisible, dismissOverlays, clickThrough, ensureOff, challengeShown, chatError, setControl, revealToolbar, DIALOGS, HEADINGS, watchSpeakers, drainSpeakers } from './common.mjs';

const JOIN_LABELS = ['ask to join', 'join now', 'join', 'ask to join anyway', 'join anyway', 'join the call now', 'trotzdem teilnehmen', 'teilnahme erbitten', 'teilnahme anfragen', 'teilnehmen anfragen', 'jetzt teilnehmen', 'teilnehmen', 'beitreten',
  'požiadať o pripojenie', 'pripojiť sa', 'pripojiť sa teraz', 'попросити приєднатися', 'попросити дозволу приєднатися', 'приєднатися', 'приєднатися зараз',
  'попросить разрешения присоединиться', 'присоединиться', 'присоединиться сейчас'];
// "^<label>$", or the label followed by what it joins without ("… without microphone & camera", "… ohne Mikrofon
// und Kamera", "… bez mikrofónu", "… без мікрофона", "… без микрофона").
function joinLabel(labels) {
  return new RegExp(labels.map((l) => `^${l}(?: (?:without|ohne|bez|без) [^,;]{1,60})?$`).join('|'), 'i');
}

const TEXT = {
  waiting: any("asking to be let in", "you'll join the call when someone lets you in", 'waiting for the host', 'please wait until a meeting host',
    'teilnahme wird (?:angefragt|erbeten)', 'sie nehmen teil, sobald', 'sobald (?:dich|sie) jemand', 'warten, bis sie jemand',
    'žiadate o (?:pripojenie|vpustenie)', 'pripojíte sa, keď vás niekto',
    'просимо дозволу', 'ви приєднаєтеся до дзвінка, коли вас',
    'запрашиваем разрешение', 'вы присоединитесь к звонку, когда вас'),
  // A participant (the host) said no.
  // "No one responded to your request to join the call": nobody let Bosun in before Meet gave up (it offers "Ask to
  // join again"); counted as a denial, as other bots do.
  denied: any('denied your request', 'request to join was denied', "weren't allowed to join", 'not allowed to join', 'no one responded to your request', 'ask to join again',
    'hat ihre anfrage (?:auf teilnahme )?abgelehnt', 'anfrage.*abgelehnt', 'zamietol (?:vašu )?žiadosť', 'відхилив (?:ваш )?запит', 'отклонил (?:ваш )?запрос'),
  // "You can't join this (video) call": Google turning the guest away, usually before anyone could be asked.
  cantJoin: any("(?:can't|cannot|can not) join this (?:video )?call", 'sie können nicht an diesem (?:video)?anruf teilnehmen',
    'sie können diesem (?:video)?anruf nicht beitreten', 'du kannst nicht an diesem (?:video)?anruf teilnehmen',
    'k tomuto (?:video)?hovoru sa nemôžete pripojiť', 'nemôžete sa pripojiť k tomuto (?:video)?hovoru',
    'ви не можете приєднатися до цього (?:відео)?дзвінка', 'вы не можете присоединиться к этому (?:видео)?(?:звонку|вызову)'),
  // A link that is no meeting (any more).
  invalid: any('check your meeting code', 'invalid video call name', 'your meeting code has expired', "the meeting code you entered doesn't work",
    'überprüfen sie ihren besprechungscode', 'ungültiger name für den videoanruf', 'ihr besprechungscode ist abgelaufen'),
  removed: any("you've been removed", 'you have been removed', 'removed you from the (?:meeting|call)', 'aus (?:dem|der) (?:meeting|besprechung|anruf|videoanruf) entfernt',
    'vás odstránil', 'вас видалено', 'вас удалили'),
  ended: any('the call has ended', 'call ended', 'meeting (?:has )?ended', 'you left the meeting', 'you left the call', 'der anruf wurde beendet',
    '(?:besprechung|meeting) (?:wurde )?beendet', 'sie haben (?:das meeting|den anruf|die besprechung) verlassen',
    'hovor sa skončil', 'opustili ste (?:hovor|stretnutie)', 'дзвінок завершено', 'ви вийшли', 'звонок завершен', 'вы покинули'),
  // Shown in the lobby when the browser has no such device: the control is off by construction.
  noCamera: any('camera not found', 'no camera found', 'kamera nicht gefunden', 'keine kamera gefunden', 'kamera sa nenašla', 'камеру не знайдено', 'камера не найдена'),
  // "Mic not found": the device picker ("Microphone: Mic not found").
  noMic: any('microphone not found', 'no microphone found', '\\bmic not found', 'mikrofon nicht gefunden', 'kein mikrofon gefunden', 'mikrofón sa nenašiel', 'мікрофон не знайдено', 'микрофон не найден'),
};
// A control only one's own tile has ("Backgrounds and effects"), by its label in the languages Bosun matches.
const OWN_TILE = ['Backgrounds and effects', 'Hintergründe und Effekte', 'Pozadia a efekty', 'Фони та ефекти', 'Фоны и эффекты'].map((l) => `[aria-label*="${l}" i]`).join(', ');
const MEET_SPEAKERS = {
  tiles: '[data-participant-id]', tileName: 'span.notranslate', selfMark: '[data-self-name]',
  speaking: ['[data-audio-level]:not([data-audio-level="0"])', '.Oaajhc', '.HX2H7', '.wEsLMd', '.OgVli'],
};
const LABEL = {
  micOff: any('^turn off microphone', '^mikrofon (?:deaktivieren|ausschalten)', '^vypnúť mikrofón', '^вимкнути мікрофон', '^выключить микрофон'), // it is on
  micOn: any('^turn on microphone', '^mikrofon (?:aktivieren|einschalten)', '^zapnúť mikrofón', '^увімкнути мікрофон', '^включить микрофон'), // it is off
  camOff: any('^turn off camera', '^kamera (?:deaktivieren|ausschalten)', '^vypnúť kameru', '^вимкнути камеру', '^выключить камеру'),
  camOn: any('^turn on camera', '^kamera (?:aktivieren|einschalten)', '^zapnúť kameru', '^увімкнути камеру', '^включить камеру'),
  // A device Meet cannot use (none in the container, or none it may open): the toggle becomes "Microphone problem. Show
  // more info" / "Camera problem. Show more info", with no "not found" text on the page.
  micUnavailable: any('^microphone problem\\b', '^(?:mikrofonproblem|problem mit dem mikrofon)\\b', '^problém s mikrofónom', '^проблема з мікрофоном', '^проблема с микрофоном'),
  camUnavailable: any('^camera problem\\b', '^(?:kameraproblem|problem mit der kamera)\\b', '^problém s kamerou', '^проблема з камерою', '^проблема с камерой'),
  // Meet names the button after the devices it joins with: with the microphone and camera off (or none found) the
  // accessible name is "Ask to join without microphone & camera" / "Join now without camera", while the visible
  // text stays "Ask to join". Both forms count (JOIN_TEXT matches the visible text).
  join: joinLabel(JOIN_LABELS),
  // The account is in this call on another device: "Switch here" moves it over (and drops the other device), "Join
  // here too" (directly, or under "Other ways to join") keeps both. Bosun prefers "Join here too".
  joinToo: any('^join here too$', '^auch hier teilnehmen$', '^hier ebenfalls teilnehmen$', '^hier auch teilnehmen$', '^pripojiť sa aj tu$', '^приєднатися й тут$', '^приєднатися і тут$', '^приєднатися також тут$', '^присоединиться и здесь$', '^присоединиться также здесь$'),
  switchHere: any('^switch here$', '^hierher wechseln$', '^hier wechseln$', '^prepnúť sem$', '^перейти сюди$', '^переключитися сюди$', '^переключиться сюда$', '^перейти сюда$'),
  otherWays: any('^other ways to join$', '^other joining options$', '^weitere möglichkeiten zur teilnahme$', '^weitere teilnahmeoptionen$', '^ďalšie spôsoby pripojenia$', '^інші способи приєднатися$', '^інші способи приєднання$', '^другие способы присоединиться$', '^другие способы подключения$'),
  // Closes Meet's tips, device prompts and the share-link prompt, scoped to dialogs.
  dismiss: any('^got it$', '^dismiss$', '^close(?: dialog)?$', '^no thanks$', '^not now$', '^ok$', '^continue without (?:microphone|camera|microphone and camera)$',
    '^verstanden$', '^(?:dialog )?schließen$', '^nein danke$', '^nicht jetzt$', '^ohne (?:mikrofon|kamera|mikrofon und kamera) (?:fortfahren|weiter)$',
    '^rozumiem$', '^zavrieť(?: dialóg)?$', '^nie, ďakujem$', '^зрозуміло$', '^закрити(?: діалогове вікно)?$', '^ні, дякую$', '^не зараз$', '^продовжити без (?:мікрофона|камери|мікрофона й камери|мікрофона та камери)$',
    '^понятно$', '^закрыть(?: диалоговое окно)?$', '^нет, спасибо$', '^не сейчас$', '^продолжить без (?:микрофона|камеры|микрофона и камеры)$'),
  // The toolbar's chat toggle. Meet has added text to its name before ("Chat with everyone, 2 new messages"): a name
  // that starts with one of these counts.
  chat: any('^chat with everyone\\b', '^chat mit allen\\b', '^open chat$', '^chat öffnen$', '^show chat\\b', '^chat$', '^chatovať so všetkými\\b', '^чат з усіма', '^чат со всеми', '^чат$'),
  chatInput: any('send a message', 'nachricht senden', 'nachricht an alle', 'odoslať správu', 'надіслати повідомлення', 'отправить сообщение'),
  // The send button next to the box ("Send a message" / "Send message").
  chatSend: any('^send (?:a )?message$', '^nachricht senden$', '^odoslať správu$', '^надіслати повідомлення$', '^отправить сообщение$'),
  leave: any('^leave call$', '^anruf verlassen$', '^leave meeting$', '^besprechung verlassen$', '^opustiť hovor$', '^вийти з дзвінка$', '^покинуть звонок$'),
  // The call's hand control, named with its shortcut ("Raise hand (ctrl + alt + h)" / "Lower hand (ctrl + alt + h)").
  handDown: any('^raise hand', '^hand heben', '^zdvihnúť ruku', '^підняти руку', '^поднять руку'), // the hand is down
  handUp: any('^lower hand', '^hand senken', '^spustiť ruku', '^опустити руку', '^опустить руку'), // the hand is up
};
const NAME_LABELS = ['Your name', 'Ihr Name', 'Dein Name', 'Vaše meno', 'Ваше ім’я', "Ваше ім'я", 'Ваше имя'];
// The lobby asking a guest for a name ("What's your name?" / "Wie heißen Sie?" ...).
const NAME_PROMPT = any("what's your name", 'wie heißen sie', 'wie heißt du', 'ako sa voláte', 'як вас звати', 'как вас зовут');
// A signed-in lobby names the account ("Switch account", or the address itself); a guest lobby offers "Sign in".
const ACCOUNT = any('switch account', 'konto wechseln', 'prepnúť účet', 'змінити обліковий запис', 'перейти в інший обліковий запис', 'сменить аккаунт', '[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+');
const SIGN_IN = any('^sign in$', '^anmelden$', '^prihlásiť sa$', '^увійти$', '^войти$');
// The guest-name field: by its label or placeholder in any of the languages; else, only while the page asks for a
// name, the one plain text input there is (never a search box, chat box or textarea). null: no name step (signed in).
async function nameInput(page) {
  for (const n of NAME_LABELS) {
    const l = page.locator(`input[aria-label="${n}"], input[placeholder="${n}"]`);
    if (await visible(l)) return l.first();
  }
  if (!NAME_PROMPT.test(await pageText(page).catch(() => ''))) return null;
  const boxes = page.locator('input:not([type]), input[type="text"]');
  const shown = [];
  for (let i = 0, c = Math.min(await boxes.count().catch(() => 0), 5); i < c; i++) {
    const b = boxes.nth(i);
    if (!(await b.isVisible().catch(() => false))) continue;
    const label = await b.evaluate((e) => `${e.getAttribute('aria-label') || ''} ${e.getAttribute('placeholder') || ''} ${e.getAttribute('role') || ''}`).catch(() => '');
    if (!/search|suche|chat|message|nachricht|hľadať|пошук|поиск|searchbox/i.test(label)) shown.push(b);
  }
  return shown.length === 1 ? shown[0] : null;
}

// Visible page text outside anything participants control: chat messages, participant tiles and lists (names), and
// form fields are skipped structurally, so a name or a chat line reading "The call has ended" neither ends the
// meeting nor hides the real banner.
const PARTICIPANT_CONTROLLED = '[data-message-id], [data-sender-name], [data-participant-id], [role="list"], [role="listitem"], textarea, input, [contenteditable="true"]';
const pageText = (page, roots) => textOutside(page, PARTICIPANT_CONTROLLED, roots);
const overlays = (page) => dismissOverlays(page, LABEL.dismiss, ['dialog:not([role])']);
const MEET_DIALOGS = `${DIALOGS}, dialog`;
// The share-link modal can hide the toolbar from the accessibility tree. A visible Leave call control behind it
// still identifies the call, while a button inside a dialog may belong to an admission or consent prompt.
const leaveControl = (page) => page.getByRole('button', { name: LABEL.leave, includeHidden: true })
  .and(page.locator(`:not(:is(${MEET_DIALOGS}) *)`));
const DEVICES = [
  { what: 'microphone', onLabel: LABEL.micOff, offLabel: LABEL.micOn, missing: TEXT.noMic, unavailableLabel: LABEL.micUnavailable },
  { what: 'camera', onLabel: LABEL.camOff, offLabel: LABEL.camOn, missing: TEXT.noCamera, unavailableLabel: LABEL.camUnavailable },
];

async function muteOnArrival(page) {
  await overlays(page); // the share-link dialog can block clicks on the media controls
  const devices = {};
  for (const device of DEVICES) {
    try {
      devices[device.what] = await ensureOff(page, { ...device, text: (p) => pageText(p, `${MEET_DIALOGS}, [role="alert"], [aria-live]`), site: 'Meet' });
    } catch (error) {
      await page.close().catch(() => {});
      throw new Error(`could not confirm the ${device.what} is off after Meet admitted the profile`, { cause: error });
    }
  }
  return devices;
}

// The primary join button: by its accessible name, else by its visible text alone (the name is what Meet changes).
const JOIN_TEXT = new RegExp(JOIN_LABELS.map((l) => `^${l}$`).join('|'), 'i');
const primaryJoin = async (page) => await firstVisible(button(page, LABEL.join))
  || firstVisible(page.locator('button, [role="button"]').filter({ hasText: JOIN_TEXT }).filter({ hasNotText: LABEL.otherWays }));
// Any button that joins from the lobby: "Ask to join" / "Join now", "Join here too", "Switch here".
const joinCandidate = async (page) => await primaryJoin(page) || await firstVisible(button(page, LABEL.joinToo)) || firstVisible(button(page, LABEL.switchHere));

// The lobby kind: 'guest' (a name field), 'account' (signed in: no name field, the account shown or no "Sign in"),
// or null (no lobby yet).
export async function meetPrejoin(page) {
  if (await nameInput(page)) return 'guest';
  if (!(await joinCandidate(page))) return null;
  if (ACCOUNT.test(await pageText(page).catch(() => ''))) return 'account';
  const signIn = (await visible(button(page, SIGN_IN))) || (await visible(page.getByRole('link', { name: SIGN_IN })));
  return signIn ? 'guest' : 'account';
}

// Whether a page text is Google's "You can't join this video call" page.
export const meetCantJoin = (text) => TEXT.cantJoin.test(norm(text));
// For the bot-wall check: Google's refusal page on Meet itself (meetHost), shown as a page heading, with no visible
// challenge frame (Meet embeds an invisible reCAPTCHA there; a visible one is a real challenge).
export async function meetRefusalPage(page, { meetHost = 'meet.google.com' } = {}) {
  try { if (new URL(page.url()).hostname !== meetHost) return false; } catch { return false; }
  const headings = await page.locator('h1, h2, [role="heading"]').allInnerTexts().catch(() => []);
  if (!headings.some(meetCantJoin)) return false;
  return !(await challengeShown(page));
}

// --- The chat panel ---------------------------------------------------------------------------------------------
// Meet's chat sits in the side panel ("In-call messages"; a calendar meeting's panel is titled with the meeting). Where
// Google embeds it (continuous chat, a Google Chat conversation) the box can sit in a frame, so every frame of the page
// is searched. The toolbar's chat button is a toggle (aria-pressed): it is clicked only while the panel is closed, as a
// second click would close it again.
const CHAT_PANEL = '[role="complementary"], aside';
// Said in the panel when this participant may not post: the host turned chat off for participants, or the host's
// organisation keeps people from outside it out of the meeting's (continuous) chat.
const CHAT_BLOCKED = any('only (?:the )?(?:hosts?|co-hosts?|organi[sz]ers?)(?: and co-hosts)? can send (?:chat )?messages', 'host (?:has )?turned off (?:the )?chat', "you can(?:'|no)t send messages",
  'messages are turned off', 'sending messages (?:is|has been) turned off', 'chat (?:is|has been) turned off for (?:participants|everyone)', "can(?:'|no)t (?:chat|send messages) (?:with|to) (?:people|users) outside",
  'nur (?:der|die) (?:host|organisator)\\S* (?:kann|können) nachrichten senden', 'sie können keine nachrichten senden', 'nemôžete posielať správy', 'ви не можете надсилати повідомлення', 'вы не можете отправлять сообщения');
const frames = (page) => [page.mainFrame(), ...page.frames().filter((f) => f !== page.mainFrame())];

// The chat box, in the page or a frame of it, or null. A frame from Google Chat (chat.google.com, mail.google.com/chat)
// may name its box otherwise ("Message"): there any visible text box counts.
async function chatBox(page) {
  for (const f of frames(page)) {
    const b = await firstVisible(f.getByRole('textbox', { name: LABEL.chatInput }));
    if (b) return b;
    let host = '';
    try { host = new URL(f.url()).hostname; } catch {}
    if (/^(?:chat|mail|dynamite-preprod)\.google\.com$/.test(host)) {
      const any = await firstVisible(f.getByRole('textbox'));
      if (any) return any;
    }
  }
  return null;
}
// The toolbar's chat toggle (visible), or null.
const chatToggle = (page) => firstVisible(button(page, LABEL.chat));
const pressed = async (b) => (b ? (await b.getAttribute('aria-pressed').catch(() => null)) === 'true' : false);

// Why the open panel lets this participant post nothing, or null: the "Let participants send messages" switch off, or
// the panel (in any frame) saying so.
async function chatBlocked(page) {
  for (const f of frames(page)) {
    const sw = await firstVisible(f.getByRole('switch', { name: /let participants send messages|teilnehmern erlauben, nachrichten zu senden/i }));
    if (sw && (await sw.getAttribute('aria-checked').catch(() => null)) === 'false') return 'the host turned the Meet chat off for participants ("Let participants send messages" is off)';
    const t = norm(await f.locator(CHAT_PANEL).allInnerTexts().catch(() => [])).toLowerCase();
    const m = t.match(CHAT_BLOCKED);
    if (m) return `the Meet chat does not let Bosun post ("${m[0]}")`;
  }
  return null;
}

// What the page showed when the chat would not open, for the error: the chat button (name, pressed), the side panel's
// heading, the text boxes there, and the frames from elsewhere.
async function chatDiag(page) {
  const out = [];
  const b = await chatToggle(page);
  const all = await button(page, LABEL.chat).count().catch(() => 0);
  out.push(b ? `chat button "${((await b.getAttribute('aria-label').catch(() => '')) || '').slice(0, 60)}" pressed=${await pressed(b)}` : `no visible chat button (${all} hidden)`);
  const heads = (await page.locator(CHAT_PANEL).locator('h1, h2, [role="heading"]').allInnerTexts().catch(() => [])).map((h) => norm(h).trim()).filter(Boolean);
  out.push(heads.length ? `side panel "${heads.slice(0, 2).join('" / "').slice(0, 80)}"` : 'no side panel heading');
  const boxes = await page.locator(`${CHAT_PANEL} textarea, ${CHAT_PANEL} [contenteditable="true"], ${CHAT_PANEL} [role="textbox"]`).evaluateAll((els) => els.map((e) => `${e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.tagName.toLowerCase()}${e.checkVisibility?.() === false ? ' (hidden)' : ''}`)).catch(() => []);
  out.push(boxes.length ? `boxes: ${boxes.slice(0, 3).join(', ').slice(0, 80)}` : 'no text box in the panel');
  const hosts = [...new Set(page.frames().slice(1).map((f) => { try { return new URL(f.url()).hostname; } catch { return ''; } }).filter((h) => h && !/recaptcha|gstatic/.test(h)))];
  if (hosts.length) out.push(`frames: ${hosts.slice(0, 4).join(', ')}`);
  return out.join('; ');
}

// What the chat shows now, to tell a new message from what was there: per frame, the ids of the message elements
// ([data-message-id]) with their text, and (for a chat without such elements) how often the text appears in the panel.
// Texts are compared as rendered (innerText: a link inside a sentence stays where it was), with whitespace collapsed.
const flat = (t) => String(t || '').replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim();
async function chatSnapshot(page, text) {
  const needle = flat(text);
  const out = new Map(); // frame -> {msgs, count}: frames compared by identity, not by place
  for (const f of frames(page)) {
    out.set(f, await f.evaluate(({ needle, panel }) => {
      const n = (t) => String(t || '').replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim();
      // The sender a message is shown under: data-sender-name, else (live Meet) the header line of its group, as
      // watchChat reads it; a time or the pin control's text is no name. null: no sender shown (Bosun's own).
      const ui = /^(?:\d{1,2}:\d{2}(?:\s?[ap]\.?\s?m\.?)?|hover over a message to pin it|pin message|unpin message|keep|keep_off|push_pin|more_vert)$/i;
      const sender = (el) => {
        const named = el.closest('[data-sender-name]');
        if (named) return named.getAttribute('data-sender-name');
        const own = new Set((el.innerText || '').split('\n').map((x) => x.trim()));
        for (let g = el.parentElement, i = 0; g && i < 3; g = g.parentElement, i++) {
          if (g.querySelector('h1, h2, h3, [role="heading"], [role="switch"]')) break; // the panel, no message group
          const first = (g.innerText || '').split('\n').map((x) => x.trim()).find((l) => l && !ui.test(l));
          const name = first?.replace(/\s+\d{1,2}:\d{2}(?:\s?[ap]\.?\s?m\.?)?$/i, '').trim();
          if (name && !own.has(first) && name.length <= 80) return name;
        }
        return null;
      };
      const msgs = [...document.querySelectorAll('[data-message-id]')].map((e) => [e.getAttribute('data-message-id'), n(e.innerText || e.textContent), sender(e)]);
      let count = 0;
      if (!msgs.length && needle) {
        // The panel's text without what is still in a text box (an unsent draft is no message).
        const occ = (hay) => { let c = 0; for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) c++; return c; };
        const roots = [...document.querySelectorAll(panel)];
        for (const r of roots.length ? roots : [document.body]) {
          count += occ(n(r.innerText));
          for (const b of r.querySelectorAll('textarea, input, [contenteditable="true"], [role="textbox"]')) count -= occ(n('value' in b ? '' : b.innerText));
        }
      }
      return { msgs, count };
    }, { needle, panel: CHAT_PANEL }).catch(() => ({ msgs: [], count: 0 })));
  }
  return out;
}
// Whether the chat shows the message as newly posted since `before` (a chatSnapshot): a message element that was not
// there before, holds the whole text and is not shown under someone else's name (live Meet shows no sender on Bosun's
// own messages; "You" or one of `self` is ours too), or, in a chat without message elements, the text once more than
// before outside the text boxes. Someone else posting the very same words in those seconds with no name shown would
// still count.
const SELF = /^(?:you|me|du|ich|ви|вы|я)$/i;
async function posted(page, text, before, self = []) {
  const needle = flat(text);
  const now = await chatSnapshot(page, text);
  const ours = (sender) => sender === null || SELF.test(flat(sender)) || self.includes(flat(sender));
  for (const [f, fr] of now) {
    const old = before.get(f) || { msgs: [], count: 0 };
    const seen = new Set(old.msgs.map(([id]) => id));
    if (fr.msgs.some(([id, t, sender]) => !seen.has(id) && t.includes(needle) && ours(sender))) return true;
    if (!fr.msgs.length && fr.count > old.count) return true;
  }
  return false;
}
const boxText = (box) => box.evaluate((e) => ('value' in e ? e.value : e.innerText)).then((t) => norm(t).trim());

export const meet = {
  name: 'meet',
  locale: 'en-US', // the meeting browser's language (Accept-Language, navigator.language)

  matches(url) {
    try {
      const u = new URL(url);
      // meet.google.com/<code>, and the /meet/<code> form Meet redirects to (2026).
      return u.protocol === 'https:' && u.hostname === 'meet.google.com' && /^\/(?:meet\/)?[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(u.pathname);
    } catch { return false; }
  },

  joinUrl(url) {
    const u = new URL(url);
    u.searchParams.set('hl', 'en');
    return u.href;
  },

  async lobby(page, { name, info = {}, timeoutMs = 30_000 }) {
    const end = Date.now() + timeoutMs;
    const STOP = ['denied', 'refused', 'ended', 'invalid'];
    const admittedOnArrival = async () => {
      await muteOnArrival(page);
      info.joinedAs = 'account';
      return 'admitted';
    };
    // The lobby renders in steps; wait for a join button (a guest also gets a name field first on some pages). Tips
    // and dialogs Meet lays over it are closed on the way.
    for (;;) {
      const s = await this.state(page);
      if (s === 'admitted') return admittedOnArrival();
      if (s === 'lobby') break;
      if (STOP.includes(s)) return s;
      if (Date.now() > end) throw new Error(`no "Ask to join" / "Join now" button found on the Meet page (not a Meet lobby, or Meet changed); page ${s}`);
      await overlays(page);
      await page.waitForTimeout(500);
    }
    await overlays(page);
    const stop = [...STOP, 'admitted'];
    for (const device of DEVICES) {
      const r = await ensureOff(page, { ...device, text: pageText, state: (p) => this.state(p), stop, site: 'Meet' });
      if (r === 'admitted') return admittedOnArrival();
      if (STOP.includes(r)) return r;
    }
    if (await this.state(page) === 'admitted') return admittedOnArrival();
    // Signed in to Google: no name field, Meet uses the account's name (`name` is not used).
    info.joinedAs = await meetPrejoin(page) || 'account';
    if (info.joinedAs === 'guest') {
      const input = await nameInput(page);
      if (input) await input.fill(name, { timeout: 5000 });
    }
    const join = await this.joinButton(page);
    if (!join) {
      if (await this.state(page) === 'admitted') return admittedOnArrival();
      throw new Error('the Meet lobby has no join button any more (Meet changed?)');
    }
    // Guests may have to type a name before the button is enabled, and a signed-in lobby says "Getting ready..." for a
    // while; a tip or dialog over the button is closed.
    await clickThrough(page, join.button, { what: `"${join.label}" on the Meet page`, overlays });
    info.joinedVia = join.label;
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(500);
      const s = await this.state(page);
      if (s === 'admitted' || s === 'denied' || s === 'refused' || s === 'ended' || s === 'waiting') return s;
    }
    return 'asked'; // the request went out, but no waiting room was seen (yet)
  },

  // dry_run reports the lobby as seen. If Meet admits the profile on load, turn the devices off before reporting.
  async inspect(page, { timeoutMs = 30_000 } = {}) {
    const end = Date.now() + timeoutMs;
    let s;
    for (;;) {
      s = await this.state(page);
      if (s === 'admitted') {
        const devices = await muteOnArrival(page);
        return { state: s, lobby: null, join_button: null, ...devices, challenge: await challengeShown(page) };
      }
      if (await overlays(page) && Date.now() <= end) continue;
      if (s !== 'unknown' || Date.now() > end) break;
      await page.waitForTimeout(500);
    }
    // What joinButton() would pick, without opening "Other ways to join": the primary button, "Join here too", or
    // (with the account in the call elsewhere) "Join here too" from that menu, "Switch here" only without it.
    const named = async (l) => (l ? ((await l.getAttribute('aria-label').catch(() => null)) || (await l.innerText().catch(() => '')).trim()) : null);
    const other = await firstVisible(button(page, LABEL.otherWays));
    const sw = await firstVisible(button(page, LABEL.switchHere));
    const join = await named(await primaryJoin(page)) || await named(await firstVisible(button(page, LABEL.joinToo)))
      || (sw && other ? `"Join here too" under "${await named(other)}" if offered, else "${await named(sw)}"` : await named(sw));
    const t = await pageText(page).catch(() => '');
    const device = async (offL, onL, missing, unavailable) => (await visible(button(page, offL)) ? 'off' : await visible(button(page, onL)) ? (missing.test(t) ? 'on (no device found)' : 'on')
      : missing.test(t) || await visible(button(page, unavailable)) ? 'no device' : 'unknown');
    return {
      state: s,
      lobby: await meetPrejoin(page),
      join_button: join,
      microphone: await device(LABEL.micOn, LABEL.micOff, TEXT.noMic, LABEL.micUnavailable),
      camera: await device(LABEL.camOn, LABEL.camOff, TEXT.noCamera, LABEL.camUnavailable),
      challenge: await challengeShown(page),
    };
  },

  // The button that joins: "Ask to join" / "Join now"; with the account already in the call elsewhere, "Join here
  // too" (also behind "Other ways to join"), else "Switch here". -> {button, label} | null
  async joinButton(page) {
    const label = async (b, re) => (await b.getAttribute('aria-label').catch(() => null)) || (await b.innerText().catch(() => '')).trim() || String(re);
    const pick = async (re) => { const b = await firstVisible(button(page, re)); return b ? { button: b, label: await label(b, re) } : null; };
    const p = await primaryJoin(page);
    if (p) return { button: p, label: await label(p, LABEL.join) };
    const too = await pick(LABEL.joinToo);
    if (too) return too;
    const other = await firstVisible(button(page, LABEL.otherWays));
    if (other) {
      await other.click({ timeout: 3000 }).catch(() => {});
      for (let i = 0; i < 6; i++) {
        await page.waitForTimeout(250);
        const t = (await firstVisible(page.getByRole('menuitem', { name: LABEL.joinToo })) || await firstVisible(button(page, LABEL.joinToo)));
        if (t) return { button: t, label: (await t.innerText().catch(() => '')).trim() || 'Join here too' };
      }
      await page.keyboard.press('Escape').catch(() => {});
    }
    return pick(LABEL.switchHere);
  },

  // admitted: the manager knows Bosun got in. From then on only Meet's dialogs (and, with the call's controls gone,
  // headings: Meet's end page) can say the call ended or Bosun was removed; captions and the meeting title are
  // participants' words. Before that the whole page counts (lobby, refusal, waiting).
  async state(page, { admitted = false } = {}) {
    const inCall = await firstVisible(leaveControl(page)) || await firstVisible(page.locator('[data-participant-id]')) || await visible(button(page, LABEL.chat));
    const t = await pageText(page, inCall ? MEET_DIALOGS : admitted ? `${MEET_DIALOGS}, ${HEADINGS}` : null).catch(() => '');
    if (TEXT.denied.test(t)) return 'denied';
    if (TEXT.cantJoin.test(t)) return 'refused';
    if (!inCall && !admitted && TEXT.invalid.test(t)) return 'invalid';
    if (TEXT.removed.test(t)) return 'removed';
    if (TEXT.ended.test(t)) return 'ended';
    if (inCall || admitted) return 'admitted';
    if (TEXT.waiting.test(t)) return 'waiting';
    if (await joinCandidate(page)) return 'lobby';
    return 'unknown';
  },

  // Opens the chat panel and returns its box. The click is repeated (the toolbar shown first, overlays closed) while
  // the panel does not come up, at most every 3 s and only while the toggle says it is closed; after two clicks (or with
  // no button in sight after the toolbar was shown once) Meet's own shortcut (Ctrl+Alt+C) is tried once. Throws chat-restricted when the panel says this participant may not post,
  // chat-unavailable (with what the page showed) when no box turns up within timeoutMs.
  async openChat(page, { timeoutMs = 20_000 } = {}) {
    const until = Date.now() + timeoutMs;
    let clicks = 0, last = 0, keyed = false, hidden = 0;
    for (;;) {
      const box = await chatBox(page);
      if (box) return box;
      const b = await chatToggle(page);
      const open = await pressed(b);
      const blocked = (open || clicks) ? await chatBlocked(page) : null;
      if (blocked) throw chatError('chat-restricted', blocked);
      if (Date.now() - last > 3000) {
        if (!b) {
          // No button to be seen: show the toolbar (it fades out), and on the next round try the shortcut once.
          if (hidden++ && !keyed) { keyed = true; await page.keyboard.press('Control+Alt+KeyC').catch(() => {}); }
          await overlays(page);
          await revealToolbar(page);
          last = Date.now();
        } else if (!open) {
          await overlays(page);
          await revealToolbar(page);
          if (clicks >= 2 && !keyed) { keyed = true; await page.keyboard.press('Control+Alt+KeyC').catch(() => {}); }
          else { await b.click({ timeout: 3000 }).catch(() => {}); clicks++; }
          last = Date.now();
        }
      }
      if (Date.now() > until) {
        const why = await chatDiag(page).catch(() => '');
        throw chatError('chat-unavailable', b || clicks ? `the Meet chat panel did not open (${why})` : `no chat button in the Meet toolbar (${why})`);
      }
      await page.waitForTimeout(300);
    }
  },

  // Meet's chat goes to everyone; there is no message to the host alone. Posted means: a new message with the whole
  // text showed up in the chat (posted()); Enter first, the send button only while the text is still in the box and
  // nothing new showed up (so a slow Enter is never sent twice). Otherwise this throws not-sent or not-confirmed.
  async sendChat(page, text, { to = 'everyone', openTimeoutMs, selfName = null, names = [] } = {}) {
    if (to === 'host') throw chatError('host-unreachable', "Google Meet's chat has no way to write to the host alone");
    if (!flat(text)) throw chatError('not-sent', 'an empty chat message is not sent');
    const box = await this.openChat(page, openTimeoutMs ? { timeoutMs: openTimeoutMs } : {});
    // The host turned chat off for participants: the box is there, disabled.
    if (await disabled(box)) throw chatError('chat-restricted', 'the Meet chat is turned off for participants (the host allows no chat messages)');
    const before = await chatSnapshot(page, text);
    const self = [selfName, ...names].filter(Boolean).map(flat);
    await box.fill(text, { timeout: 5000 });
    await box.press('Enter', { timeout: 5000 });
    const left = () => boxText(box).catch(() => '');
    // Up to 5 s for Enter to take: posted (done), or the box emptied (then wait for the message below).
    for (let i = 0; i < 20; i++) {
      if (await posted(page, text, before, self)) return;
      if (!(await left())) break;
      await page.waitForTimeout(250);
    }
    if (await left()) {
      if (await posted(page, text, before, self)) return; // it went out after all: never send twice
      await box.fill(text, { timeout: 5000 }); // Enter may have added a line break
      for (const f of frames(page)) {
        const send = await firstVisible(f.getByRole('button', { name: LABEL.chatSend }));
        if (send && !(await disabled(send))) { await send.click({ timeout: 3000 }).catch(() => {}); break; }
      }
      for (let i = 0; i < 10 && await left(); i++) await page.waitForTimeout(150);
      if (await left()) throw chatError('not-sent', 'the Meet chat message was not sent (still in the chat box)');
    }
    for (let i = 0; i < 32; i++) {
      if (await posted(page, text, before, self)) return;
      await page.waitForTimeout(250);
    }
    throw chatError('not-confirmed', 'the Meet chat message left the box but did not show up in the chat');
  },

  // New chat messages are queued in the page under a random, non-enumerable key; drainChat empties the queue.
  // Messages already in the panel when the watch starts are queued too (they arrived before we could listen). The
  // watch runs in every frame of the page, so a chat embedded in a frame is heard too (and an objection in it counts).
  async watchChat(page, key) {
    for (const f of frames(page)) await this.watchFrame(f, key).catch((e) => { if (f === page.mainFrame()) throw e; });
  },

  async watchFrame(frame, key) {
    await frame.evaluate((key) => {
      if (window[key]) return;
      const q = [];
      const seen = new Map(); // id -> text queued last; a message rendered empty first, or changed, is queued again
      const sender = (el) => {
        const named = el.closest('[data-sender-name]');
        if (named) return named.getAttribute('data-sender-name');
        // Meet groups consecutive messages under one header line with the sender's name (and a time, "Alex 10:07 AM";
        // a time or the pin control's text is no name).
        const ui = /^(?:\d{1,2}:\d{2}(?:\s?[ap]\.?\s?m\.?)?|hover over a message to pin it|pin message|unpin message|keep|keep_off|push_pin|more_vert)$/i;
        const own = new Set((el.innerText || '').split('\n').map((s) => s.trim()));
        for (let g = el.parentElement, i = 0; g && i < 3; g = g.parentElement, i++) {
          // A box with a heading or a switch is the panel (its title, "Let participants send messages"), no group.
          if (g.querySelector('h1, h2, h3, [role="heading"], [role="switch"]')) break;
          const first = (g.innerText || '').split('\n').map((s) => s.trim()).find((l) => l && !ui.test(l));
          const name = first?.replace(/\s+\d{1,2}:\d{2}(?:\s?[ap]\.?\s?m\.?)?$/i, '').trim();
          if (name && !own.has(first) && name.length <= 80) return name;
        }
        return null;
      };
      const scan = () => {
        for (const el of document.querySelectorAll('[data-message-id]')) {
          const id = el.getAttribute('data-message-id');
          const text = (el.innerText || '').trim().slice(0, 2000);
          if (!id || !text || seen.get(id) === text) continue;
          seen.set(id, text);
          if (seen.size > 2000) seen.delete(seen.keys().next().value);
          q.push({ id, sender: sender(el), text });
          if (q.length > 500) q.shift();
        }
      };
      Object.defineProperty(window, key, { value: { q, scan }, enumerable: false });
      new MutationObserver(scan).observe(document.body, { childList: true, subtree: true, characterData: true });
      scan();
    }, key);
  },

  // null: the page itself was replaced (watch again). A frame that came (or was reloaded) since is watched from now on;
  // its messages get ids of their own (prefixed with the frame's host and path), so two frames never share one.
  async drainChat(page, key) {
    const out = [];
    for (const f of frames(page)) {
      let tag = 'frame';
      try { const u = new URL(f.url()); tag = `${u.host}${u.pathname}`.slice(0, 80); } catch {}
      const main = f === page.mainFrame();
      const got = await f.evaluate((key) => {
        const w = window[key];
        if (!w) return null;
        w.scan();
        return w.q.splice(0);
      }, key).catch(() => (main ? Promise.reject(new Error('the Meet page is gone')) : []));
      if (got === null) {
        if (main) return null;
        await this.watchFrame(f, key).catch(() => {});
        const first = await f.evaluate((key) => (window[key] ? (window[key].scan(), window[key].q.splice(0)) : []), key).catch(() => []);
        out.push(...first.map((m) => ({ ...m, id: `${tag}#${m.id}` })));
      } else out.push(...(main ? got : got.map((m) => ({ ...m, id: `${tag}#${m.id}` }))));
    }
    return out;
  },

  // The name the call shows for Bosun (a signed-in profile: the account's name, whatever `name` was asked for): the name
  // on our own tile, which is the one marked data-self-name, or (live Meet, 2026-11-02: no such mark) the one with the
  // "Backgrounds and effects" control only one's own tile has. A mark reading "You" is no name. null when not shown.
  async selfName(page) {
    return page.evaluate((own) => {
      const tile = [...document.querySelectorAll('[data-participant-id]')].find((t) => t.matches('[data-self-name]') || t.querySelector(`[data-self-name], ${own}`));
      if (!tile) return null;
      const mark = tile.matches('[data-self-name]') ? tile : tile.querySelector('[data-self-name]');
      const n = (x) => String(x || '').replace(/\s+/g, ' ').trim();
      return [n(tile.querySelector('span.notranslate')?.textContent), n(mark?.getAttribute('data-self-name'))]
        .find((x) => x && x.length <= 80 && !/^(?:you|du|sie|ich|me|vy|ty|ви|вы|ти|ты|я)$/i.test(x)) || null;
    }, OWN_TILE).catch(() => null);
  },

  async participants(page) {
    const n = await page.evaluate(() => new Set([...document.querySelectorAll('[data-participant-id]')].map((e) => e.getAttribute('data-participant-id'))).size).catch(() => 0);
    return n || null;
  },

  // In the call the microphone button is named after what it does ("Turn on microphone (ctrl + d)" while muted).
  setMic: (page, on) => setControl(page, { onLabel: LABEL.micOff, offLabel: LABEL.micOn, on, what: 'microphone', site: 'Meet', open: revealToolbar, reveal: revealToolbar }),
  // Who Meet shows as speaking: a participant's tile (data-participant-id; not ours, which carries data-self-name)
  // with a speaking mark: a non-zero data-audio-level, or one of the classes Meet's speaking animation has had (from
  // vexa, seen live 2025-2026; Meet renames them). Names are the tile's span.notranslate. Best effort: no mark, no
  // speaker.
  watchSpeakers: (page, key, opts) => watchSpeakers(page, key, MEET_SPEAKERS, opts),
  drainSpeakers,
  // Only through the button, whose name says the hand's state: Meet's shortcut toggles blindly (it would lower a hand
  // that is already up).
  setHand: (page, on) => setControl(page, { onLabel: LABEL.handUp, offLabel: LABEL.handDown, on, what: 'raised hand', site: 'Meet', open: revealToolbar }),

  async leave(page) {
    const b = button(page, LABEL.leave);
    if (await visible(b)) await b.first().click({ timeout: 5000 }).catch(() => {});
  },
};
