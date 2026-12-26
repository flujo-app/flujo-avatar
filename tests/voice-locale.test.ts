import assert from 'node:assert/strict';
import test from 'node:test';
import { LOCALES, normalizeLocale } from '../src/client/locale';
import { voiceCopy } from '../src/client/voiceLocale';
import { isLocale, nativeLanguageInstruction } from '../src/server/locale.mjs';

test('a language tag of the host chooses its language, anything else English', () => {
  assert.deepEqual(['de', 'zh-CN', 'pt-BR', 'FR'].map(normalizeLocale), ['de', 'zh', 'pt', 'fr']);
  assert.deepEqual(['nl', '', undefined, 7].map(normalizeLocale), ['en', 'en', 'en', 'en']);
});

test('every language has its own notices and its own instruction for the voice', () => {
  for (const key of Object.keys(voiceCopy('en')) as Array<keyof ReturnType<typeof voiceCopy>>) {
    assert.equal(new Set(LOCALES.map(locale => voiceCopy(locale)[key])).size, LOCALES.length, key);
  }
  assert.ok(LOCALES.every(isLocale));
  assert.equal(new Set(LOCALES.map(nativeLanguageInstruction)).size, LOCALES.length);
});
