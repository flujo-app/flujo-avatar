import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeTurns } from '../src/server/native-turns.mjs';

const value = (audio = 'recorded-audio', locale = 'es') => ({ audio, locale, avatar: 'moss' });
test('only a fully drained, completed reply becomes heard conversation history', () => {
  const state = createNativeTurns(), { turn } = state.begin(value(), null, new AbortController());
  state.finish(turn, { completed: true, text: 'Un resultado entero', samples: 12000 });
  assert.deepEqual(state.history(), []);
  assert.throws(() => state.played({ turnId: turn.id, locale: 'es', playedSamples: 11999, complete: true }), { code: 'native_turn_ended' });
  state.played({ turnId: turn.id, locale: 'es', playedSamples: 12000, complete: true });
  assert.deepEqual(state.history(), [{ role: 'assistant', content: 'Un resultado entero' }]);
});
test('an interrupted reply cannot later masquerade as a completely heard reply', () => {
  const state = createNativeTurns(), { turn } = state.begin(value(), null, new AbortController());
  state.finish(turn, { completed: true, text: 'Unheard promise', samples: 12000 });
  state.played({ turnId: turn.id, locale: 'es', playedSamples: 50, complete: false });
  assert.throws(() => state.played({ turnId: turn.id, locale: 'es', playedSamples: 12000, complete: true }), { code: 'native_turn_ended' });
  assert.equal(state.history().some(item => item.content === 'Unheard promise'), false);
});
test('barge-in aborts the old reply while preserving its captured observer input', () => {
  const state = createNativeTurns(), response = new AbortController(), observer = new AbortController();
  const { turn } = state.begin(value('first'), null, response);
  state.claimObserver({ turnId: turn.id, locale: 'es', audio: 'first', format: 'wav' }, observer);
  state.begin(value('second'), null, new AbortController());
  assert.equal(response.signal.aborted, true); assert.equal(observer.signal.aborted, false);
  assert.equal(state.observed(turn, 'La primera pregunta'), true);
  assert.equal(state.history()[0].content, 'La primera pregunta');
});
test('observation binds the exact recorded utterance and forbids duplicate billable recognition', () => {
  const state = createNativeTurns(), { turn } = state.begin(value('one'), null, new AbortController());
  assert.throws(() => state.claimObserver({ turnId: turn.id, locale: 'es', audio: 'other', format: 'wav' }, new AbortController()), { code: 'native_turn_ended' });
  state.claimObserver({ turnId: turn.id, locale: 'es', audio: 'one', format: 'wav' }, new AbortController());
  assert.throws(() => state.claimObserver({ turnId: turn.id, locale: 'es', audio: 'one', format: 'wav' }, new AbortController()), { code: 'native_observer_used' });
  state.observerFailed(turn);
  assert.throws(() => state.claimObserver({ turnId: turn.id, locale: 'es', audio: 'one', format: 'wav' }, new AbortController()), { code: 'native_observer_used' });
});
test('account or locale change revokes in-flight observations, replies and receipts', () => {
  const state = createNativeTurns(), response = new AbortController(), observer = new AbortController();
  const { turn } = state.begin(value(), 'account-a', response);
  state.claimObserver({ turnId: turn.id, locale: 'es', audio: 'recorded-audio', format: 'wav' }, observer);
  const taskId = state.receipt({ reply: '42.17', mode: 'flujo', status: 'completed' }, 'account-a');
  state.bind('account-b');
  assert.equal(response.signal.aborted, true); assert.equal(observer.signal.aborted, true);
  assert.equal(state.observed(turn, 'Stale account text'), false);
  assert.throws(() => state.consumeReceipt({ taskId, avatar: 'moss', locale: 'es' }, 'account-b'), { code: 'native_turn_ended' });
  const next = state.begin(value('pt-input', 'pt'), 'account-b', new AbortController());
  state.begin(value('es-input', 'es'), 'account-b', new AbortController());
  assert.throws(() => state.played({ turnId: next.turn.id, locale: 'pt', playedSamples: 0, complete: false }), { code: 'native_turn_ended' });
});
test('narration uses a recent server-owned exact result once, never caller-provided facts', () => {
  let time = 1; const state = createNativeTurns({ now: () => time });
  const taskId = state.receipt({ reply: 'La suma es 42.17.', mode: 'flujo', status: 'completed' }, 'account');
  assert.throws(() => state.receiptFor({ reply: 'La suma es 999.', locale: 'es' }, 'account'), { code: 'native_turn_ended' });
  assert.deepEqual(state.receiptFor({ reply: 'La suma es 42.17.', locale: 'es' }, 'account'), { taskId });
  assert.equal(state.consumeReceipt({ taskId, avatar: 'moss', locale: 'es' }, 'account').reply, 'La suma es 42.17.');
  assert.throws(() => state.consumeReceipt({ taskId, avatar: 'moss', locale: 'es' }, 'account'), { code: 'native_turn_ended' });
  const waiting = Array.from({ length: 6 }, (_, index) => state.receipt({ reply: `${index} ${'long '.repeat(5000)}`, mode: 'flujo', status: 'completed' }, 'account')); time += 3_600_000;
  for (const taskId of waiting) assert.ok(state.consumeReceipt({ taskId, avatar: 'moss', locale: 'es' }, 'account').reply.length > 20_000);
});
test('trusted pending facts remain separate from heard assistant text and expire or reset', () => {
  let time = 1; const state = createNativeTurns({ now: () => time });
  state.begin(value(), 'account', new AbortController());
  const taskId = state.receipt({ reply: '42.17', mode: 'flujo', status: 'completed' }, 'account');
  assert.throws(() => state.consumeReceipt({ taskId, avatar: 'moss', locale: 'pt' }, 'account'), { code: 'native_turn_ended' });
  state.consumeReceipt({ taskId, avatar: 'moss', locale: 'es' }, 'account');
  assert.equal(state.latestResult().reply, '42.17'); assert.equal(state.hasPrivateContext(), true);
  assert.equal(state.history().some(item => item.content.includes('42.17')), false);
  time += 120001; assert.equal(state.latestResult(), undefined);
  // Heard bank-data history may outlive the quote; identity checks remain necessary until reset.
  assert.equal(state.hasPrivateContext(), true);
  state.reset(); assert.equal(state.hasPrivateContext(), false);
});
test('a cancelled playback receipt promptly aborts only its response', () => {
  const state = createNativeTurns(), response = new AbortController(), observer = new AbortController();
  const { turn } = state.begin(value(), null, response);
  state.claimObserver({ turnId: turn.id, locale: 'es', audio: 'recorded-audio', format: 'wav' }, observer);
  state.played({ turnId: turn.id, locale: 'es', playedSamples: 0, complete: false });
  assert.equal(response.signal.aborted, true); assert.equal(observer.signal.aborted, false);
});
test('qualification allows an early full-played ACK without releasing delivery revocation', () => {
  const state = createNativeTurns(), response = new AbortController();
  const { turn } = state.begin(value(), 'account', response);
  state.qualify(turn, { completed: true, text: 'Confirmed words', samples: 12000 });
  state.played({ turnId: turn.id, locale: 'es', playedSamples: 12000, complete: true });
  state.bind(null);
  assert.equal(response.signal.aborted, true); assert.deepEqual(state.history(), []);
});
test('a fact from the beginning is still known after 200 turns and hours', () => {
  let time = 1; const state = createNativeTurns({ now: () => time });
  for (let index = 0; index < 200; index++) {
    const { turn } = state.begin({ message: index ? `Question ${index}` : 'My dog is called Bruno.', locale: 'en', avatar: 'moss' }, null, new AbortController());
    state.finish(turn, { completed: true, text: `Answer ${index}`, samples: 24_000 * 600 });
    state.played({ turnId: turn.id, locale: 'en', playedSamples: 24_000 * 600, complete: true }); time += 120_000;
  }
  const { history } = state.begin({ message: 'What is the name of my dog?', locale: 'en', avatar: 'moss' }, null, new AbortController());
  assert.equal(history.length, 400); assert.deepEqual(history[0], { role: 'user', content: 'My dog is called Bruno.' });
});
test('an interrupted reply is remembered as far as it was heard', () => {
  const state = createNativeTurns(), { turn } = state.begin({ message: 'Tell me a story.', locale: 'en', avatar: 'moss' }, null, new AbortController());
  const audio = { type: 'audio', data: Buffer.alloc(48_000).toString('base64') };
  let text = '';
  for (const sentence of ['One. ', 'Two. ', 'Three. ']) { text += sentence; state.deliver(turn, { type: 'caption', text }); state.deliver(turn, audio); }
  state.finish(turn, { completed: false });
  state.played({ turnId: turn.id, locale: 'en', playedSamples: 60_000, complete: false });
  assert.deepEqual(state.history().slice(0, 2), [{ role: 'user', content: 'Tell me a story.' }, { role: 'assistant', content: 'One. Two.' }]);
  assert.match(state.history()[2].content, /interrupted/);
});
test('the recognized parts of a long speech and its last recording are one entry', () => {
  const state = createNativeTurns(), { turn } = state.begin({ ...value(), said: 'The first part.' }, null, new AbortController());
  assert.equal(state.history()[0].content, 'The first part.');
  state.claimObserver({ turnId: turn.id, locale: 'es', audio: 'recorded-audio', format: 'wav' }, new AbortController());
  state.observed(turn, ' The end. ');
  assert.deepEqual(state.history(), [{ role: 'user', content: 'The first part. The end.' }]);
});
test('a question asked again before anybody heard an answer is remembered once', () => {
  const state = createNativeTurns(), ask = message => state.begin({ message, locale: 'en', avatar: 'moss' }, null, new AbortController());
  for (const message of ['Tell me a story.', 'Tell me a story.', 'Tell me a story. A long one.']) state.finish(ask(message).turn, null);
  assert.deepEqual(ask('Tell me a story. A long one.').history, []);
  assert.deepEqual(ask('Something else.').history, [{ role: 'user', content: 'Tell me a story. A long one.' }]);
});
