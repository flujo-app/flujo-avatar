import test from 'node:test';
import assert from 'node:assert/strict';
import { DuplexMultimodalSession, compactMultimodalHistory, applyOpenRouterCacheHints } from '../src/server/duplex-multimodal.mjs';

function makeSse(chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

test('DuplexMultimodalSession streams via Qwen4 first, deduplicates static frames, and falls back to OpenRouter with cache hints', async () => {
  let clock = 1000;
  const openrouterBodies = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).includes('qwen4.local')) {
      if (body.messages.some(m => JSON.stringify(m).includes('trigger_fallback'))) {
        return new Response('busy', { status: 503 });
      }
      return new Response(
        makeSse([
          { choices: [{ delta: { content: 'Hi ' } }] },
          { choices: [{ delta: { content: 'from Qwen4!' }, finish_reason: 'stop' }] },
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }
    openrouterBodies.push(body);
    return new Response(
      makeSse([
        { choices: [{ delta: { content: 'OpenRouter streaming ok' }, finish_reason: 'stop' }] },
        { usage: { prompt_tokens: 50, completion_tokens: 6, cost: 0.0001 } },
      ]),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  const session = new DuplexMultimodalSession({
    systemPrompt: 'You are Nuplex, a fast full-duplex avatar.',
    qwen: { baseUrl: 'https://qwen4.local/v1', model: 'qwen4' },
    openrouter: { apiKey: 'or-key', model: 'qwen/qwen4-35b-a3b' },
    fetchImpl,
    now: () => clock,
  });

  // Diff-gated frame ingestion
  assert.equal(session.pushFrame({ dataBase64: 'AAA=', mimeType: 'image/webp' }), true);
  clock += 100;
  assert.equal(session.pushFrame({ dataBase64: 'BBB=', mimeType: 'image/webp' }), false); // throttled
  clock += 500;
  assert.equal(session.pushFrame({ dataBase64: 'AAA=', mimeType: 'image/webp' }), false); // duplicate

  const deltas = [];
  session.steer('keep it brief');
  const r1 = await session.streamTurn({ text: 'What is on screen?', onEvent: ev => { if (ev.type === 'text') deltas.push(ev.delta); } });
  assert.equal(r1.backend, 'qwen');
  assert.equal(r1.text, 'Hi from Qwen4!');
  assert.deepEqual(deltas, ['Hi ', 'from Qwen4!']);

  // Fallback to OpenRouter with cache_control hints
  const r2 = await session.streamTurn({ text: 'trigger_fallback' });
  assert.equal(r2.backend, 'openrouter');
  assert.equal(r2.text, 'OpenRouter streaming ok');
  assert.equal(openrouterBodies.length, 1);
  assert.equal(openrouterBodies[0].messages[0].content[0].cache_control.type, 'ephemeral');

  // Prefix history compaction retains only recent N frames
  const compacted = compactMultimodalHistory([
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: '1' } }] },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: '2' } }] },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: '3' } }] },
  ], 1);
  assert.equal(compacted[1].content[0].type, 'text');
  assert.equal(compacted[3].content[0].type, 'image_url');
  assert.equal(applyOpenRouterCacheHints([{ role: 'system', content: 's' }])[0].content[0].cache_control.type, 'ephemeral');
});

test('DuplexMultimodalSession aborts cleanly on barge-in without committing interrupted turn to history', async () => {
  const fetchImpl = async (_url, init) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        init.signal.addEventListener('abort', () => controller.error(new Error('aborted')));
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const session = new DuplexMultimodalSession({
    systemPrompt: 'sys',
    qwen: { baseUrl: 'https://qwen4.local/v1', model: 'qwen4' },
    fetchImpl,
  });
  const pending = session.streamTurn({
    text: 'tell me a long story',
    onEvent: ev => {
      if (ev.type === 'text') session.interrupt();
    },
  });
  await assert.rejects(pending);
  assert.equal(session.messages.length, 1); // Only system prompt remains; interrupted turn never poisoned history!
});
