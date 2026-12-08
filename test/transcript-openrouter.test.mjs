// The live transcript through OpenRouter (src/meetings/transcript-openrouter.mjs) against a local stand-in for its
// transcription endpoint: the level detector's segments (pauses, the length cap, no silence or steady tone sent), the
// WAV around each segment, the request (key, model, zero retention), finals in the order of their segments while
// requests run at once, answers tried again (429, 5xx) and the ones that stop it (401, 402), the daily cap. One test
// calls the real OpenRouter API, only with OPENROUTER_API_KEY set (a few seconds of audio).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { PassThrough } from 'stream';
import { fileURLToPath } from 'url';
import { OpenRouterTranscript, SpeechSegmenter, wavFile, langCode, OR_PATH, OR_DEFAULT_MODEL } from '../src/meetings/transcript-openrouter.mjs';
import { TranscriptUsage } from '../src/meetings/transcript.mjs';
import { parseWav } from '../src/meetings/speech.mjs';
import { loadConfig } from '../src/config.mjs';
import { providerTargets, workerConfig } from '../src/tenant-sandbox.mjs';
import { Meetings } from '../src/meetings/index.mjs';
import { tonePcm, toneWav } from './fakeelevenlabs.mjs';
import { tmpDir, until } from './helpers.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const KEY = 'or-test-key-0123456789';
const silence = (sec) => Buffer.alloc(Math.round(sec * 16000) * 2);
const quietTone = (sec) => toneWav(sec, { rate: 16000, amp: 0.02 }).subarray(44);

// The stand-in: answer(req, n) per request (n from 1) -> {status, json, delayMs, headers}; requests are kept.
async function startFakeOpenRouter(answer) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      const r = { method: req.method, url: req.url, headers: req.headers, json: JSON.parse(body || 'null') };
      requests.push(r);
      const a = await answer(r, requests.length);
      if (a.delayMs) await new Promise((ok) => setTimeout(ok, a.delayMs));
      res.writeHead(a.status ?? 200, { 'content-type': 'application/json', ...(a.headers || {}) });
      res.end(JSON.stringify(a.json ?? {}));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { base: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((ok) => { server.closeAllConnections(); server.close(ok); }) };
}

const servers = [];
after(async () => { await Promise.all(servers.map((s) => s.close())); });
async function fake(answer) { const s = await startFakeOpenRouter(answer); servers.push(s); return s; }

// A source the test writes PCM into.
function source() {
  const stream = new PassThrough();
  let done;
  const exited = new Promise((r) => { done = r; });
  return { stream, exited, error: () => null, stopped: false, async stop() { this.stopped = true; stream.end(); done(true); } };
}
const usage = (capMin = 60) => new TranscriptUsage({ file: path.join(tmpDir(), 'u.json'), tz: 'Europe/Vienna', capMin });
function live(or, opts = {}) {
  const ev = { final: [], stopped: [] };
  const src = source();
  const t = new OpenRouterTranscript({
    apiKey: KEY, baseUrl: or.base, source: src, tenant: 'alice', usage: opts.usage || usage(), retryMs: 20, zdr: opts.zdr ?? true,
    limits: opts.limits, ...(opts.model ? { model: opts.model } : {}),
    on: { final: (s) => ev.final.push(s), stopped: (s) => ev.stopped.push(s) },
  });
  return { t: t.start(), ev, src };
}
// Speech (tone) of these lengths, each after `gap` s of silence, and silence after the last.
const talk = (lens, gap = 1) => Buffer.concat([...lens.flatMap((s) => [silence(gap), tonePcm(s)]), silence(gap)]);
const segmentsOf = (pcm, opts = {}) => {
  const out = [];
  const s = new SpeechSegmenter({ ...opts, onSegment: (x) => out.push(x) });
  for (let i = 0; i < pcm.length; i += 3200) s.push(pcm.subarray(i, i + 3200)); // 100 ms pieces, like the capture
  return { out, s };
};
const near = (a, b, d = 0.05) => assert.ok(Math.abs(a - b) <= d, `${a} is not ${b} ± ${d}`);

