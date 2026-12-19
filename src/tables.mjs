import { validateReplacement, withoutComments } from './latex.mjs';

const opening = /\\begin\s*\{(tabular\*?|tabularx|longtable)\}/g;
const commands = /^\s*(?:\\(?:toprule|midrule|bottomrule|hline|addlinespace)(?:\s*\[[^\]]*\])?|\\(?:cmidrule|cline)(?:\([^)]*\))?\s*\{[\d-]+\})/;

function unsupported(reason) {
  throw Object.assign(new Error(`${reason}。请在源码模式编辑此表格`), { status: 422, code: 'table_source_mode' });
}

function readArgument(text, index, open = '{', close = '}') {
  while (/\s/.test(text[index] ?? '')) index++;
  if (text[index] !== open) return null;
  let depth = 0;
  for (let cursor = index; cursor < text.length; cursor++) {
    if (text[cursor] === '\\') { cursor++; continue; }
    if (text[cursor] === open) depth++;
    if (text[cursor] === close && --depth === 0) return cursor + 1;
  }
  return null;
}

function stripRules(masked, start, end) {
  let rule;
  while ((rule = commands.exec(masked.slice(start, end)))) start += rule[0].length;
  return start;
}

function rowsFrom(masked, start, end) {
  const rows = [];
  let cells = [];
  let previous = start;
  let curly = 0;
  let math = '';
  const cell = last => {
    let first = cells.length ? previous : stripRules(masked, previous, last);
    while (first < last && /\s/.test(masked[first])) first++;
    while (last > first && /\s/.test(masked[last - 1])) last--;
    cells.push({ start: first, end: last });
  };
  const row = last => {
    cell(last);
    if (cells.length !== 1 || cells[0].end > cells[0].start) rows.push(cells);
    cells = [];
  };
  for (let index = start; index < end; index++) {
    const token = masked[index];
    if (token === '\\') {
      const following = masked[index + 1];
      if (following === '\\' && !curly && !math) {
        row(index);
        index += masked[index + 2] === '*' ? 2 : 1;
        const spacing = readArgument(masked, index + 1, '[', ']');
        if (spacing) index = spacing - 1;
        previous = index + 1;
      } else {
        if (following === '(' && !math) math = ')';
        else if (following === '[' && !math) math = ']';
        else if (math === following) math = '';
        index++;
      }
    } else if (token === '$') {
      if (math === '$') math = '';
      else if (!math) math = '$';
    } else if (token === '{') curly++;
    else if (token === '}') {
      if (--curly < 0) unsupported('无法确认单元格边界');
    } else if (token === '&' && !curly && !math) {
      cell(index);
      previous = index + 1;
    }
  }
  if (curly || math) unsupported('单元格内部花括号或数学分隔符未配对');
  row(end);
  return rows;
}

export function formatTable(latex) {
  if (typeof latex !== 'string' || latex.length > 100_000) unsupported('表格片段不可解析');
  const masked = withoutComments(latex);
  const starts = [...masked.matchAll(opening)];
  if (starts.length !== 1) unsupported('请选择一个仅含单一表格环境的区块');
  const [table] = starts;
  const environment = table[1];
  const afterOpening = table.index + table[0].length;
  const closingPattern = /\\end\s*\{(tabular\*?|tabularx|longtable)\}/g;
  const ends = [...masked.matchAll(closingPattern)];
  if (ends.length !== 1 || ends[0][1] !== environment || ends[0].index <= afterOpening) unsupported('表格起止环境不匹配');
  const closing = ends[0];
  let columnSpec = afterOpening;
  if (['tabular*', 'tabularx'].includes(environment)) {
    columnSpec = readArgument(masked, columnSpec);
    if (!columnSpec) unsupported('无法解析表格宽度');
  }
  columnSpec = readArgument(masked, columnSpec, '[', ']') ?? columnSpec;
  const bodyStart = readArgument(masked, columnSpec);
  if (!bodyStart || bodyStart >= closing.index) unsupported('无法解析列格式');
  const body = masked.slice(bodyStart, closing.index);
  if (/\\(?:begin|end|multicolumn|multirow|cr|tabularnewline|endhead|endfirsthead|endfoot|endlastfoot|omit|span|verb|intertext|caption)(?![a-zA-Z@])/.test(body)) {
    unsupported('表格含有跨列、跨行、嵌套环境或自定义行边界');
  }
  const cells = rowsFrom(masked, bodyStart, closing.index);
  const columns = cells[0]?.length ?? 0;
  if (cells.length < 2 || columns < 2 || cells.some(row => row.length !== columns)) unsupported('表格行列结构不规则');
  const [headerCells, ...rowCells] = cells;
  const texts = row => row.map(cell => latex.slice(cell.start, cell.end));
  const header = texts(headerCells);
  if (header.some(text => !text.trim())) unsupported('表头存在空单元格');
  const tableEnd = closing.index + closing[0].length;
  const compact = latex.slice(0, table.index) + '{\\small\n' + latex.slice(table.index, tableEnd) + '\n}' + latex.slice(tableEnd);
  const headerCommand = header.every(text => text.startsWith('\\textbf{')) ? '\\underline' : '\\textbf';
  let emphasis = latex;
  for (const cell of [...headerCells].reverse()) {
    emphasis = emphasis.slice(0, cell.start) + `${headerCommand}{` + emphasis.slice(cell.start, cell.end) + '}' + emphasis.slice(cell.end);
  }
  const variants = [
    { id: 'compact', title: '紧凑字号', replacementLatex: compact },
    { id: 'header', title: '突出表头', replacementLatex: emphasis },
  ];
  for (const { replacementLatex } of variants) {
    const validation = validateReplacement(latex, replacementLatex);
    if (!validation.valid) unsupported(`版式未通过事实保护检查（${validation.warnings.join('；')}）`);
  }
  return { columns, header, rows: rowCells.map(texts), variants };
}
