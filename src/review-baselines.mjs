const caption = /^(?:(?:[Tt][Aa][Bb][Ll][Ee]|[Tt][Aa][Bb]\.)\s*(?:[A-Z]?\d+[A-Za-z]?|[IVXLCDM]+)|表\s*\d+)(?=\s*[:：.]|\s*$)/u;
const methodHeading = /^(?:methods?|models?|retrievers?|systems?|baselines?|algorithms?|方法|模型|基线|系统|算法)$/iu;
const roleHeading = /^(?:memory(?: writer)?|retrieval|retriever|writer|reader)$/iu;
const datasetHeading = /^(?:datasets?|benchmarks?|corpora|corpus|数据集|基准)$/iu;
const metricHeading = /^(?:acc(?:uracy)?|(?:mean\s+)?ap|map|auc|auroc|f1|precision|recall|mrr|ndcg|hit|macro|micro|mean|rank|std|average|nodes|events|tied|pos\.?|neg\.?|nvr|prior|total|interactions|timestamps|overhead|wins|share|net)(?:[\s@↑↓(%]|$)/iu;
const genericLabel = /^(?:(?:the\s+)?(?:proposed|our)(?:\s+(?:method|model|system|approach))?|ours|full model|best|control|average|mean|median|overall|total|views only|on|off|distilled(?:\s*&\s*adapted\s*\((?:RL|SFT)\))?|directly adapted\s*\((?:RL|SFT)\)|(?:w\/o|without)\s+.+|本文方法|平均|合计)$/iu;
const auxiliaryCaption = /\b(?:ablation|additional component results|training budget|dataset statistics|dataset summaries|training time|time and memory|gpu memory|confidence intervals?|validation switch|contribution \(win-rate)\b|数据集统计|训练耗时|消融实验/iu;
const stops = /^\s*(?:\d+(?:\.\d+)*\s+(?=[A-Z])|(?:Fig(?:ure)?\.|Algorithm)\s+\d+\s*:|(?:References|Bibliography)\s*$)/u;
const squeeze = text => text.replace(/\s+/gu, ' ').trim();

function cells(line) {
  return [...line.matchAll(/\S(?:.*?\S)?(?= {2,}|$)/gu)].map(match => ({value: match[0], x: match.index}));
}

function methodLabel(value) {
  const method = squeeze(value.replace(/\s*\[\d+(?:\s*[,–-]\s*\d+)*\]\s*$/u, '').replace(/[∗*†‡↑↓]+$/u, ''));
  if (!method || method.length > 55 || method.split(' ').length > 6 || !/^[\p{Script=Latin}\p{Script=Han}]/u.test(method) ||
      /[.;!?]$/u.test(method) || methodHeading.test(method) || datasetHeading.test(method) ||
      metricHeading.test(method) || genericLabel.test(method)) return '';
  return method;
}

function dataRow(line, index) {
  // Layout columns occasionally merge when neighboring values are only one space apart.
  const values = [...line.matchAll(/(?<!\S)[<>~≈]?[+−-]?(?:\d+(?:[.,]\d+)*|\.\d+)(?=$|[\s%±*∗†‡↑↓()[\]])/gu)];
  const firstMetric = values.find(value => /[.,]/u.test(value[0]) || / {2}$/u.test(line.slice(0, value.index)));
  if (values.length < 2 || !firstMetric || !/\p{L}/u.test(line.slice(0, firstMetric.index))) return null;
  const labels = cells(line.slice(0, firstMetric.index).trimEnd());
  return {line, index, values, labels};
}

function consecutiveRows(lines, start, end) {
  const groups = [];
  let group = [];
  for (let index = start; index < end; index++) {
    const line = lines[index];
    if (group.length && stops.test(line)) break;
    const row = dataRow(line, index);
    if (!row) continue;
    if (group.length && index - group.at(-1).index > 2) {
      groups.push(group);
      group = [];
    }
    group.push(row);
  }
  if (group.length) groups.push(group);
  return groups.filter(group => group.length >= 2);
}

function rowMethods(group, headers) {
  const roles = headers.map(line => cells(line).filter(cell => roleHeading.test(cell.value))).find(columns => columns.length >= 2);
  if (roles) {
    return group.flatMap(row => row.labels.filter(cell => roles.some(role => Math.abs(cell.x - role.x) <= 4))
      .map(cell => ({value: cell.value, quote: row.line})));
  }
  const methodColumn = headers.flatMap(line => cells(line)).find(cell => methodHeading.test(cell.value));
  if (methodColumn) {
    return group.flatMap(row => {
      const cell = row.labels.findLast(item => Math.abs(item.x - methodColumn.x) <= 4);
      return cell ? [{value: cell.value, quote: row.line}] : [];
    });
  }
  const datasetHeader = headers.find(line => datasetHeading.test(cells(line)[0]?.value || ''));
  if (datasetHeader) {
    const labels = cells(datasetHeader).slice(1).filter(cell => methodLabel(cell.value));
    return labels.length >= 2 && group.some(row => row.values.length >= labels.length)
      ? labels.map(cell => ({value: cell.value, quote: datasetHeader})) : [];
  }
  if (group.length < 3 || group.some(row => row.labels.length !== 1)) return [];
  return group.map(row => ({value: row.labels[0].value, quote: row.line}));
}

function tableMethods(lines, index, start, end) {
  const relevant = lines.map(line => line.slice(start, end));
  let after = index + 1;
  while (after < Math.min(relevant.length, index + 34) && !caption.test(relevant[after].trimStart())) after++;
  const below = consecutiveRows(relevant, index + 1, after)[0];
  const above = consecutiveRows(relevant, Math.max(0, index - 20), index).at(-1);
  // Most captions are above the data. Allow captions below when rows end immediately before them.
  const rows = below && below[0].index - index <= 13 ? below : above && index - above.at(-1).index <= 3 ? above : null;
  if (!rows) return [];
  const headerStart = Math.max((rows === below ? index + 1 : 0), rows[0].index - 7);
  return rowMethods(rows, relevant.slice(headerStart, rows[0].index));
}

const referenceHeading = /^(?:(?:\d+|[IVXLCDM]+)\.?\s+)?(?:references|bibliography|参考文献)\s*$/iu;
const appendixHeading = /^(?:Appendix\b|Supplementary\s|[A-Z](?:[.\s]\d+)*\s{2,}\p{Lu})/u;
const numberedReference = /^\[(\d{1,4})\]\s+(?=\p{L})/u;
const authorReference = /^(?:[\p{Lu}][\p{L}\p{M}'’-]+,\s+\p{Lu}\.|(?:[\p{Lu}][\p{L}\p{M}'’-]+\s+){1,3}[\p{Lu}][\p{L}\p{M}'’-]+[,.])\s*/u;
const workYear = /\b((?:19|20)\d{2}[a-z]?)\s*\)?[.,]\s+(?=\p{L})/iu;
const normalized = value => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function readingColumns(lines) {
  const width = lines.map(line => line.trimEnd().length).sort((a, b) => b - a)[5] ?? 0;
  let cut = 0;
  let best = 0;
  // Use the repeated whitespace gutter, rather than splitting at irregular internal spaces.
  for (let x = Math.max(32, Math.floor(width * .40)); x < width * .60; x++) {
    const spanning = lines.filter(line => line.trimEnd().length >= x + 22 && /\S/u.test(line.slice(0, x - 15)));
    if (spanning.length < 6) continue;
    const gaps = spanning.filter(line => line.slice(x - 1, x + 2) === '   ').length;
    const consistency = gaps / spanning.length;
    if (consistency < .82) continue;
    const score = consistency + Math.min(spanning.length, 40) / 1000 - Math.abs(x - width / 2) / (width * 10);
    if (score > best) {
      best = score;
      cut = x;
    }
  }
  if (!cut) return [lines];
  return [lines.map(line => line.slice(0, cut)), lines.map(line => line.slice(cut))];
}

function joinedLines(lines) {
  return lines.map(line => squeeze(line)).filter(Boolean).reduce((text, line) => {
    if (text.endsWith('/') && /(?:https?:\/\/|doi:)\S+\/$/iu.test(text)) return text + line;
    if (/[\p{L}]-$/u.test(text) && /^\p{L}/u.test(line)) return text.slice(0, -1) + line;
    return text ? `${text} ${line}` : line;
  }, '');
}

function referenceDetails(entry) {
  const reference = joinedLines(entry.lines).slice(0, 900);
  const description = reference.replace(numberedReference, '');
  const year = description.match(workYear);
  const quoted = description.match(/[“"]([^”"]{7,300})[”"]/u)?.[1];
  let title = quoted || (year ? description.slice(year.index + year[0].length) : '');
  if (!title) title = description.match(/\.\s+([^.!?]{7,300})[.!?]\s+\(?(?:19|20)\d{2}[a-z]?\)?[.,]?$/iu)?.[1] || '';
  title = title.split(/(?<=[.?!])\s+|\s+(?:(?:In )?(?:Proceedings|Advances in|The (?:\w+ )?International Conference)|arXiv\s*(?:preprint|:)|CoRR\b|https?:\/\/|doi:)/iu)[0]
    .trim().replace(/^[,.:\s]+|[.,;:\s]+$/gu, '');
  const authors = year ? description.slice(0, year.index).replace(/[.\s(]+$/gu, '') : '';
  const first = authors.split(/,|\s+and\s+|&/iu)[0].trim();
  const surname = first.match(/[\p{L}\p{M}'’-]+$/u)?.[0] || '';
  const doi = reference.match(/\b10\.\d{4,9}\/[\w.%():;/-]+/iu)?.[0]?.replace(/[.,;]+$/u, '');
  const arxiv = reference.match(/(?:\barXiv\s*:\s*|arxiv\.org\/abs\/)(\d{4}\.\d{4,5}(?:v\d+)?)/iu)?.[1];
  const openreview = reference.match(/(?:https?:\/\/)?openreview\.net\/forum\?id=([\w-]+)/iu)?.[1];
  return { ...entry, reference, title, authors, surname, year: year?.[1] || '',
    identifier: doi || (arxiv ? `arXiv:${arxiv}` : openreview ? `https://openreview.net/forum?id=${openreview}` : '') };
}

function citedWorks(pages) {
  const references = [];
  const passages = [];
  let inBibliography = false;
  let entry;
  const save = () => {
    if (entry) references.push(referenceDetails(entry));
    entry = undefined;
  };
  for (const [index, page] of pages.entries()) {
    for (const column of readingColumns(page.split(/\r?\n/u))) {
      const body = [];
      const margin = Math.min(...column.filter(line => /\p{L}/u.test(line)).map(line => line.length - line.trimStart().length));
      for (const raw of column) {
        const line = raw.trim();
        if (referenceHeading.test(line)) {
          save();
          inBibliography = true;
          continue;
        }
        if (inBibliography && appendixHeading.test(line)) {
          save();
          inBibliography = false;
        }
        if (!inBibliography) {
          body.push(line);
          continue;
        }
        if (!line || /^\d+$/u.test(line)) continue;
        const number = line.match(numberedReference)?.[1];
        const startsAuthor = (raw.length - raw.trimStart().length <= margin + 1) && authorReference.test(line);
        if (number || startsAuthor) {
          save();
          entry = {number, page: index + 1, lines: [line]};
        } else if (entry && entry.lines.length < 12) entry.lines.push(line);
      }
      if (body.length) passages.push({page:index + 1, text:joinedLines(body)});
    }
  }
  save();
  return {references, passages};
}

function resolveCitation(method, number, page, {references, passages}) {
  const lookupNumber = number => references.filter(entry => entry.number === number);
  const asResult = (entry, citationPage, citation) => ({
    reference: entry.reference, searchQuery: entry.title || entry.reference.slice(0, 230), referenceTitle: entry.title,
    referencePage: entry.page, citationPage, citation, referenceAuthors: entry.authors, referenceYear: entry.year,
    ...(entry.identifier ? {identifier:entry.identifier} : {}),
  });
  if (number) {
    const explicit = lookupNumber(number);
    if (explicit.length === 1) return asResult(explicit[0], page, `[${number}]`);
  }
  const model = method.replace(/\s+top[- ]?\d+$/iu, '');
  const name = `(?<![\\p{L}\\p{N}])${escapeRegex(model)}(?![\\p{L}\\p{N}])`;
  const version = '(?:-(?:[a-z]{2,3}-)?v?\\d+(?:\\.\\d+)*)?';
  const nearby = new RegExp(`${name}${version}\\s*(?:(?:model|method|architecture|interface|framework|collection|data|checkpoint)\\s*)?` +
    `(?:\\[(?<number>\\d{1,4})\\]|\\((?<surname>[\\p{L}\\p{M}'’-]+)(?:[^()]{0,80}?)` +
    `[,\\s]+(?<year>(?:19|20)\\d{2}[a-z]?)\\))`, 'giu');
  const matched = new Map();
  for (const passage of passages) {
    for (const match of passage.text.matchAll(nearby)) {
      const {number, surname, year} = match.groups;
      const candidates = number ? lookupNumber(number) : references.filter(entry => entry.year.toLowerCase() === year.toLowerCase() &&
        normalized(entry.surname) === normalized(surname));
      for (const entry of candidates) if (!matched.has(entry)) matched.set(entry, asResult(entry, passage.page, match[0]));
    }
  }
  if (matched.size === 1) return matched.values().next().value;
  if (matched.size) return {reference: ''};
  const acronym = /^[\p{L}]{4,8}$/u.test(model) && normalized(model);
  const titled = new RegExp(name, 'iu');
  const named = model.length >= 4 ? references.filter(entry => titled.test(entry.title) || acronym &&
    normalized(entry.title).match(/[\p{L}\p{N}]+/gu)?.map(word => word[0]).join('') === acronym) : [];
  return named.length === 1 ? asResult(named[0], named[0].page, method) : {reference: ''};
}

export function findReviewBaselines(pages) {
  const evidence = citedWorks(pages);
  const methods = new Map();
  for (const [page, text] of pages.entries()) {
    const lines = text.split(/\r?\n/u);
    for (const [index, line] of lines.entries()) {
      const captions = cells(line).filter(cell => caption.test(cell.value));
      for (const [slot, cell] of captions.entries()) {
        const table = squeeze(cell.value.match(caption)[0]);
        if (auxiliaryCaption.test(cell.value)) continue;
        // A centered caption can start well to the right of the first method column.
        const start = slot === 0 && cell.x < 30 && !line.slice(0, cell.x).trim() ? 0 : Math.max(0, cell.x - 3);
        for (const candidate of tableMethods(lines, index, start, captions[slot + 1]?.x)) {
          const method = methodLabel(candidate.value);
          if (!method) continue;
          const citation = candidate.value.match(/\[(\d{1,4})\]\s*$/u)?.[1];
          const key = method.normalize('NFKC').toLocaleLowerCase();
          const row = methods.get(key);
          if (row?.reference) continue;
          const reference = resolveCitation(method, citation, page + 1, evidence);
          if (!row) methods.set(key, {method, page: page + 1, table, quote: squeeze(candidate.quote).slice(0, 480), ...reference});
          else if (reference.reference) Object.assign(row, reference);
        }
      }
    }
  }
  return [...methods.values()].slice(0, 60);
}
