// 在本目录运行 node reproduce.mjs 可复核三篇教学短文中的数值。
// 加 --pdf 可用本机的 TeX Live 和 pdftotext 重建 PDF 与提取文本。
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const dir = fileURLToPath(new URL('.',import.meta.url));
const median = (...values) => values.sort((a,b) => a-b)[1];
const methods = {
  raw: (x,t) => x[t],
  trailingMean: (x,t) => (x[t-2]+x[t-1]+x[t])/3,
  trailingMedian: (x,t) => median(x[t-2],x[t-1],x[t]),
  centeredMedian: (x,t) => median(x[t-1],x[t],x[t+1]),
};

const rows = [];
const data = ['duration,step,truth,observed'];
for (const duration of [1,5]) {
  // 第 0 个位置留空，时间步直接用 1 到 24。
  const truth = Array(25).fill(0);
  truth.fill(6,10,10+duration);
  const x = truth.slice();
  x[5] = x[19] = 6;
  for (let t=1; t<=24; t++) data.push([duration,t,truth[t],x[t]].join(','));

  for (const [method,predict] of Object.entries(methods)) {
    let error = 0;
    const alarms = [];
    for (let t=3; t<=23; t++) {
      const y = predict(x,t);
      error += Math.abs(y-truth[t]);
      if (y>=4) alarms.push(t);
    }
    const hit = alarms.find(t=>truth[t]>0);
    const wait = method==='centeredMedian' ? 1 : 0;
    rows.push({duration,method,error,MAE:(error/21).toFixed(3),alarms:alarms.join(', '),
      falseAlarms:alarms.filter(t=>!truth[t]).length,firstHitReleased:hit ? hit+wait : null});
  }
}
console.table(rows);
writeFileSync(new URL('traces.csv',import.meta.url),data.join('\n')+'\n');

if (process.argv.includes('--pdf')) {
  const papers = {};
  for (const file of ['main','peers/duration','peers/lookahead']) {
    const output = file==='main' ? '.' : 'peers';
    for (let pass=0; pass<2; pass++) {
      execFileSync('pdflatex',['-no-shell-escape','-halt-on-error','-interaction=nonstopmode',
        '-synctex=1','-output-directory='+output,file+'.tex'],
        {cwd:dir,env:{...process.env,SOURCE_DATE_EPOCH:'1767225600'}});
    }
    const source = readFileSync(new URL(file+'.tex',import.meta.url),'utf8');
    const title = source.match(/\\title\{([^}]+)\}/)[1];
    const author = source.match(/\\author\{([^}]+)\}/)[1];
    const text = execFileSync('pdftotext',['-layout','-enc','UTF-8',file+'.pdf','-'],{cwd:dir,encoding:'utf8'});
    const pages = text.replace(/\r/g,'').split('\f').filter(page=>page.trim());
    papers[file.split('/').at(-1)] = {title,author,pages};
  }
  writeFileSync(new URL('extracted.json',import.meta.url),JSON.stringify(papers,null,2)+'\n');
}