test('a WAV header around the PCM: 16-bit mono at 16 kHz, lengths right', () => {
  const pcm = tonePcm(0.5);
  const wav = wavFile(pcm);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  const p = parseWav(wav);
  assert.equal(p.rate ?? p.sampleRate, 16000);
  assert.equal(p.channels, 1);
  assert.ok(wav.subarray(44).equals(pcm));
});

test('language codes: 3 letters made 2 where there is one, names and nonsense dropped', () => {
  assert.equal(langCode('eng'), 'en');
  assert.equal(langCode('ukr'), 'uk');
  assert.equal(langCode('de'), 'de');
  assert.equal(langCode('english'), null);
  assert.equal(langCode(null), null);
});

test('segments: a pause ends one, with a little audio before and after the speech', () => {
  const { out } = segmentsOf(talk([1, 2]));
  assert.equal(out.length, 2);
  near(out[0].start, 0.75); near(out[0].end, 2.3);
  near(out[1].start, 2.75); near(out[1].end, 5.3);
  near(out[0].speech, 1, 0.06); near(out[1].speech, 2, 0.06);
  assert.equal(out[0].pcm.length, Math.round((out[0].end - out[0].start) * 32000));
});

test('segments: vad_silence_s decides which pause ends one', () => {
  const pcm = Buffer.concat([silence(1), tonePcm(1), silence(0.7), tonePcm(1), silence(2)]);
  assert.equal(segmentsOf(pcm, { silenceSec: 0.5 }).out.length, 2);
  assert.equal(segmentsOf(pcm, { silenceSec: 1 }).out.length, 1);
});

test('segments: a long monologue is cut near the cap; nothing is lost between the pieces', () => {
  // Speech with short breaths (0.2 s, shorter than the pause that ends a segment) for 44 s.
  const pcm = Buffer.concat([silence(1), ...Array.from({ length: 40 }, () => Buffer.concat([tonePcm(0.9), silence(0.2)])), silence(1)]);
  const { out } = segmentsOf(pcm, { maxSec: 15 });
  assert.ok(out.length >= 3 && out.length <= 4, `${out.length} segments`);
  near(out[0].start, 0.75); near(out.at(-1).end, 45.1, 0.25);
  for (const s of out) assert.ok(s.end - s.start <= 15.01);
  for (let i = 1; i < out.length; i++) near(out[i].start, out[i - 1].end, 0.001);
});

test('segments: silence, a click and a steady quiet tone are never sent; the open one comes at flush', () => {
  assert.equal(segmentsOf(silence(5)).out.length, 0);
  assert.equal(segmentsOf(Buffer.concat([silence(1), tonePcm(0.1), silence(2)])).out.length, 0);
  assert.equal(segmentsOf(quietTone(8)).out.length, 0);
  const { out, s } = segmentsOf(Buffer.concat([silence(1), tonePcm(1)]));
  assert.equal(out.length, 0);
  s.flush();
  assert.equal(out.length, 1);
});

test('the request: key, model, the segment as base64 WAV, zero retention asked for; the final with word times and language', async () => {
  const or = await fake(() => ({ json: { text: ' Hello Misha. ', language: 'eng', words: [{ word: 'Hello', start: 0.3, end: 0.6 }, { word: 'Misha.', start: 0.7, end: 1.1 }] } }));
  const { t, ev, src } = live(or);
  src.stream.write(talk([1]));
  await until(() => ev.final.length === 1);
  const r = or.requests[0];
  assert.equal(r.method, 'POST');
  assert.equal(r.url, OR_PATH);
  assert.equal(r.headers.authorization, `Bearer ${KEY}`);
  assert.equal(r.json.model, OR_DEFAULT_MODEL);
  assert.equal(r.json.input_audio.format, 'wav');
  const wav = Buffer.from(r.json.input_audio.data, 'base64');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  near((wav.length - 44) / 32000, 1.55);
  assert.deepEqual(r.json.provider, { zdr: true, data_collection: 'deny' });
  assert.equal(r.json.response_format, 'verbose_json');
  const f = ev.final[0];
  assert.equal(f.seq, 1); assert.equal(f.text, 'Hello Misha.'); assert.equal(f.final, true); assert.equal(f.lang, 'en');
  near(f.start_s, 0.75 + 0.3); near(f.end_s, 0.75 + 1.1);
  const s = t.status();
  assert.equal(s.backend, 'openrouter'); assert.equal(s.model, OR_DEFAULT_MODEL); assert.equal(s.zero_retention, true);
  assert.equal(s.segments, 1); assert.ok(s.request_s.avg >= 0);
  await t.stop('left');
  assert.deepEqual(ev.stopped, [{ reason: 'left' }]);
  assert.equal(src.stopped, true);
});

