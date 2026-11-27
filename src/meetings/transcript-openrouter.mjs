// Live transcript of a meeting through OpenRouter's speech-to-text endpoint: the same audio as transcript.mjs (raw
// PCM, 16 kHz mono), cut into segments by a level detector here, each segment sent as a WAV file, the texts handed
// back as finals in the order the segments were said. No partials: the endpoint answers a whole file at a time.
//
//   POST https://openrouter.ai/api/v1/audio/transcriptions   Authorization: Bearer <key>
//     {model (default elevenlabs/scribe-v2), input_audio: {data: <base64 WAV>, format: wav},
//      response_format: verbose_json, timestamp_granularities: [word], provider: {zdr: true, data_collection: deny}}
//   -> {text, language, words: [{word, start, end}], usage: {seconds, cost}}
//
// No language is set: the model detects it per segment (the 3-letter codes it may send are made 2-letter where there
// is one, as ElevenLabs' realtime API sends them). Zero data retention: the provider preference zdr (asked for unless
// OPENROUTER_STT_ZDR=0) makes OpenRouter route the request only to endpoints that retain nothing, and refuse it
// (HTTP 404) if there is none for the model; status() reports it applied once a request was answered with it on.
//
// Segments: a pause of vad_silence_s ends one (a 20 ms frame is speech when its level after an 80 Hz high-pass is
// well above the quietest frame of the last few seconds, the noise floor: steady hum, music or noise is not speech);
// one longer than MAX_SEGMENT_SEC is cut at its quietest moment near that length, so a long monologue still comes as
// finals. A segment with less than MIN_SPEECH_SEC of speech in it is never sent (no silence is paid for, and no text
// is made up from it). Up to CONCURRENCY requests run at once; finals come in the order of their segments all the
// same. 429, 408 and 5xx answers (and a connection that fails) are tried again with
// a growing pause; an answer that another request would get the same (400, 401, 402, 403, 404) stops the transcript.
//
// Times (start_s, end_s) are seconds of meeting audio since the transcript started, from the words' times when the
// model sends them, else the segment's.
import { nodeDebugOn } from '../secrets.mjs';
import { providerFetch } from '../tenant-network.mjs';
import { PCM_RATE } from './audio.mjs';
import { readUpTo } from './speech.mjs';

export const OR_PATH = '/api/v1/audio/transcriptions';
export const OR_DEFAULT_MODEL = 'elevenlabs/scribe-v2';
// Node's own diagnostics (NODE_DEBUG=net, http, fetch, ...) print request headers: the key is not sent while it is set.
export const NODE_DEBUG_REFUSED = 'NODE_DEBUG is set (Node would log the request headers with the OpenRouter key); the operator has to switch it off';
const BYTES_PER_SEC = PCM_RATE * 2;
const FRAME_SEC = 0.02; // the level detector's step
const FRAME_BYTES = BYTES_PER_SEC * FRAME_SEC;
const VAD_SILENCE_SEC = 0.5; // a pause this long ends a segment (vad_silence_s, 0.2-3)
const MAX_SEGMENT_SEC = 15; // a segment is cut near this length, at its quietest moment in the last CUT_WINDOW_SEC
const CUT_WINDOW_SEC = 2;
const MIN_SPEECH_SEC = 0.3; // a segment with less speech than this is not sent
const PRE_ROLL_SEC = 0.25; // audio kept before the first loud frame (a word's soft start)
const TAIL_SEC = 0.3; // silence kept after the last loud frame
const MIN_LEVEL = 250; // int16 RMS (about -42 dBFS) below which a frame is never speech
const FLOOR_FACTOR = 3; // a frame is speech when it is this many times louder than the noise floor (about 10 dB)
const FLOOR_SEC = 5; // the noise floor: the quietest frame of the last FLOOR_SEC (in blocks of FLOOR_BLOCK_SEC)
const FLOOR_BLOCK_SEC = 0.5;
const CONCURRENCY = 3; // requests at once
const MAX_ATTEMPTS = 6; // tries of one segment (5 pauses: 1, 2, 4, 8, 16 s with retryMs 1000)
const REQUEST_MS = 30_000; // one request, answer included
const MAX_WAITING_SEC = 60; // speech waiting for a request; beyond it the oldest waiting segment is dropped
const DRAIN_MS = 5000; // at a stop, requests already sent get this long to answer
const MAX_ANSWER_BYTES = 1024 * 1024;
const FATAL = new Set([400, 401, 402, 403, 404]);

