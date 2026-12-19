import {test} from 'node:test';
import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import {figureArchive, parseCsv, renderChart} from '../src/figures.mjs';

test('bar and line SVG reuse source CSV values and preserve provenance', () => {
  const csv = 'label,value\r\n"<first, row>",-1.25\r\n"quoted ""row""",8.1e-2';
  assert.equal(parseCsv(csv).rows[0][0], '<first, row>');
  const options = {label: 'label', metric: 'value', title: '<script>unsafe</script>'};
  const bars = renderChart(csv, options);
  const line = renderChart(csv, {...options, kind: 'line'});
  assert.equal(bars.svg.includes('<script>'), false);
  assert.ok(line.svg.includes('<polyline'));
  assert.deepEqual(bars.series, line.series);
  assert.deepEqual(bars.series.map(point => point.raw), ['-1.25', '8.1e-2']);
  const zip = new AdmZip(figureArchive(csv, options));
  assert.equal(zip.readAsText('source.csv'), csv);
  assert.equal(JSON.parse(zip.readAsText('provenance.json')).sourceHash, bars.sourceHash);
  assert.throws(() => renderChart('label,value\nA,unknown', options), {status: 400});
});