test('zero retention off: not asked for and reported false; another model; no words: the segment\'s times', async () => {
  const or = await fake(() => ({ json: { text: 'Hi.' } }));
  const { t, ev, src } = live(or, { zdr: false, model: 'openai/whisper-1' });
  src.stream.write(talk([1]));
  await until(() => ev.final.length === 1);
  assert.equal(or.requests[0].json.provider, undefined);
  assert.equal(or.requests[0].json.model, 'openai/whisper-1');
  near(ev.final[0].start_s, 0.75); near(ev.final[0].end_s, 2.3);
  assert.equal(ev.final[0].lang, undefined);
  assert.equal(t.status().zero_retention, false);
  await t.stop('left');
});

test('requests at once, finals in the order of their segments', async () => {
  let open = 0, most = 0;
  // Requests on separate connections may reach the stand-in in any order: each answer names its segment by the size
  // of its audio (the segments get longer one by one), not by when it arrived.
  const or = await fake(async (r, n) => {
    open++; most = Math.max(most, open);
    // The first answer comes last.
    await new Promise((ok) => setTimeout(ok, n === 1 ? 400 : 50));
    open--;
    return { json: { text: String(Buffer.from(r.json.input_audio.data, 'base64').length) } };
  });
  const { t, ev, src } = live(or);
  src.stream.write(talk([0.4, 0.5, 0.6, 0.7, 0.8], 0.8));
  await until(() => ev.final.length === 5, 5000);
  const sizes = ev.final.map((f) => Number(f.text));
  assert.deepEqual(sizes, [...sizes].sort((a, b) => a - b), `finals in segment order (${sizes})`);
  assert.equal(new Set(sizes).size, 5);
  assert.deepEqual(ev.final.map((f) => f.seq), [1, 2, 3, 4, 5]);
  assert.ok(most > 1 && most <= 3, `at most 3 requests at once (${most})`);
  await t.stop('left');
});

test('429 and 5xx are tried again; a 400 for verbose_json: asked again without it', async () => {
  const or = await fake((r, n) => (n === 1 ? { status: 429, json: { error: { message: 'slow down' } } }
    : n === 2 ? { status: 503, json: { error: { message: 'busy' } } }
      : r.json.response_format ? { status: 400, json: { error: { message: 'verbose_json is not supported' } } } : { json: { text: 'At last.' } }));
  const { t, ev, src } = live(or);
  src.stream.write(talk([1]));
  await until(() => ev.final.length === 1);
  assert.equal(ev.final[0].text, 'At last.');
  assert.equal(or.requests.length, 4);
  assert.equal(t.state, 'live');
  assert.match(t.status().warnings[0], /no word times or language: HTTP 400 .*verbose_json is not supported/);
  await t.stop('left');
});

test('401 and 402 stop the transcript (reason error, the answer said), the capture too', async () => {
  for (const status of [401, 402]) {
    const or = await fake(() => ({ status, json: { error: { message: status === 401 ? 'No auth credentials found' : 'Insufficient credits' } } }));
    const { t, ev, src } = live(or);
    src.stream.write(talk([1]));
    await until(() => ev.stopped.length === 1);
    assert.equal(ev.stopped[0].reason, 'error');
    assert.match(ev.stopped[0].error, new RegExp(`HTTP ${status} from OpenRouter: (No auth|Insufficient)`));
    assert.equal(or.requests.length, 1);
    assert.equal(ev.final.length, 0);
    assert.equal(src.stopped, true);
    assert.equal(t.status().state, 'stopped');
  }
});

