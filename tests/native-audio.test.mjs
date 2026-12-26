import { LOCALES } from '../src/client/locale.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { transcribe } from '../src/server/transcription.mjs';
import { NATIVE_AUDIO, rememberedHistory, streamNativeTurn, validateNativeTurn } from '../src/server/openrouter-native.mjs';
const value = { message: 'Ayúdame a conectar mi IA.', avatar: 'moss', locale: 'es' };
const frame = delta => ({ id: 'fixed-stream', model: 'openai/gpt-audio', choices: [{ index: 0, delta, finish_reason: null }] });
const speech = () => frame({ audio: { id: 'fixed-audio', data: Buffer.from([1, 0, 2, 0]).toString('base64'), transcript: 'Estoy contigo.' } });
const expiry = () => frame({ audio: { expires_at: 2000000000 } });
const usage = () => ({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200, cost: 0.006, prompt_tokens_details: { audio_tokens: 40 }, completion_tokens_details: { audio_tokens: 80 } } });
const provider = events => new Response(events.map(event => 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
async function run(events, options = {}) {
  const output = [], signal = options.signal ?? new AbortController().signal;
  const result = await streamNativeTurn(options.value ?? value, { openrouterKey: 'TEST_ONLY' }, options.fetch ?? (() => provider(events)), signal,
    options.emit ?? (event => { output.push(event); }), { turnId: 'turn_1', ...options.context });
  return { result, output };
}
test('provider audio qualifies only after terminal marker, usage, DONE and EOF', async () => {
  const qualified = [];
  const good = await run([speech(), expiry(), usage(), '[DONE]'], { context: { onQualifiedResult: result => qualified.push(result) } });
  assert.equal(good.result.completed, true); assert.equal(qualified.length, 1);
  assert.deepEqual(good.output.map(event => event.type), ['start', 'caption', 'audio', 'complete']);
  for (const events of [[speech(), usage(), '[DONE]'], [speech(), expiry(), '[DONE]']]) {
    const failed = await run(events); assert.equal(failed.result.completed, false); assert.equal(failed.output.at(-1).type, 'error');
  }
});
test('transport stays native and excludes work tools, browser results, keys and routing overrides', async () => {
  for (const extra of [{ history: [] }, { backendResult: { reply: 'invented success' } }, { model: 'other' }, { tools: [] }]) assert.throws(() => validateNativeTurn({ ...value, ...extra }));
  await run([], { fetch: (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(body.model, 'openai/gpt-audio'); assert.equal(body.tools, undefined);
    assert.deepEqual(body.modalities, ['text', 'audio']); assert.equal(body.audio.format, 'pcm16');
    assert.deepEqual(body.provider.only, ['openai']);
    assert.match(body.messages[0].content, /selected work AI handles that/);
    assert.ok(!JSON.stringify(body).includes('TEST_ONLY'));
    return provider([speech(), expiry(), usage(), '[DONE]']);
  } });
});
test('voice requests without a locale use English throughout the provider request', async () => {
  const input = { message: 'Help me connect my AI.', avatar: 'moss' };
  await run([], { value: input, fetch: (_url, options) => {
    const body = JSON.parse(options.body);
    assert.match(body.messages[0].content, /Speak natural, clear English/);
    return provider([speech(), expiry(), usage(), '[DONE]']);
  } });
});
test('stream failure feedback follows every language', async () => {
  for (const [locale, expected] of [['en', /The voice response could not be completed/], ['es', /La respuesta de voz no se pudo completar/], ['pt', /A resposta de voz não pôde ser concluída/],
    ['de', /Die gesprochene Antwort wurde nicht fertig/], ['fr', /La réponse vocale n’a pas pu être terminée/], ['it', /La risposta vocale non è stata completata/], ['zh', /语音回答没有完成/]]) {
    const failed = await run([speech(), usage(), '[DONE]'], { value: { ...value, locale } });
    assert.equal(failed.result.completed, false);
    assert.match(failed.output.at(-1).error, expected);
  }
});
test('server-provided setup facts and results remain quoted data in every locale, whatever their length', async () => {
  for (const locale of LOCALES) {
    await run([], { value: { ...value, locale }, context: { setupFacts: '{"workAI":null}', backendResult: { reply: 'Recorded reply', mode: 'flujo', status: 'completed' } },
      fetch: (_url, options) => { const body = JSON.parse(options.body); assert.match(body.messages.at(-1).content, /Recorded reply/); assert.ok(body.messages.some(message => message.content.includes('workAI'))); return provider([speech(), expiry(), usage(), '[DONE]']); } });
  }
  const { result } = await run([speech(), expiry(), usage(), '[DONE]'], { context: { setupFacts: 'x'.repeat(40_000), backendResult: { reply: 'word '.repeat(5000), mode: 'flujo' } } });
  assert.equal(result.completed, true);
});
test('failed ledger qualification cannot emit complete or leak internal exception text', async () => {
  const { result, output } = await run([speech(), expiry(), usage(), '[DONE]'], { context: { onQualifiedResult() { throw new Error('PRIVATE_SENTINEL'); } } });
  assert.equal(result.completed, false); assert.ok(!output.some(event => event.type === 'complete'));
  assert.ok(!JSON.stringify(output).includes('PRIVATE_SENTINEL'));
});
test('backpressure is awaited and cancellation stops a blocked output without qualifying history', async () => {
  const controller = new AbortController(), output = [];
  const turn = run([speech(), expiry(), usage(), '[DONE]'], { signal: controller.signal, emit: event => {
    output.push(event); if (event.type === 'audio') { controller.abort(); return new Promise(() => {}); }
  } });
  const { result } = await turn; assert.equal(result.completed, false);
  assert.ok(!output.some(event => event.type === 'complete'));
});

const second = value => Buffer.alloc(48_000, value).toString('base64');
const said = (index, seconds = 1) => frame({ audio: { id: 'audio', transcript: `Sentence ${index}. `, data: second(index % 100).repeat(seconds) } });
const limit = () => ({ id: 'fixed-stream', model: 'openai/gpt-audio', choices: [{ index: 0, delta: {}, finish_reason: 'length', native_finish_reason: 'length' }] });
const stopped = () => ({ ...limit(), choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
const sentences = (from, to) => Array.from({ length: to - from }, (_, index) => said(from + index));
const encoded = events => events.map(event => new TextEncoder().encode('data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n'));
const breaking = events => { const chunks = encoded(events); return new Response(new ReadableStream({ pull(stream) {
  if (chunks.length) stream.enqueue(chunks.shift()); else stream.error(new TypeError('terminated'));
} }), { headers: { 'Content-Type': 'text/event-stream' } }); };
const inOrder = steps => { const requests = []; return { requests, fetch: async (_url, options) => {
  requests.push(JSON.parse(options.body)); const step = steps.shift(); return typeof step === 'function' ? step() : step;
} }; };

test('an answer of five minutes is spoken to its end across the limit of the AI and a broken connection', async () => {
  const ai = inOrder([
    provider([...sentences(0, 120), limit(), usage(), '[DONE]']),
    breaking(sentences(120, 200)),
    () => { throw new TypeError('fetch failed'); },
    new Response('busy', { status: 503 }),
    provider([...sentences(200, 300), stopped(), usage(), '[DONE]']),
  ]);
  const { result, output } = await run([], { fetch: ai.fetch });
  assert.equal(result.completed, true);
  assert.equal(result.samples, 300 * 24_000);
  assert.equal(result.text.trim(), Array.from({ length: 300 }, (_, index) => `Sentence ${index}.`).join(' '));
  assert.equal(output.filter(event => event.type === 'start').length, 1);
  assert.equal(output.filter(event => event.type === 'complete').length, 1);
  const captions = output.filter(event => event.type === 'caption').map(event => event.text);
  captions.reduce((before, caption) => { assert.ok(caption.startsWith(before)); return caption; });
  assert.equal(output.filter(event => event.type === 'audio').reduce((sum, event) => sum + Buffer.from(event.data, 'base64').length, 0), 300 * 48_000);
  assert.equal(ai.requests[0].max_tokens, undefined);
  assert.equal(ai.requests[1].messages.at(-2).role, 'assistant');
  assert.match(ai.requests[1].messages.at(-2).content, /Sentence 119\. $/);
  assert.match(ai.requests[4].messages.at(-2).content, /Sentence 199\. $/);
  assert.equal(result.usage.costUsd, 0.012);
});
test('nothing starts before the first sound, so a failure until then leaves the question with the caller', async () => {
  const words = frame({ audio: { id: 'audio', transcript: 'One' } });
  for (const events of [[], [words], [words, { error: { code: 502, message: 'overloaded' } }]]) {
    const output = [];
    await assert.rejects(run([], { fetch: async () => breaking(events), emit: event => { output.push(event); } }), { status: 502, code: 'voice_unavailable' });
    assert.deepEqual(output, []);
  }
  const { output } = await run([words, frame({ audio: { id: 'audio', transcript: ' two.', data: second(1) } }), stopped(), usage(), '[DONE]']);
  assert.deepEqual(output.map(({ type, text }) => text ?? type), ['start', 'One two.', 'audio', 'audio', 'One two.']);
});
test('a result, which can be claimed only once, is asked for again until it can be heard', async () => {
  const ai = inOrder([breaking([frame({ audio: { id: 'audio', transcript: 'It ' } })]), new Response('busy', { status: 503 }), provider([said(0), stopped(), usage(), '[DONE]'])]);
  const { result, output } = await run([], { fetch: ai.fetch, context: { backendResult: { reply: 'Recorded reply', mode: 'flujo' } } });
  assert.equal(result.text, 'Sentence 0. '); assert.equal(output.filter(event => event.type === 'start').length, 1);
  assert.deepEqual(ai.requests[2], ai.requests[0]);
});
test('a provider that sends no more sound ends the answer, however long the listener takes', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const silent = new Response(new ReadableStream({ start(stream) { encoded([said(0), said(1)]).forEach(chunk => stream.enqueue(chunk)); } }), { headers: { 'Content-Type': 'text/event-stream' } });
  const output = [], settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  let finished = false;
  const turn = run([], { fetch: async () => silent, emit: async event => {
    output.push(event.type);
    if (event.type === 'audio') { await settle(); context.mock.timers.tick(NATIVE_AUDIO.standstillMs * 2); }
  } }).then(value => { finished = true; return value; });
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(output.filter(type => type === 'audio').length, 4); assert.equal(finished, false);
  context.mock.timers.tick(NATIVE_AUDIO.standstillMs);
  assert.deepEqual((await turn).result, { completed: false, code: 'voice_timeout' });
});
test('a small balance still gives a voice, in parts the balance covers', async () => {
  const ai = inOrder([
    Response.json({ error: { message: 'You requested up to 16384 tokens, but can only afford 900.' } }, { status: 402 }),
    provider([said(0), limit(), usage(), '[DONE]']), provider([said(1), stopped(), usage(), '[DONE]']),
  ]);
  const { result } = await run([], { fetch: ai.fetch });
  assert.equal(result.samples, 48_000); assert.deepEqual(ai.requests.map(request => request.max_tokens), [undefined, 900, 900]);
});
test('ordinary words are no secrets, keys are', async () => {
  const speaking = transcript => [frame({ audio: { id: 'audio', transcript, data: second(1) } }), expiry(), usage(), '[DONE]'];
  assert.equal((await run(speaking('The bearer of this disk-based, risk-free task is Ana.'))).result.completed, true);
  await assert.rejects(run(speaking('It is sk-or-v1-0123456789abcdef.')), { code: 'invalid_native_audio_stream' });
});
test('the words of a long speech and its last recording reach the AI as one message', async () => {
  const wav = Buffer.alloc(48); wav.write('RIFF'); wav.writeUInt32LE(40, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(4, 40);
  const ai = inOrder([provider([speech(), expiry(), usage(), '[DONE]'])]);
  await run([], { value: { audio: wav.toString('base64'), format: 'wav', said: 'My dog is called Bruno.', avatar: 'moss', locale: 'en' }, fetch: ai.fetch });
  const spoken = ai.requests[0].messages.filter(message => message.role === 'user');
  assert.equal(spoken.length, 1);
  assert.match(spoken[0].content[0].text, /My dog is called Bruno\./); assert.equal(spoken[0].content[1].type, 'input_audio');
});
test('a conversation goes to the AI whole, and only what exceeds its context is shortened', async () => {
  const history = Array.from({ length: 400 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: index ? `Message ${index} ${'x'.repeat(100)}` : 'My dog is called Bruno.' }));
  const ai = inOrder([provider([speech(), expiry(), usage(), '[DONE]'])]);
  await run([], { context: { history }, fetch: ai.fetch });
  assert.deepEqual(ai.requests[0].messages.slice(1, 401), history);
  const fitted = rememberedHistory(history, 30_000);
  assert.ok(JSON.stringify(fitted).length < 40_000);
  assert.match(fitted[0].content, /My dog is called Bruno\./); assert.match(fitted[0].content, /Message 1 x+…/);
  assert.deepEqual(fitted.slice(1), history.slice(-(fitted.length - 1))); assert.ok(fitted.length > 100);
  const chinese = rememberedHistory(history.map(({ role }) => ({ role, content: '我的狗叫布鲁诺。'.repeat(20) })), 30_000);
  assert.ok(Buffer.byteLength(JSON.stringify(chinese)) < 40_000); assert.doesNotMatch(chinese[0].content, /\uFFFD/);
});
test('recognition says whether waiting helps or a person has to act', async () => {
  for (const [status, code] of [[401, 'voice_configuration_error'], [402, 'voice_quota_exhausted'], [400, 'speech_refused'], [429, 'voice_unavailable'], [500, 'voice_unavailable']])
    await assert.rejects(() => transcribe({ audio: 'UklGRg==' }, { openrouterKey: 'test' }, async () => new Response('{}', { status })), { code });
});
