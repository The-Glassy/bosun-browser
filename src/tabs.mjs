// Tabs of an agent's session (session_open): the pages its context opens beside the first one (popups,
// target=_blank), which of them the page tools act on (s.page, the selected tab), the JavaScript dialogs they open,
// and per tab a bounded log of console messages and network requests that is only ever read (console_messages,
// network_requests): no bodies, no headers but content-type, masked on the way out as read masks.
// Sessions Bosun opens for itself (keepalive visits, meetings) have no Tabs: their popups and dialogs are handled as
// before (popups over the cap closed, dialogs dismissed by Playwright at once).
import { maskText, maskUrl, sensitiveValues } from './redact.mjs';

export const CONSOLE_PER_TAB = 500;
export const NETWORK_PER_TAB = 1000;
export const CLOSED_TABS_KEPT = 4; // closed tabs whose logs are still listed
export const TEXT_MAX = 1000; // console text per entry, after masking
const TEXT_KEEP = 4096; // console text and URLs kept per entry until read
const RAW_TEXT_MAX = 32 * 1024; // discard an oversized value whole, so a cut can't expose a credential prefix
const DIALOG_TEXT_MAX = 1000;
const NOTICES_MAX = 50;
const PENDING_MAX = 2000; // requests without an answer yet, per tab
export const LEVELS = ['debug', 'info', 'warning', 'error'];
// Static resources network_requests leaves out by default when they loaded fine.
const STATIC = new Set(['image', 'font', 'stylesheet', 'media', 'script', 'manifest', 'texttrack']);

const levelOf = (type) => (type === 'error' || type === 'assert' || type === 'pageerror' ? 'error'
  : type === 'warning' || type === 'warn' ? 'warning' : type === 'debug' || type === 'trace' ? 'debug' : 'info');