test('retries run out: stops with the last error', async () => {
  const or = await fake(() => ({ status: 502, json: { error: { message: 'bad gateway' } } }));
  const { ev, src } = live(or, { limits: { attempts: 3 } });
  src.stream.write(talk([1]));
  await until(() => ev.stopped.length === 1);
  assert.equal(or.requests.length, 3);
  assert.match(ev.stopped[0].error, /HTTP 502 from OpenRouter: bad gateway \(3 tries\)/);
});

test('the daily cap: counted in seconds of audio sent, stops the transcript when used up', async () => {
  const or = await fake(() => ({ json: { text: 'ok' } }));
  const u = usage(0.05); // 3 s
  const { t, ev, src } = live(or, { usage: u });
  src.stream.write(talk([1, 1, 1, 1]));
  await until(() => ev.stopped.length === 1);
  assert.equal(ev.stopped[0].reason, 'daily-cap');
  // The first segment (1.55 s) fits, the second does not: it is never sent.
  near(u.used('alice'), 1.55);
  await until(() => ev.final.length === 1);
  assert.equal(or.requests.length, 1);
  // Used up: the next one does not start.
  u.add('alice', 10);
  const again = live(or, { usage: u });
  assert.equal(again.t.state, 'stopped');
  await again.t.stopping;
  assert.equal(again.ev.stopped[0].reason, 'daily-cap');
  assert.equal(t.state, 'stopped');
});

test('config: OPENROUTER_API_KEY, the model, the base URL, zero retention and which backend', () => {
  assert.equal(loadConfig({}).liveTranscriptBackend, null);
  const c = loadConfig({ OPENROUTER_API_KEY: KEY });
  assert.deepEqual(c.openrouter, { apiKey: KEY, baseUrl: 'https://openrouter.ai', model: OR_DEFAULT_MODEL, zdr: true });
  assert.equal(c.liveTranscriptBackend, 'openrouter');
  assert.equal(loadConfig({ OPENROUTER_API_KEY: KEY, ELEVENLABS_API_KEY: 'el-key-0123456789' }).liveTranscriptBackend, 'elevenlabs');
  assert.equal(loadConfig({ OPENROUTER_API_KEY: KEY, ELEVENLABS_API_KEY: 'el-key-0123456789', LIVE_TRANSCRIPT_BACKEND: 'openrouter' }).liveTranscriptBackend, 'openrouter');
  assert.equal(loadConfig({ OPENROUTER_API_KEY: KEY, OPENROUTER_STT_ZDR: '0', OPENROUTER_STT_MODEL: 'openai/whisper-1' }).openrouter.zdr, false);
  assert.equal(loadConfig({ OPENROUTER_API_KEY: KEY, OPENROUTER_BASE_URL: 'http://127.0.0.1:9' }).openrouter.baseUrl, 'http://127.0.0.1:9');
  assert.throws(() => loadConfig({ LIVE_TRANSCRIPT_BACKEND: 'openrouter' }), /needs OPENROUTER_API_KEY/);
  assert.throws(() => loadConfig({ LIVE_TRANSCRIPT_BACKEND: 'whisper' }), /must be elevenlabs or openrouter/);
  assert.throws(() => loadConfig({ OPENROUTER_API_KEY: KEY, OPENROUTER_BASE_URL: 'https://example.com' }), /OPENROUTER_BASE_URL must be/);
  assert.throws(() => loadConfig({ OPENROUTER_API_KEY: KEY, OPENROUTER_STT_MODEL: 'scribe' }), /OPENROUTER_STT_MODEL must be/);
});

