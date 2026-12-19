import {createHash} from 'node:crypto';
import AdmZip from 'adm-zip';

const fail = message => Object.assign(new Error(message), {status: 400, code: 'figure_data'});
const digest = value => createHash('sha256').update(value).digest('hex');
const escape = value => String(value).replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'}[char]));

export function parseCsv(source) {
  if (typeof source !== 'string' || source.length > 250000) throw fail('CSV 必须是 250 KB 以内的 UTF-8 文本');
  const csv = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const rows = [];
  let row = [];
  let index = 0;
  while (index < csv.length) {
    let value = '';
    if (csv[index] === '"') {
      index++;
      let closed = false;
      while (index < csv.length) {
        const char = csv[index++];
        if (char !== '"') value += char;
        else if (csv[index] === '"') { value += '"'; index++; }
        else { closed = true; break; }
      }
      if (!closed || index < csv.length && ![',', '\n'].includes(csv[index])) throw fail('CSV 引号格式不正确');
    } else {
      const start = index;
      while (index < csv.length && ![',', '\n'].includes(csv[index])) index++;
      value = csv.slice(start, index);
      if (value.includes('"')) throw fail('CSV 引号格式不正确');
    }
    row.push(value);
    if (csv[index] === ',') {
      index++;
      if (index === csv.length) row.push('');
    } else {
      if (row.length > 1 || row[0].trim()) rows.push(row);
      row = [];
      index++;
    }
  }
  if (row.length) rows.push(row);
  const header = rows.shift()?.map(value => value.trim());
  if (!header || header.length < 2 || header.length > 40 || new Set(header).size !== header.length || header.some(value => !value)) {
    throw fail('CSV 需要至少两个不同的列名');
  }
  if (!rows.length || rows.length > 1000 || rows.some(value => value.length !== header.length)) throw fail('CSV 数据行数或列数不一致');
  return {header, rows};
}

export function renderChart(source, {label, metric, kind = 'bar', title = ''}) {
  const {header, rows} = parseCsv(source);
  const labelIndex = header.indexOf(label);
  const metricIndex = header.indexOf(metric);
  if (labelIndex < 0 || metricIndex < 0 || labelIndex === metricIndex) throw fail('请选择不同的标签列和数值列');
  if (!['bar', 'line'].includes(kind) || typeof title !== 'string' || title.length > 160) throw fail('图表配置无效');
  if (rows.length > 50) throw fail('单图最多 50 个数据点，请选取所需 CSV 行');
  const series = rows.map((row, index) => {
    const raw = row[metricIndex].trim();
    const number = Number(raw);
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(number) || Math.abs(number) > 1e20 || number && Math.abs(number) < 1e-20) {
      throw fail(`CSV 第 ${index + 2} 行的数值不可绘制`);
    }
    return {label: row[labelIndex], value: number, raw};
  });
  const min = Math.min(0, ...series.map(record => record.value));
  const max = Math.max(0, ...series.map(record => record.value)) || (min === 0 ? 1 : 0);
  const width = Math.max(720, series.length * 29 + 150);
  const height = 430;
  const left = 85;
  const right = width - 32;
  const top = 62;
  const bottom = 330;
  const step = (right - left) / series.length;
  const y = value => top + (max - value) / (max - min) * (bottom - top);
  const x = index => left + (index + 0.5) * step;
  const tick = value => String(Number(value.toPrecision(5)));
  const lines = Array.from({length: 6}, (_, i) => {
    const value = min + (max - min) * i / 5;
    return `<path d="M${left} ${y(value)}H${right}" stroke="#e5e5ea"/><text x="${left - 9}" y="${y(value) + 4}" text-anchor="end">${tick(value)}</text>`;
  });
  const markers = series.map((point, i) => {
    const coordinate = y(point.value);
    const labelText = escape(point.label.length > 18 ? point.label.slice(0, 17) + '…' : point.label);
    const mark = kind === 'bar'
      ? `<rect x="${x(i) - step * 0.33}" y="${Math.min(coordinate, y(0))}" width="${step * 0.66}" height="${Math.abs(coordinate - y(0))}" rx="2" fill="#007aff"/>`
      : `<circle cx="${x(i)}" cy="${coordinate}" r="4" fill="#007aff"/>`;
    return `<g><title>${escape(point.label)}: ${escape(point.raw)}</title>${mark}</g><text transform="translate(${x(i)} ${bottom + 13}) rotate(36)">${labelText}</text>`;
  });
  const route = kind === 'line'
    ? `<polyline points="${series.map((point, i) => `${x(i)},${y(point.value)}`).join(' ')}" fill="none" stroke="#007aff" stroke-width="2.5"/>` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(title || metric)}"><rect width="100%" height="100%" fill="#fff"/><g font-family="system-ui,sans-serif" font-size="12" fill="#1d1d1f"><text x="${left}" y="32" font-size="18" font-weight="600">${escape(title || metric)}</text>${lines.join('')}<path d="M${left} ${top}V${bottom} M${left} ${y(0)}H${right}" stroke="#86868b"/>${route}${markers.join('')}<text x="${right}" y="${height - 16}" text-anchor="end">${escape(label)}</text></g></svg>`;
  return {svg, series, options: {label, metric, kind, title}, sourceHash: digest(source)};
}

export function figureArchive(source, options, sourceName = 'source.csv') {
  const chart = renderChart(source, options);
  const zip = new AdmZip();
  zip.addFile('figure.svg', Buffer.from(chart.svg));
  zip.addFile('source.csv', Buffer.from(source));
  zip.addFile('provenance.json', Buffer.from(JSON.stringify({
    originalName: String(sourceName).slice(0, 300), source: 'source.csv',
    sourceHash: chart.sourceHash, svgHash: digest(chart.svg), options: chart.options, series: chart.series,
  }, null, 2)));
  return zip.toBuffer();
}