// The transcription URL for a base URL (https://openrouter.ai, or a test server).
export function transcriptionUrl(base) { return new URL(OR_PATH, base).href; }

// A WAV file (RIFF, 16-bit PCM, mono) around s16le samples.
export function wavFile(pcm, rate = PCM_RATE) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// A language as a 2-letter code where there is one ('eng' -> 'en'); a name ('english') or nonsense: null.
export function langCode(s) {
  if (typeof s !== 'string' || !/^[a-z]{2,3}$/i.test(s)) return null;
  try { return Intl.getCanonicalLocales(s.toLowerCase())[0]; } catch { return null; }
}

// Cuts PCM s16le 16 kHz mono into segments of speech. push(buf) as it comes; onSegment({pcm, start, end, speech})
// with times in seconds since the first byte; flush() ends the open segment (at a stop).
export class SpeechSegmenter {
  constructor({ silenceSec = VAD_SILENCE_SEC, maxSec = MAX_SEGMENT_SEC, minSpeechSec = MIN_SPEECH_SEC, onSegment }) {
    Object.assign(this, { silenceSec, maxSec, minSpeechSec, onSegment });
    this.rest = Buffer.alloc(0);
    this.frames = 0; // frames taken so far (the clock)
    this.mins = []; this.blockMin = Infinity; this.blockFrames = 0; // the noise floor: quietest level per block
    this.hp = { x: 0, y: 0, a: 1 / (1 + 2 * Math.PI * 80 * (1 / PCM_RATE)) }; // first-order 80 Hz high-pass
    this.pre = []; // the last frames before a segment opens: {buf, level}
    this.seg = null; // the open segment: {frames: [{buf, level, loud}], start (frame), speech (loud frames), quiet (frames since the last loud one)}
  }

  // A frame's level: RMS after the high-pass (hum and an offset are no speech).
  level(buf) {
    const hp = this.hp;
    let sum = 0;
    for (let i = 0; i < buf.length; i += 2) {
      const x = buf.readInt16LE(i);
      hp.y = hp.a * (hp.y + x - hp.x); hp.x = x;
      sum += hp.y * hp.y;
    }
    return Math.sqrt(sum / (buf.length / 2));
  }

  push(d) {
    this.rest = this.rest.length ? Buffer.concat([this.rest, d]) : d;
    let at = 0;
    while (this.rest.length - at >= FRAME_BYTES) { this.frame(this.rest.subarray(at, at + FRAME_BYTES)); at += FRAME_BYTES; }
    this.rest = Buffer.from(this.rest.subarray(at));
  }

  frame(buf) {
    const level = this.level(buf);
    this.blockMin = Math.min(this.blockMin, level);
    const loud = level > Math.max(MIN_LEVEL, Math.min(this.blockMin, ...this.mins) * FLOOR_FACTOR);
    if (++this.blockFrames >= FLOOR_BLOCK_SEC / FRAME_SEC) {
      this.mins.push(this.blockMin);
      if (this.mins.length > FLOOR_SEC / FLOOR_BLOCK_SEC) this.mins.shift();
      this.blockMin = Infinity; this.blockFrames = 0;
    }
    const f = { buf, level, loud };
    this.frames++;
    if (!this.seg) {
      if (!loud) { this.pre.push(f); if (this.pre.length > PRE_ROLL_SEC / FRAME_SEC) this.pre.shift(); return; }
      this.seg = { frames: this.pre, start: this.frames - 1 - this.pre.length, speech: 0, quiet: 0 };
      this.pre = [];
    }
    const s = this.seg;
    s.frames.push(f);
    if (loud) { s.speech++; s.quiet = 0; } else s.quiet++;
    if (s.quiet * FRAME_SEC >= this.silenceSec - 1e-9) return this.close(s.frames.length - s.quiet + Math.round(TAIL_SEC / FRAME_SEC));
    if (s.frames.length * FRAME_SEC >= this.maxSec - 1e-9) {
      // Cut at the quietest frame of the last CUT_WINDOW_SEC; what follows it opens the next segment.
      const from = s.frames.length - Math.round(CUT_WINDOW_SEC / FRAME_SEC);
      let cut = s.frames.length - 1;
      for (let i = s.frames.length - 1; i >= from; i--) if (s.frames[i].level < s.frames[cut].level) cut = i;
      this.close(cut + 1, true);
    }
  }

