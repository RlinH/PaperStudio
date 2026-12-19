import { createHash } from 'node:crypto';

export const hash = value => createHash('sha256').update(value).digest('hex');
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const decodeSource = buffer => textDecoder.decode(buffer);

export function withoutComments(source) {
  return source.replace(/(^|[^\\])((?:\\\\)*)%[^\r\n]*/g, (match, before, escapes) =>
    before + escapes + ' '.repeat(match.length - before.length - escapes.length));
}

// Replacing comments with whitespace keeps Monaco and JS UTF-16 offsets aligned.
export function plainText(source) {
  return withoutComments(source)
    .replace(/\\(?:begin|end|(?:eq|auto|page)?ref|label|cite\w*)\s*(?:\[[^\]]*\]\s*)*\{[^{}]*\}/g, ' ')
    .replace(/\\[a-zA-Z]+\*?/g, ' ')
    .replace(/\\([%&#_$])/g, '$1')
    .replace(/[{}$~]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

const headings = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph'];
const environmentTypes = new Map([
  ['abstract', 'abstract'], ['table', 'table'], ['table*', 'table'], ['tabular', 'table'],
  ['tabularx', 'table'], ['longtable', 'table'], ['figure', 'figure'], ['figure*', 'figure'],
  ['algorithm', 'algorithm'], ['algorithm*', 'algorithm'], ['algorithmic', 'algorithm'],
  ...['equation', 'align', 'alignat', 'gather', 'multline', 'displaymath', 'math'].flatMap(name =>
    [[name, 'equation'], [name + '*', 'equation']]),
]);

function argument(masked, start) {
  let depth = 0;
  for (let i = start; i < masked.length; i++) {
    if (masked[i] === '\\') { i++; continue; }
    if (masked[i] === '{') depth++;
    if (masked[i] === '}' && --depth === 0) return { start: start + 1, end: i };
  }
  return null;
}

export function includedSources(source) {
  return [...withoutComments(source).matchAll(/\\(?:input|include|subfile)(?![a-zA-Z@])\s*(?:\{([^{}]+)\}|([^\s{}]+))/g)]
    .map(match => ({ path: match[1] ?? match[2], start: match.index }));
}

export function indexSource(file, source, context = {}) {
  const masked = withoutComments(source).replace(/\\begin\{(verbatim\*?|lstlisting|minted)\}[\s\S]*?\\end\{\1\}/g,
    token => token.replace(/[^\r\n]/g, ' '));
  const documentStart = /\\begin\s*\{document\}/.exec(masked);
  const start = documentStart ? documentStart.index + documentStart[0].length : 0;
  const end = /\\end\s*\{document\}/.exec(masked)?.index ?? source.length;
  const events = [];
  const ranges = [];
  const beginEnd = /\\(begin|end)\s*\{([^{}]+)\}/g;
  const stack = [];
  for (const match of masked.matchAll(beginEnd)) {
    const [, direction, name] = match;
    if (!environmentTypes.has(name)) continue;
    if (direction === 'begin') stack.push({ name, match });
    else if (stack.at(-1)?.name === name) {
      const open = stack.pop().match;
      if (!stack.length) events.push({ start: open.index, end: match.index + match[0].length,
        type: environmentTypes.get(name), name,
        bodyStart: open.index + open[0].length, bodyEnd: match.index });
    }
  }
  for (const match of masked.matchAll(/\\\[[\s\S]*?\\\]|\$\$[\s\S]*?\$\$/g)) {
    events.push({ start: match.index, end: match.index + match[0].length, type: 'equation' });
  }
  const commands = /\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph|title|caption|input|include|subfile|bibliography|bibliographystyle|addbibresource)\*?\s*(?:\[[^\]]*\]\s*)?\{/g;
  for (const match of masked.matchAll(commands)) {
    const body = argument(masked, match.index + match[0].length - 1);
    if (!body) continue;
    const name = match[1];
    const rank = headings.indexOf(name);
    const type = rank >= 0 ? 'section' : ['title', 'caption'].includes(name) ? name : 'skip';
    events.push({ start: match.index, end: body.end + 1, type, rank,
      bodyStart: body.start, bodyEnd: body.end, name });
  }
  events.sort((a, b) => a.start - b.start || b.end - a.end);

  const hierarchy = [];
  const occurrences = new Map();
  let activeSection = context.title ?? '';
  let sectionId = context.id ?? null;
  const lineStarts = [0, ...[...source.matchAll(/\n/g)].map(match => match.index + 1)];
  const sourceLine = offset => {
    let low = 0;
    let high = lineStarts.length;
    while (high - low > 1) {
      const middle = (low + high) >>> 1;
      if (lineStarts[middle] <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  };
  const add = (type, first, last, title, extra = {}) => {
    const visible = masked.slice(first, last);
    const left = visible.search(/\S/);
    if (left < 0) return;
    first += left;
    last -= visible.length - visible.trimEnd().length;
    const latex = source.slice(first, last);
    const text = plainText(latex);
    if (!text && type === 'paragraph') return;
    const key = `${file}\0${hierarchy.map(item => item.title).join('\0')}\0${type}`;
    const count = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, count);
    const id = hash(`${key}\0${count}`).slice(0, 24);
    const block = { id, file, type, title: title || activeSection || file, section: activeSection, sectionId,
      start: first, end: last, line: sourceLine(first), endLine: sourceLine(last - 1),
      latex, text: text || latex, hash: hash(latex), ...extra };
    ranges.push(block);
    return block;
  };
  const addParagraphs = (first, last) => {
    let cursor = first;
    for (const boundary of masked.slice(first, last).matchAll(/\r?\n[^\S\r\n]*\r?\n/g)) {
      add('paragraph', cursor, first + boundary.index);
      cursor = first + boundary.index + boundary[0].length;
    }
    add('paragraph', cursor, last);
  };

  let cursor = start;
  for (const event of events) {
    if (event.type === 'title' && event.start < start) {
      add('title', event.bodyStart, event.bodyEnd, '标题');
      continue;
    }
    if (event.start < cursor || event.start >= end) continue;
    addParagraphs(cursor, event.start);
    if (event.type === 'section') {
      const title = plainText(source.slice(event.bodyStart, event.bodyEnd));
      while (hierarchy.length && hierarchy.at(-1).rank >= event.rank) hierarchy.pop();
      hierarchy.push({ rank: event.rank, title });
      activeSection = title;
      const next = events.find(item => item.start > event.start && item.type === 'section' && item.rank <= event.rank);
      const section = add('section', event.bodyStart, event.bodyEnd, title,
        { rank: event.rank, sectionStart: event.start, sectionEnd: next?.start ?? end });
      sectionId = section?.id ?? null;
      if (section) section.sectionId = sectionId;
    } else if (['title', 'caption', 'abstract'].includes(event.type)) {
      add(event.type, event.bodyStart, event.bodyEnd,
        { title: '标题', caption: '图表标题', abstract: '摘要 Abstract' }[event.type]);
    } else if (event.type !== 'skip') {
      add(event.type, event.start, event.end, activeSection || event.name);
      for (const caption of events.filter(item => item.type === 'caption' && item.start > event.start && item.end < event.end)) {
        add('caption', caption.bodyStart, caption.bodyEnd, '图表标题');
      }
    }
    cursor = event.end;
  }
  addParagraphs(cursor, end);
  return ranges;
}

export function alignLiteral(source, selection) {
  const normalized = [];
  const positions = [];
  for (const match of source.matchAll(/\s+|\S/gu)) {
    const piece = /^\s/.test(match[0]) ? ' ' : match[0];
    normalized.push(piece);
    for (let i = 0; i < piece.length; i++) positions.push({ start: match.index + i, end: match.index + match[0].length });
  }
  const needle = selection.replace(/\s+/g, ' ').trim();
  if (needle.length < 4 || !/\p{L}/u.test(needle)) return null;
  const haystack = normalized.join('');
  const first = haystack.indexOf(needle);
  if (first < 0 || haystack.indexOf(needle, first + 1) >= 0) return null;
  return { start: positions[first].start, end: positions[first + needle.length - 1].end };
}

const numberTokens = source => source.match(/[-+−]?\d+(?:[.,]\d+)*(?:[eE][+-]?\d+)?/g) ?? [];
const mathPattern = /(?<!\\)(?:\$\$[\s\S]*?\$\$|\$[^$]*?\$)|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|\\begin\{(?:equation|align|alignat|gather|multline|math|displaymath)\*?\}[\s\S]*?\\end\{(?:equation|align|alignat|gather|multline|math|displaymath)\*?\}/g;
const mathTokens = source => source.match(mathPattern) ?? [];
const refTokens = source => source.match(/\\(?:cite[a-zA-Z]*|(?:eq|auto|page|cref|Cref)?ref|label|includegraphics|bibitem|bibliography|url|href)\*?\s*(?:\[[^\]]*\]\s*)*\{[^{}]*\}/g) ?? [];
const safeCommands = new Set('textbf textit texttt textsc textsf textrm emph underline centering raggedright raggedleft small footnotesize scriptsize normalsize large Large top rule toprule midrule bottomrule hline cmidrule addlinespace multicolumn multirow caption shortstack makecell vspace hspace par newline noindent linebreak newpage clearpage LaTeX TeX enquote ensuremath'.split(' '));
const safeEnvironments = new Set(['table', 'table*', 'tabular', 'tabular*', 'tabularx', 'longtable', 'minipage', 'center']);
const commands = source => source.match(/\\[a-zA-Z@]+\*?/g) ?? [];
const numberWarning = '受保护数字发生变化';
const mathWarning = '受保护公式发生变化';

export function protectedChanges(original, replacement) {
  const warnings = [];
  if (JSON.stringify(numberTokens(withoutComments(original))) !== JSON.stringify(numberTokens(withoutComments(replacement)))) warnings.push(numberWarning);
  if (JSON.stringify(mathTokens(original)) !== JSON.stringify(mathTokens(replacement))) warnings.push(mathWarning);
  if (JSON.stringify(refTokens(original)) !== JSON.stringify(refTokens(replacement))) warnings.push('受保护引用、标签或图像路径发生变化');
  return warnings;
}

export function translationProtectionWarnings(original, translation) {
  const protections = [
    [numberTokens, '译文改变了受保护数字'],
    [mathTokens, '译文改变了受保护公式'],
    [refTokens, '译文改变了引用、标签或图像路径'],
  ];
  return protections.filter(([tokens]) =>
    JSON.stringify(tokens(withoutComments(original)).sort()) !== JSON.stringify(tokens(withoutComments(translation)).sort())
  ).map(([, warning]) => warning);
}

function removedTokens(before, after) {
  let next = 0;
  const removed = [];
  for (const token of before) {
    if (token === after[next]) next++;
    else removed.push(token);
  }
  return next === after.length ? removed : null;
}

function protectedRemovals(original, replacement, warnings) {
  if (!warnings.length || warnings.some(warning => warning !== numberWarning && warning !== mathWarning)) return null;
  const before = withoutComments(original);
  const after = withoutComments(replacement);
  const numbers = removedTokens(numberTokens(before.replace(mathPattern, ' ')), numberTokens(after.replace(mathPattern, ' ')));
  const formulas = removedTokens(mathTokens(before), mathTokens(after));
  if (!numbers || !formulas || (!numbers.length && !formulas.length)) return null;
  if (formulas.some(formula => !/^(?:\$(?!\$)|\\\()/.test(formula))) return null;
  return {numbers, formulas};
}

export function validateReplacement(original, replacement, scope) {
  if (typeof replacement !== 'string' || !replacement.trim() || replacement.length > 200_000 || replacement.includes('\0')) {
    return { valid: false, warnings: ['候选 LaTeX 为空或超出允许范围'] };
  }
  const warnings = protectedChanges(original, replacement);
  if (replacement === original) warnings.push('候选未修改原文');
  const originalCommands = commands(original).filter(cmd => !safeCommands.has(cmd.slice(1)));
  const newCommands = commands(replacement).filter(cmd => !safeCommands.has(cmd.slice(1)));
  if (originalCommands.join('\0') !== newCommands.join('\0')) warnings.push('宏或 LaTeX 结构命令发生变化');

  const originalEnvironments = original.match(/\\(?:begin|end)\s*\{[^{}]+\}/g) ?? [];
  const newEnvironments = replacement.match(/\\(?:begin|end)\s*\{[^{}]+\}/g) ?? [];
  if (originalEnvironments.join('\0') !== newEnvironments.join('\0') &&
      newEnvironments.some(token => !safeEnvironments.has(token.match(/\{([^}]+)\}/)[1]) || !originalEnvironments.includes(token))) {
    warnings.push('候选包含未授权的环境变化');
  }
  if (originalEnvironments.join('\0') !== newEnvironments.join('\0')) {
    const stack = [];
    for (const token of newEnvironments) {
      const [, direction, environment] = /\\(begin|end)\s*\{([^}]+)\}/.exec(token);
      if (direction === 'begin') stack.push(environment);
      else if (stack.pop() !== environment) { stack.push(null); break; }
    }
    if (stack.length) warnings.push('候选环境起止命令不配对');
  }
  if (/\^\^|\\(?:catcode|csname|endcsname|write\d*|openout|openin|readline|scantokens|directlua|latelua|special|input|include|usepackage|RequirePackage|documentclass)\b/.test(replacement) && replacement !== original) {
    warnings.push('候选包含文件、解释器或文档级命令');
  }
  if (original.match(/(?<!\\)%[^\r\n]*/g)?.join('\0') !== replacement.match(/(?<!\\)%[^\r\n]*/g)?.join('\0')) warnings.push('候选修改了源码注释');
  let depth = 0;
  for (const token of withoutComments(replacement).matchAll(/\\.|[{}]/gs)) {
    if (token[0] === '{') depth++;
    if (token[0] === '}' && --depth < 0) break;
  }
  if (depth !== 0) warnings.push('候选花括号不配对');
  const removals = ['section', 'paragraph', 'abstract'].includes(scope) ? protectedRemovals(original, replacement, warnings) : null;
  return { valid: warnings.length === 0, warnings, ...(removals ? {removals} : {}) };
}
