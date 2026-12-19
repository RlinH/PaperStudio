import assert from 'node:assert/strict';
import {test} from 'node:test';
import {pdfQuoteRanges, reviewWords} from '../public/review-evidence.mjs';

test('evidence preserves a method hyphen while joining an adjacent soft line break', () => {
  const items = ['The study used dis-', 'tilled retrieval with Mem-', '𝛼', ' (36.23% to 35.23%).'];
  const quote = 'The study used distilled retrieval with Mem-α (36.23% to 35.23%).';
  assert.deepEqual(pdfQuoteRanges(items, reviewWords(quote)), [{start: 0, end: 3}]);
  assert.deepEqual(pdfQuoteRanges(items, reviewWords(quote.replace('35.23', '35.32'))), []);
  assert.equal(pdfQuoteRanges([...items, quote], reviewWords(quote)).length, 2);
});