  // Ends the open segment after its first n frames; carry: the frames after them open the next one.
  close(n, carry = false) {
    const s = this.seg;
    this.seg = null;
    const kept = s.frames.slice(0, n), after = s.frames.slice(n);
    const speech = kept.filter((f) => f.loud).length * FRAME_SEC;
    if (speech >= this.minSpeechSec) {
      this.onSegment({ pcm: Buffer.concat(kept.map((f) => f.buf)), start: s.start * FRAME_SEC, end: (s.start + kept.length) * FRAME_SEC, speech });
    }
    if (carry && after.length) {
      this.seg = { frames: after, start: s.start + n, speech: after.filter((f) => f.loud).length, quiet: 0 };
      for (let i = after.length - 1; i >= 0 && !after[i].loud; i--) this.seg.quiet++;
    } else this.pre = after.slice(-Math.round(PRE_ROLL_SEC / FRAME_SEC));
  }

  flush() { if (this.seg) this.close(this.seg.frames.length - this.seg.quiet + Math.min(this.seg.quiet, Math.round(TAIL_SEC / FRAME_SEC))); }
}

// One meeting's live transcript through OpenRouter: the interface of LiveTranscript (transcript.mjs). source:
// {stream, stop(), exited}; on: {final(seg), stopped({reason, error})} (partial is never called). Stops by itself at
// the tenant's daily cap (reason daily-cap), on an answer that another request would get too (reason error), or when
// the audio ends (reason audio-ended). The cap counts the seconds of audio sent, so pauses between segments are free.
export class OpenRouterTranscript {
  // limits (tests): {concurrency, attempts, requestMs, maxSegmentSec, maxWaitingSec, drainMs}.
  constructor({ apiKey, baseUrl, socketPath, source, tenant, usage, on, model = OR_DEFAULT_MODEL, zdr = true, now = Date.now, retryMs = 1000, limits = {}, vadSilenceS = VAD_SILENCE_SEC }) {
    if (typeof vadSilenceS !== 'number' || !(vadSilenceS >= 0.2 && vadSilenceS <= 3)) throw new Error('vad_silence_s must be seconds from 0.2 to 3');
    Object.assign(this, { apiKey, baseUrl, socketPath, source, tenant, usage, on, model, zdr, now, retryMs, vadSilenceS });
    this.limits = { concurrency: CONCURRENCY, attempts: MAX_ATTEMPTS, requestMs: REQUEST_MS, maxSegmentSec: MAX_SEGMENT_SEC, maxWaitingSec: MAX_WAITING_SEC, drainMs: DRAIN_MS, ...limits };
    this.url = transcriptionUrl(baseUrl);
    this.segmenter = new SpeechSegmenter({ silenceSec: vadSilenceS, maxSec: this.limits.maxSegmentSec, onSegment: (s) => this.queue(s) });
    this.state = 'live'; // live | stopped (no connection to wait for)
    this.reason = null; this.error = null;
    this.startedAt = now();
    this.pos = 0; // seconds of audio taken from the source (the transcript's clock)
    this.heardAt = []; // [audio seconds, wall ms] per piece of audio taken, for the lag of finals and wallAt
    this.jobs = []; // segments in order, until their final is out: {seg, state: waiting | sending | done, answer, wall, ac}
    this.sending = 0;
    this.seq = 0;
    this.finals = [];
    this.verbose = true; // words and language asked for (verbose_json) until the model refuses them
    this.zeroRetention = zdr ? null : false; this.warnings = [];
    this.streamedSec = 0; this.droppedSec = 0;
    this.lags = []; this.requestLags = [];
  }

  start() {
    if (this.usage.left(this.tenant) <= 0) { this.stop('daily-cap'); return this; }
    if (nodeDebugOn()) { this.stop('error', NODE_DEBUG_REFUSED); return this; }
    this.source.stream.on('data', (d) => this.onAudio(d));
    this.source.stream.on('error', () => {});
    this.source.exited?.then(() => { if (this.state !== 'stopped') this.stop('audio-ended', this.source.error?.() || null); });
    this.saver = setInterval(() => this.usage.save(), 15_000);
    this.saver.unref?.();
    return this;
  }

  onAudio(d) {
    if (this.state === 'stopped') return;
    this.pos += d.length / BYTES_PER_SEC;
    this.heardAt.push([this.pos, this.now()]);
    // Two minutes of audio back is enough for any segment still waiting for its final.
    if (this.heardAt.length > 1000 && this.heardAt[0][0] < this.pos - 120) this.heardAt.splice(0, this.heardAt.findIndex(([s]) => s >= this.pos - 120));
    this.segmenter.push(d);
  }

