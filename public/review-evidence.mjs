export const reviewWords = value => String(value || '').normalize('NFKC').toLowerCase().replaceAll('−', '-')
  .match(/\p{Script=Han}|\p{N}+(?:[.,]\p{N}+)*|[\p{L}\p{N}]+|[+%<>=-]/gu) ?? [];

export function quoteOffsets(words, quote) {
  if (quote.length < 5) return [];
  const offsets = [];
  for (let i = 0; i <= words.length - quote.length; i++) {
    if (quote.every((word, offset) => word === words[i + offset])) offsets.push(i);
    if (offsets.length > 1) break;
  }
  return offsets;
}

export function pdfQuoteRanges(items, quote) {
  if (quote.length < 5) return [];
  const tokens = items.flatMap((text, index) => reviewWords(text).map(word => ({word, index})));
  const ranges = [];
  matchStart: for (let start = 0; start <= tokens.length - quote.length; start++) {
    let cursor = start;
    for (const word of quote) {
      const part = tokens[cursor];
      if (part?.word === word) {
        cursor++;
        continue;
      }
      const hyphen = tokens[cursor + 1];
      const continuation = tokens[cursor + 2];
      if (!part || hyphen?.word !== '-' || part.index !== hyphen.index || !continuation || continuation.index === hyphen.index ||
          !/^\p{L}+$/u.test(part.word) || !/^\p{L}+$/u.test(continuation.word) || part.word + continuation.word !== word) continue matchStart;
      cursor += 3;
    }
    ranges.push({start: tokens[start].index, end: tokens[cursor - 1].index});
    if (ranges.length > 1) break;
  }
  return ranges;
}