const clip = (s, n) => String(s ?? '').slice(0, n);
const LONG_VALUE = '[omitted: long diagnostic value]';
const bounded = (s) => s.length <= TEXT_KEEP ? s : LONG_VALUE;
const maskDiagnostic = (text, values = []) => maskText(text, values)
  .replace(/(?:https?|wss?|socks5|blob:https?):\/\/[^\s<>"']+/gi, (url) => maskUrl(url, values, Infinity));

class Ring {
  constructor(max) { this.max = max; this.items = []; this.dropped = 0; }
  push(x) { this.items.push(x); if (this.items.length > this.max) { this.items.shift(); this.dropped++; } }
  // Whether entries after seq were dropped to make room.
  lost(seq) { return this.dropped > 0 && (this.items[0]?.seq ?? Infinity) > seq + 1; }
}

const coded = (code, message) => Object.assign(new Error(message), { code });

export class Tabs {
  // s: the session (s.page is the selected tab). dialogTimeoutMs: how long a dialog waits for handle_dialog.
  // scrub: takes the session's secrets out of a text (stores/index.mjs SecretGuard), before it is cut.
  constructor(s, { dialogTimeoutMs, scrub = (x) => x }) {
    this.s = s;
    this.dialogTimeoutMs = dialogTimeoutMs;
    this.scrub = scrub;
    this.open = []; // in the order they opened
    this.closed = [];
    this.notices = [];
    this.droppedNotices = 0;
    this.n = 0;
    this.dialogSeq = 0;
    this.consoleSeq = 0;
    this.networkSeq = 0;
  }

  get count() { return this.open.length; }
  of(page) { return this.open.find((t) => t.page === page) ?? null; }
  byId(id) { return this.open.find((t) => t.id === id) ?? null; }
  get current() { return this.of(this.s.page); }
  indexOf(t) { const i = this.open.indexOf(t); return i < 0 ? null : i; }
  at(index) {
    const t = Number.isInteger(index) ? this.open[index] : null;
    if (!t) throw coded('NO_TAB', `no tab ${index}; this session has tabs 0–${this.open.length - 1} (tabs list shows them)`);
    return t;
  }
  pages() { return this.open.map((t) => t.page); }
  // Pages that can be looked into now: a page with an open dialog answers no evaluation until the dialog is gone.
  idlePages() { return this.open.filter((t) => !t.dialog && !t.answering).map((t) => t.page); }

  safeText(text, values = []) {
    if (this.s.hideTabText) return '[masked]';
    const raw = String(text ?? '');
    return raw.length <= RAW_TEXT_MAX ? maskDiagnostic(this.scrub(raw), values) : LONG_VALUE;
  }

  safeUrl(url, values = [], max = 2000) {
    if (this.s.hideTabText) return '[masked]';
    const raw = String(url ?? '');
    return raw.length <= RAW_TEXT_MAX ? maskUrl(this.scrub(raw), values, max) : LONG_VALUE;
  }

  // Starts following page as a tab.
  add(page, opener = null) {
    const t = { id: ++this.n, page, opener, dialog: null, answering: 0, revision: 0, waiters: new Set(), console: new Ring(CONSOLE_PER_TAB), network: new Ring(NETWORK_PER_TAB), pending: new Map(), url: '' };
    this.open.push(t);
    this.watch(t, page);
    return t;
  }

  // The tab's page was replaced (sessions.mjs recover): the tab and its logs stay, the new page is followed.
  replace(t, page) {
    if (!t) return;
    if (t.dialog) this.settle(t, t.dialog, false, null, 'replaced');
    t.pending.clear();
    t.page = page;
    this.watch(t, page);
  }

  remove(t) {
    const i = this.open.indexOf(t);
    if (i < 0) return;
    this.open.splice(i, 1);
    try { t.url = this.s.handoff ? '' : this.safeUrl(t.page.url(), t.values); } catch {}
    if (t.dialog) { clearTimeout(t.dialog.timer); t.dialog = null; }
    t.pending.clear();
    this.closed.push(t);
    while (this.closed.length > CLOSED_TABS_KEPT) this.closed.shift();
  }

  watch(t, page) {
    // While a human has the session (handoff) nothing is logged: what they type must not reach the agent through a
    // page that echoes it (console, a GET form's URL). The log says how much it left out.
    const mine = () => {
      if (t.page !== page || this.s.disposed || !this.open.includes(t)) return false;
      if (this.s.handoff) { t.skipped = (t.skipped ?? 0) + 1; return false; }
      if (t.skipped) { this.log(t, { level: 'info', type: 'bosun', text: `${t.skipped} console messages and requests during a human handoff were not recorded`, src: null }); t.skipped = 0; }
      return true;
    };
    page.on('framenavigated', () => {
      if (t.page !== page) return;
      t.revision++;
    });
    page.on('dialog', (d) => this.onDialog(t, page, d));
    page.on('console', (m) => {
      if (!mine()) return;
      let text = '', type = 'log', loc = null;
      try { text = m.text(); type = m.type(); loc = m.location(); } catch {}
      this.log(t, { level: levelOf(type), type, text: bounded(this.safeText(text)), src: loc?.url ? { url: bounded(this.safeUrl(loc.url, [], Infinity)), line: loc.lineNumber } : null });
    });
    page.on('pageerror', (e) => {
      if (mine()) this.log(t, { level: 'error', type: 'pageerror', text: bounded(this.safeText(e?.message ?? e)), src: null });
    });
    page.on('request', (r) => {
      if (!mine()) return;
      let e;
      try { e = { seq: ++this.networkSeq, at: Date.now(), tab: t.id, method: bounded(this.safeText(r.method())), url: bounded(this.safeUrl(r.url(), [], Infinity)), type: r.resourceType(), state: 'pending' }; } catch { return; }
      t.network.push(e);
      t.pending.set(r, e);
      if (t.pending.size > PENDING_MAX) t.pending.delete(t.pending.keys().next().value);
    });
    page.on('response', (res) => {
      const r = res.request();
      if (this.s.handoff) { t.pending.delete(r); return; }
      const e = t.pending.get(r);
      if (!e) return;
      try {
        e.status = res.status();
        const h = res.headers();
        if (h['content-type']) e.content_type = bounded(this.safeText(h['content-type'].split(';', 1)[0].trim()));
        const n = Number(h['content-length']);
        if (h['content-length'] !== undefined && Number.isSafeInteger(n) && n >= 0) e.size = n;
      } catch {}
    });
    page.on('requestfinished', (r) => {
      const e = t.pending.get(r);
      if (!e) return;
      t.pending.delete(r);
      if (this.s.handoff) return;
      e.state = 'done';
      e.ms = Date.now() - e.at;
      if (e.size === undefined) r.sizes().then((z) => { if (Number.isSafeInteger(z?.responseBodySize) && z.responseBodySize >= 0) e.size = z.responseBodySize; }, () => {});
    });
    page.on('requestfailed', (r) => {
      const e = t.pending.get(r);
      if (!e) return;
      t.pending.delete(r);
      if (this.s.handoff) return;
      e.state = 'failed';
      e.ms = Date.now() - e.at;
      try { e.error = bounded(this.safeText(r.failure()?.errorText || 'failed')); } catch { e.error = 'failed'; }
    });
  }

  log(t, x) { t.console.push({ seq: ++this.consoleSeq, at: Date.now(), tab: t.id, ...x }); }

  // A dialog waits for handle_dialog (or dialogTimeoutMs). Where nobody can answer one it is answered at once, as the
  // driver did before 0.30 (atOnce): while a human has the session (the live view does not show the browser's
  // dialogs) and while a macro runs (its steps cannot answer one).
  onDialog(t, page, d) {
    let type = 'alert';
    try { type = d.type(); } catch {}
    // The driver's own answer: a page's "leave this page?" prompt is accepted, so the navigation or close that
    // raised it goes on (dismissing it would keep a person or a macro on the page for good); anything else is dismissed.
    const leave = type === 'beforeunload';
    const atOnce = () => { (leave ? d.accept() : d.dismiss()).catch(() => {}); };
    if (this.s.disposed || t.page !== page || t.dialog) return atOnce();
    if (this.s.handoff) {
      // What a dialog says while a human works may be what they typed: neither its text nor its default is kept.
      atOnce();
      this.notice({ event: leave ? 'dialog_accepted' : 'dialog_dismissed', tab: t, type,
        reason: `a human had the session (handoff): ${leave ? 'a leave prompt is accepted then, so the page could be left' : 'dialogs are dismissed then, unread'}` });
      return;
    }
    let message = '', def = '';
    try { message = d.message(); if (type === 'prompt') def = d.defaultValue(); } catch {}
    const shown = (v, max) => clip(this.safeText(v, t.values), max);
    const info = { type, message: shown(message, DIALOG_TEXT_MAX), ...(type === 'prompt' ? { default_value: shown(def, 200) } : {}), untrusted: true };
    if (this.s.macroRun) {
      atOnce();
      this.notice({ event: leave ? 'dialog_accepted' : 'dialog_dismissed', tab: t, ...info,
        reason: `a macro was running: ${leave ? 'a leave prompt is accepted then' : 'dialogs are dismissed then'} (macro steps cannot answer one)` });
      return;
    }
    const x = t.dialog = { id: ++this.dialogSeq, d, info, at: Date.now(), reported: false };
    // Unanswered: dismissed, but a leave prompt accepted (the navigation the agent asked for goes on, as before 0.30).
    x.timer = setTimeout(() => this.settle(t, x, leave, null, 'timeout'), this.dialogTimeoutMs);
    x.timer.unref?.();
    this.notice({ event: 'dialog_opened', tab: t, dialog: x });
    for (const w of [...t.waiters]) w(x);
  }

  // Resolves with the dialog once one opens on tab t; cancel() stops waiting.
  dialogOpened(t) {
    let fn;
    const promise = new Promise((r) => { fn = r; t.waiters.add(fn); });
    return { promise, cancel: () => t.waiters.delete(fn) };
  }

  // The sensitive field values of tab t's page as they are now (what read masks), for the text of a dialog the page
  // may open next: once it is open the page answers nothing. Kept as they were when the page does not answer in time.
  async refresh(t, ms = 1000) {
    if (!t || t.dialog || t.answering || !this.open.includes(t)) return;
    const page = t.page;
    let timer;
    const v = await Promise.race([sensitiveValues(page).catch(() => null), new Promise((r) => { timer = setTimeout(() => r(null), ms); })]);
    clearTimeout(timer);
    if (v && t.page === page) t.values = v;
  }

  // Answers dialog x of tab t (once). why: 'agent' (handle_dialog), 'timeout', 'replaced', 'closed'.
  async settle(t, x, accept, text, why) {
    if (t.dialog !== x) return false;
    t.dialog = null;
    t.answering++;
    clearTimeout(x.timer);
    try {
      if (accept) await x.d.accept(x.info.type === 'prompt' ? (text ?? x.d.defaultValue()) : undefined);
      else await x.d.dismiss();
    } catch {} finally { t.answering--; }
    if (why === 'timeout') {
      this.notice({ event: accept ? 'dialog_accepted' : 'dialog_dismissed', tab: t, dialog_id: x.id, ...x.info,
        reason: `nobody answered it within ${Math.round(this.dialogTimeoutMs / 1000)} s (handle_dialog)${accept ? ': a leave prompt is accepted then' : ''}` });
    }
    return true;
  }

  // The dialog handle_dialog answers: the selected tab's, else the one that opened first in another tab.
  pendingDialog() {
    const cur = this.current;
    if (cur?.dialog) return [cur, cur.dialog];
    const t = this.open.filter((x) => x.dialog).sort((a, b) => a.dialog.at - b.dialog.at)[0];
    return t ? [t, t.dialog] : [null, null];
  }

  // What the dialog x says, for a result or an error.
  describe(t, x) {
    const left = Math.max(0, Math.round((x.at + this.dialogTimeoutMs - Date.now()) / 1000));
    const { message, default_value, ...info } = x.info;
    return { tab: this.indexOf(t), dialog_id: x.id, ...info, message: clip(this.safeText(message, t.values), DIALOG_TEXT_MAX),
      ...(default_value !== undefined ? { default_value: clip(this.safeText(default_value, t.values), 200) } : {}), dismissed_in_sec: left };
  }

  notice(n) {
    this.notices.push(n);
    if (this.notices.length > NOTICES_MAX) { this.notices.shift(); this.droppedNotices++; }
  }

  // Notices since the last result of this session, as the agent reads them (tab indexes as they are now, URLs
  // masked). Empty when there are none.
  drain() {
    const out = [];
    const where = (t) => (this.indexOf(t) ?? 'closed');
    for (const n of this.notices.splice(0)) {
      if (n.event === 'dialog_opened') {
        const t = n.tab, x = n.dialog;
        if (x.reported || t.dialog !== x) continue; // answered, or its end is a notice of its own
        x.reported = true;
        out.push({ event: 'dialog_opened', ...this.describe(t, x), next: 'answer it with handle_dialog (accept true or false); page tools on this tab wait for that' });
      } else if (n.event === 'tab_opened') {
        const t = n.tab;
        if (this.indexOf(t) === null) continue;
        let url = '';
        try { if (!n.human) url = t.page.url(); } catch {}
        out.push({ event: 'tab_opened', tab: this.indexOf(t), ...(url ? { url: this.safeUrl(url) } : {}), ...(t.opener && this.byId(t.opener) ? { opened_by: this.indexOf(this.byId(t.opener)) } : {}), next: `tabs { action: "select", index: ${this.indexOf(t)} } to work in it` });
      } else if (n.event === 'tab_closed') {
        out.push({ event: 'tab_closed', ...(n.url ? { url: this.safeUrl(n.url) } : {}), ...(n.selected ? { selected: where(n.selected) } : {}), ...(n.reason ? { reason: n.reason } : {}) });
      } else if (n.event === 'dialog_dismissed' || n.event === 'dialog_accepted') {
        const { event, tab, ...rest } = n;
        if (rest.message !== undefined) rest.message = clip(this.safeText(rest.message, tab.values), DIALOG_TEXT_MAX);
        if (rest.default_value !== undefined) rest.default_value = clip(this.safeText(rest.default_value, tab.values), 200);
        out.push({ event, tab: where(tab), ...rest });
      } else out.push(n);
    }
    if (this.droppedNotices) { out.unshift({ event: 'notices_dropped', count: this.droppedNotices }); this.droppedNotices = 0; }
    return out;
  }

  // The tab list as tabs and sessions show it.
  async list() {
    return Promise.all(this.open.map(async (t, index) => {
      const p = t.page;
      const inspected = t.dialog || t.answering ? null : await Promise.race([
        Promise.all([p.title(), sensitiveValues(p)]).catch(() => null),
        new Promise((r) => setTimeout(() => r(null), 1500).unref?.()),
      ]);
      if (inspected) t.values = inspected[1];
      return {
        index, url: this.safeUrl(p.url(), t.values), title: inspected ? clip(this.safeText(inspected[0], t.values), 300) : '',
        ...(p === this.s.page ? { selected: true } : {}),
        ...(t.opener && this.byId(t.opener) ? { opened_by: this.indexOf(this.byId(t.opener)) } : {}),
        ...(t.dialog ? { dialog: t.dialog.info.type } : {}),
      };
    }));
  }

  // console_messages: entries after since, at level or above, from every tab (or tab), oldest first; values: what
  // to mask besides secret formats (the pages' sensitive field values).
  consoleSince({ since = 0, level = 'info', tab = null, limit = 100 }, values = []) {
    const min = LEVELS.indexOf(level);
    const tabs = this.select(tab);
    const all = tabs.flatMap((t) => t.console.items).filter((e) => e.seq > since && LEVELS.indexOf(e.level) >= min).sort((a, b) => a.seq - b.seq);
    const where = (id) => this.indexOf(this.byId(id)) ?? 'closed';
    const entries = all.slice(0, limit).map((e) => ({
      seq: e.seq, at: new Date(e.at).toISOString(), tab: where(e.tab), level: e.level, ...(e.type !== e.level && e.type !== 'log' ? { type: e.type } : {}),
      text: clip(this.safeText(e.text, values), TEXT_MAX),
      ...(e.src ? { source: `${this.safeUrl(e.src.url, values, 300)}${Number.isInteger(e.src.line) ? `:${e.src.line + 1}` : ''}` } : {}),
    }));
    const note = this.s.engine === 'patchright' ? { note: 'patchright keeps the console API off (pages could detect it), so what page scripts log and their uncaught errors are not seen; only the browser\'s own messages (failed loads) are. Use engine chromium to see them.' } : {};
    return { last_seq: this.consoleSeq, ...note, entries, ...(all.length > limit ? { more: true, next: `call again with since: ${entries.at(-1).seq}` } : {}), ...(tabs.some((t) => t.console.lost(since)) ? { dropped: 'older entries were dropped (each tab keeps the last 500)' } : {}) };
  }

  // network_requests: requests that started after since, from every tab (or tab), oldest first. filter: a piece of
  // the (masked) URL; static: also images, fonts, scripts, styles that loaded fine.
  networkSince({ since = 0, filter = null, tab = null, limit = 100, statics = false }, values = []) {
    const tabs = this.select(tab);
    const f = filter ? filter.toLowerCase() : null;
    const where = (id) => this.indexOf(this.byId(id)) ?? 'closed';
    const all = tabs.flatMap((t) => t.network.items).filter((e) => e.seq > since).sort((a, b) => a.seq - b.seq)
      .filter((e) => statics || !(e.state === 'done' && STATIC.has(e.type) && e.status < 400))
      .map((e) => ({ e, url: this.safeUrl(e.url, values) }))
      .filter((x) => !f || x.url.toLowerCase().includes(f));
    const entries = all.slice(0, limit).map(({ e, url }) => ({
      seq: e.seq, at: new Date(e.at).toISOString(), tab: where(e.tab), method: clip(this.safeText(e.method, values), 40), url, type: e.type, state: e.state,
      ...(e.status !== undefined ? { status: e.status } : {}), ...(e.content_type ? { content_type: clip(this.safeText(e.content_type, values), 100) } : {}),
      ...(e.size !== undefined ? { size: e.size } : {}), ...(e.ms !== undefined ? { ms: e.ms } : {}), ...(e.error ? { error: clip(this.safeText(e.error, values), 200) } : {}),
    }));
    return { last_seq: this.networkSeq, entries, ...(all.length > limit ? { more: true, next: `call again with since: ${entries.at(-1).seq}` } : {}), ...(tabs.some((t) => t.network.lost(since)) ? { dropped: 'older entries were dropped (each tab keeps the last 1000)' } : {}) };
  }

  select(tab) {
    if (tab === null || tab === undefined) return [...this.open, ...this.closed];
    return [this.at(tab)];
  }

  // Session closed: nothing waits any more.
  close() {
    for (const t of this.open) {
      if (t.dialog) { clearTimeout(t.dialog.timer); t.dialog.d.dismiss().catch(() => {}); t.dialog = null; }
      t.waiters.clear();
    }
  }
}

// The error a page tool gets while a dialog is open on the selected tab.
export function dialogOpenError(tabs, t, x) {
  const d = tabs.describe(t, x);
  return coded('DIALOG_OPEN', `a ${d.type} dialog is open on this tab: answer it with handle_dialog first (without an answer it is dismissed in ${d.dismissed_in_sec} s)`);
}