  // A segment of speech: waits for a request. Too much waiting (OpenRouter slower than the meeting): the oldest
  // waiting segment goes, and that stretch gets no transcript.
  queue(seg) {
    if (this.state === 'stopped') return;
    this.jobs.push({ seg, state: 'waiting', wall: this.now() });
    const waiting = () => this.jobs.filter((j) => j.state === 'waiting');
    while (waiting().reduce((a, j) => a + j.seg.end - j.seg.start, 0) > this.limits.maxWaitingSec) {
      const j = waiting()[0];
      j.state = 'done'; j.answer = null;
      this.droppedSec += j.seg.end - j.seg.start;
      if (this.warnings.length < 5) this.warnings.push(`OpenRouter fell more than ${this.limits.maxWaitingSec} s behind: ${round(j.seg.end - j.seg.start)} s of audio got no transcript`);
    }
    this.release();
    this.pump();
  }

  pump() {
    while (this.state !== 'stopped' && this.sending < this.limits.concurrency) {
      const j = this.jobs.find((x) => x.state === 'waiting');
      if (!j) return;
      // The tenant's allowance is shared by its meetings: a segment is sent only if it still fits.
      const sec = j.seg.end - j.seg.start;
      if (this.usage.left(this.tenant) < sec) { this.stop('daily-cap'); return; }
      this.usage.add(this.tenant, sec);
      this.streamedSec += sec;
      j.state = 'sending';
      this.sending++;
      j.sent = this.send(j).finally(() => { this.sending--; this.release(); this.pump(); });
      if (this.usage.left(this.tenant) <= 0) { this.stop('daily-cap'); return; }
    }
  }

  // One segment's request, tried again on answers that may pass later. Sets j.answer (the JSON) and j.state done.
  async send(j) {
    const body = { model: this.model, input_audio: { data: wavFile(j.seg.pcm).toString('base64'), format: 'wav' } };
    for (let attempt = 1; ; attempt++) {
      if (this.state === 'stopped' && !this.draining) return;
      const verbose = this.verbose;
      const req = { ...body, ...(verbose ? { response_format: 'verbose_json', timestamp_granularities: ['word'] } : {}),
        ...(this.zdr ? { provider: { zdr: true, data_collection: 'deny' } } : {}) };
      let r, wait = null;
      try {
        r = await this.post(j, req);
      } catch (e) {
        if (this.state === 'stopped' && !this.draining) return;
        r = { status: 0, error: e.name === 'AbortError' ? `no answer within ${this.limits.requestMs / 1000} s` : String(e.cause?.code || e.message).slice(0, 200) };
      }
      if (r.status === 200 && r.json && typeof r.json.text === 'string') {
        if (this.zdr) this.zeroRetention = true;
        j.answer = r.json; j.state = 'done';
        return;
      }
      if (r.status === 200) r.error = 'an answer without text';
      const error = `HTTP ${r.status || '-'} from OpenRouter: ${r.error}`;
      // A model that takes no verbose_json: asked again without it (no words, no language).
      if (r.status === 400 && verbose) {
        this.verbose = false;
        if (this.warnings.length < 5) this.warnings.push(`no word times or language: ${error}`.slice(0, 300));
        continue;
      }
      if (FATAL.has(r.status)) { this.stop('error', error); return; }
      if (attempt >= this.limits.attempts) { this.stop('error', `${error} (${attempt} tries)`); return; }
      this.lastError = error;
      if (r.status === 429) wait = Number(r.retryAfter) * 1000 || null;
      await new Promise((ok) => { j.wake = ok; j.retry = setTimeout(ok, Math.min(30_000, wait ?? this.retryMs * 2 ** (attempt - 1))); });
    }
  }