test('tenant sandbox: the OpenRouter key and relay go only to workers of tenants that can join meetings', () => {
  const env = { BROWSER_TOKENS: 'alice:test-token-aaaaaaaaaaaaaaaa,bob:test-token-bbbbbbbbbbbbbbbb,reader:test-token-cccccccccccccccc', BROWSER_TOKEN_POLICIES: 'reader=ephemeral',
    WS_PORT: '0', OPENROUTER_API_KEY: KEY, ELEVENLABS_API_KEY: 'elevenlabs-key-0123456789', ELEVENLABS_TENANTS: 'alice' };
  const cfg = loadConfig(env);
  const services = (c, tenant) => providerTargets(c, tenant).map(([service]) => service);
  const worker = (c, tenant) => workerConfig(c, tenant, '/state', 'worker-token', null, new Map(), Object.fromEntries(services(c, tenant).map((s) => [s, `/run/bosun/relay/${s}`])), null);
  const wire = (w) => JSON.stringify(w, (k, v) => (v instanceof Map ? [...v] : v));
  // A full tenant: the relay and the key (the worker calls OpenRouter itself). ElevenLabs as the operator allows it.
  assert.deepEqual(services(cfg, 'alice'), ['elevenlabs', 'openrouter']);
  assert.deepEqual(services(cfg, 'bob'), ['openrouter']);
  assert.equal(worker(cfg, 'bob').openrouter.apiKey, KEY);
  assert.equal(worker(cfg, 'bob').elevenlabs, null);
  // The worker of a tenant denied ElevenLabs transcribes through OpenRouter; the allowed one keeps ElevenLabs.
  const backend = (w, tenant) => Object.assign(Object.create(Meetings.prototype), { cfg: w }).liveBackend(tenant);
  assert.equal(backend(worker(cfg, 'bob'), 'bob'), 'openrouter');
  assert.equal(backend(worker(cfg, 'alice'), 'alice'), 'elevenlabs');
  // A read-only (ephemeral) tenant has no meeting tools: neither the relay nor the key crosses into its worker.
  assert.deepEqual(services(cfg, 'reader'), []);
  assert.equal(worker(cfg, 'reader').openrouter, null);
  assert.ok(!wire(worker(cfg, 'reader')).includes(KEY));
  assert.equal(backend(worker(cfg, 'reader'), 'reader'), null);
  // Meetings off: no provider relay and no provider key for anyone.
  const off = loadConfig({ ...env, FEATURES_MEETINGS: '0' });
  assert.deepEqual(services(off, 'alice'), []);
  assert.equal(worker(off, 'alice').openrouter, null);
  assert.ok(!wire(worker(off, 'alice')).includes(KEY));
  // Forced to OpenRouter, a worker without the key has no backend rather than one that sends no key.
  const forced = loadConfig({ ...env, LIVE_TRANSCRIPT_BACKEND: 'openrouter' });
  assert.equal(backend(worker(forced, 'reader'), 'reader'), null);
  assert.equal(backend(worker(forced, 'alice'), 'alice'), 'openrouter');
});

test('OpenRouter for real: the speech fixture comes back as text', { skip: !process.env.OPENROUTER_API_KEY && 'OPENROUTER_API_KEY not set', timeout: 60_000 }, async () => {
  const wav = parseWav(fs.readFileSync(path.join(FIXTURES, 'speech-en.wav')));
  assert.equal(wav.rate ?? wav.sampleRate, 16000);
  const ev = { final: [], stopped: [] };
  const src = source();
  const t = new OpenRouterTranscript({
    apiKey: process.env.OPENROUTER_API_KEY, baseUrl: 'https://openrouter.ai', source: src, tenant: 'alice', usage: usage(),
    on: { final: (s) => ev.final.push(s), stopped: (s) => ev.stopped.push(s) },
  }).start();
  src.stream.write(Buffer.concat([silence(0.5), wav.pcm ?? wav.data, silence(1.5)]));
  await until(() => ev.final.length >= 1 || ev.stopped.length, 45_000);
  await t.stop('left');
  assert.ok(ev.final.length >= 1, JSON.stringify(ev.stopped));
  assert.match(ev.final.map((f) => f.text).join(' '), /\w{3,}/);
});
