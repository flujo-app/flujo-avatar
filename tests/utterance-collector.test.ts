import test from 'node:test';
import assert from 'node:assert/strict';
import { UtteranceCollector, type Utterance } from '../src/client/utteranceCollector';

const block = (value = 1) => new Float32Array(1600).fill(value);
const length = (utterance: Utterance) => utterance.chunks.reduce((sum, chunk) => sum + chunk.length, 0);

test('observer retains onset/pre-roll, completes on silence and copies mutable worklet blocks', () => {
  const collector = new UtteranceCollector(16000), shared = block(.2);
  collector.push(block(0), false); collector.push(shared, true); shared.fill(.9);
  assert.equal(collector.push(block(.3), true), undefined);
  let result: Utterance | undefined;
  for (let i = 0; i < 5; i++) result = collector.push(block(0), false) ?? result;
  assert.ok(result); assert.equal(result.goesOn, false);
  assert.equal(length(result), 12800);
  assert.ok(result.chunks[1][0] < .21);
  assert.equal(collector.push(block(0), false), undefined);
});

test('brief clicks are no speech', () => {
  const collector = new UtteranceCollector(16000);
  collector.push(block(), true);
  for (let i = 0; i < 6; i++) assert.equal(collector.push(block(0), false), undefined);
});

test('speech of three minutes comes out whole, in parts cut where the speaker is quietest', () => {
  const collector = new UtteranceCollector(16000), parts: Utterance[] = [];
  for (let i = 0; i < 1800; i++) { const part = collector.push(block(i % 50 === 49 ? .02 : .5 + i / 10_000), true); if (part) parts.push(part); }
  for (let i = 0; i < 5; i++) { const part = collector.push(block(0), false); if (part) parts.push(part); }
  assert.ok(parts.length >= 6); assert.deepEqual(parts.map(part => part.goesOn), [...parts.slice(1).map(() => true), false]);
  assert.equal(parts.reduce((sum, part) => sum + length(part), 0), 1805 * 1600);
  for (const part of parts) assert.ok(length(part) / 16000 <= 30);
  for (const part of parts.slice(0, -1)) assert.ok(part.chunks.slice(-3).some(chunk => Math.abs(chunk[0] - .02) < 1e-6));
  collector.push(block(), true); collector.push(block(), true);
  let next: Utterance | undefined;
  for (let i = 0; i < 5; i++) next = collector.push(block(0), false) ?? next;
  assert.equal(next?.goesOn, false); assert.ok(next!.chunks.length);
});

test('silence after the last part is not sent as a recording', () => {
  const collector = new UtteranceCollector(16000, 1); let result: Utterance | undefined;
  for (let i = 0; i < 9; i++) assert.equal(collector.push(block(), true), undefined);
  for (let i = 0; i < 6 && result?.goesOn !== false; i++) result = collector.push(block(0), false) ?? result;
  assert.deepEqual(result, { chunks: [], sampleRate: 16000, goesOn: false });
});

test('observer reset erases speech captured before mute, privacy pause or identity change', () => {
  const collector = new UtteranceCollector(16000);
  collector.push(block(), true); collector.push(block(), true); collector.reset();
  for (let i = 0; i < 6; i++) assert.equal(collector.push(block(0), false), undefined);
});