  async post(j, req) {
    const ac = j.ac = new AbortController();
    const t = setTimeout(() => ac.abort(), this.limits.requestMs);
    const sent = this.now();
    try {
      const r = await providerFetch(this.url, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` }, body: JSON.stringify(req), signal: ac.signal,
      }, this.socketPath);
      const { buf } = await readUpTo(r, MAX_ANSWER_BYTES);
      const text = buf.toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (r.status === 200) { this.requestLags.push((this.now() - sent) / 1000); if (this.requestLags.length > 200) this.requestLags.shift(); }
      return { status: r.status, json, retryAfter: r.headers.get('retry-after'), error: String(json?.error?.message || text).replace(/\s+/g, ' ').slice(0, 300) };
    } finally { clearTimeout(t); }
  }

  // Finals of the segments answered, in their order: one still waiting for its answer holds back the ones after it.
  release() {
    while (this.jobs.length && this.jobs[0].state === 'done') {
      const j = this.jobs.shift();
      if (j.answer && (this.state !== 'stopped' || this.draining)) this.final(j);
    }
  }

  final({ seg, answer }) {
    const text = String(answer.text || '').trim();
    if (!text) return;
    const len = seg.end - seg.start;
    const words = Array.isArray(answer.words) ? answer.words.filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end <= len + 1) : [];
    const start = words.length ? seg.start + Math.min(len, Math.max(0, words[0].start)) : seg.start;
    const end = words.length ? Math.max(start, seg.start + Math.min(len, words.at(-1).end)) : seg.end;
    const lang = langCode(answer.language);
    // How long after its last word was heard the final arrived.
    const heard = this.wallAt(end);
    const lag = heard !== null ? (this.now() - heard) / 1000 : null;
    if (lag !== null) { this.lags.push(lag); if (this.lags.length > 200) this.lags.shift(); }
    const f = {
      seq: ++this.seq, start_s: round(start), end_s: round(end), text, final: true, ...(lang ? { lang } : {}),
      at: new Date(this.now()).toISOString(), ...(lag !== null ? { lag_s: round(lag) } : {}),
    };
    this.finals.push(f);
    if (this.finals.length > 5000) this.finals.shift();
    this.on.final?.(f);
  }

  // When (wall clock, ms) the audio at `sec` seconds of the transcript was taken from the capture; null when that is
  // no longer known.
  wallAt(sec) {
    const i = this.heardAt.findIndex(([s]) => s >= sec - 1e-6);
    if (i < 0) return this.heardAt.length ? this.heardAt.at(-1)[1] : null;
    const [s, w] = this.heardAt[i];
    return i === 0 && sec < s - 1 ? null : w - (s - sec) * 1000;
  }

  // Ends the transcript and the audio capture. reason: left | opted-out | stopped | daily-cap | error | audio-ended ...
  // Segments already sent still become finals (within DRAIN_MS), unless discard or an error; audio not sent yet,
  // the open segment included, gets none.
  async stop(reason, error = null, { discard = false } = {}) {
    if (this.state === 'stopped') return this.stopping;
    this.state = 'stopped';
    this.reason = reason;
    this.error = error;
    clearInterval(this.saver);
    for (const j of this.jobs) if (j.state === 'waiting') { j.state = 'done'; j.answer = null; }
    const sent = this.jobs.filter((j) => j.state === 'sending');
    const abort = () => { for (const j of sent) { clearTimeout(j.retry); j.wake?.(); j.ac?.abort(); } };
    let drained = Promise.resolve();
    if (sent.length && !discard && reason !== 'error') {
      this.draining = true;
      let timer;
      drained = Promise.race([Promise.allSettled(sent.map((j) => j.sent)), new Promise((ok) => { timer = setTimeout(ok, this.limits.drainMs); })])
        .finally(() => { clearTimeout(timer); this.draining = false; abort(); this.jobs = []; });
    } else { abort(); this.jobs = []; }
    this.usage.save();
    this.stopping = Promise.all([drained, Promise.resolve(this.source.stop?.()).catch(() => {})]).then(() => {
      this.on.stopped?.({ reason, ...(error ? { error } : {}) });
    });
    return this.stopping;
  }

  // Finals with seq > since.
  since(since = 0) { return this.finals.filter((f) => f.seq > since); }

  // Forgets every final (an opt-out deletes them with the recording).
  clear() { this.finals = []; }

  status() {
    const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
    return {
      state: this.state, ...(this.reason ? { reason: this.reason } : {}), ...(this.error ? { error: this.error } : {}),
      backend: 'openrouter', model: this.model, vad_silence_s: this.vadSilenceS, zero_retention: this.zeroRetention, ...(this.warnings.length ? { warnings: this.warnings } : {}),
      segments: this.seq, streamed_min: round(this.streamedSec / 60), today_min: round(this.usage.used(this.tenant) / 60), daily_cap_min: round(this.usage.capSec / 60),
      ...(this.droppedSec ? { dropped_min: round(this.droppedSec / 60) } : {}),
      ...(this.lags.length ? { final_lag_s: { avg: round(avg(this.lags)), max: round(Math.max(...this.lags)) } } : {}),
      ...(this.requestLags.length ? { request_s: { avg: round(avg(this.requestLags)), max: round(Math.max(...this.requestLags)) } } : {}),
      started_at: new Date(this.startedAt).toISOString(),
    };
  }
}

const round = (x) => Math.round(x * 100) / 100;
