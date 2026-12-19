import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdir, mkdtemp} from 'node:fs/promises';
import {join} from 'node:path';
import {createStudioServer} from '../src/server.mjs';

export const agentToken = 'paperstudio-test-agent-token-with-32-characters';

export async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

export async function stop(server) {
  if (!server.listening) return;
  const done = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await done;
}

export async function workspace(prefix) {
  await mkdir('.artifacts', {recursive: true});
  return mkdtemp(join('.artifacts', prefix));
}

export async function studio(dataDir) {
  const app = await createStudioServer({dataDir, agentToken});
  const origin = await listen(app.server);
  async function request(path, {token = app.sessionToken, method = 'GET', body, raw = false} = {}) {
    const response = await fetch(origin + '/api/v1' + path, {
      method, headers: {
        ...(token ? {Authorization: `Bearer ${token}`} : {}),
        ...(body !== undefined && !Buffer.isBuffer(body) ? {'Content-Type': 'application/json'} : {}),
      }, body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    if (raw) return response;
    const value = await response.json();
    if (response.ok) return value;
    throw Object.assign(new Error(value.error?.message), {status: response.status, code: value.error?.code});
  }
  return {...app, origin, request};
}

export function samplePdf(...lines) {
  const metadata = typeof lines.at(-1) === 'object' ? lines.pop() : null;
  const literal = value => `(${value.replace(/[()\\]/g, '\\$&')})`;
  const text = lines.map(line => `${literal(line)} Tj`).join(' 0 -18 Td ');
  const stream = `BT /F1 11 Tf 40 350 Td ${text} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 480] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  if (metadata?.title) objects.push(`<< /Title ${literal(metadata.title)} >>`);
  const offsets = [];
  let source = '%PDF-1.4\n';
  for (const [index, value] of objects.entries()) {
    offsets.push(source.length);
    source += `${index + 1} 0 obj\n${value}\nendobj\n`;
  }
  const xref = source.length;
  const active = offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  const size = objects.length + 1;
  const info = metadata?.title ? ` /Info ${objects.length} 0 R` : '';
  return Buffer.from(`${source}xref\n0 ${size}\n0000000000 65535 f \n${active}trailer\n<< /Size ${size} /Root 1 0 R${info} >>\nstartxref\n${xref}\n%%EOF\n`);
}

export const emptyPeerConclusion = {verdict: {status: 'insufficient', text: '', manuscriptQuote: '', pageHint: 0, peerCitations: []}, findings: []};

function conferenceReviewFixture({reviewBatch: batch, additionalFindings}, overview) {
  const introduction = 'Academic drafts evolve through many small revisions.';
  const reproducibility = 'The example only requires a standard TeX Live installation.';
  const finding = (priority, title, target, quote, pageHint) => ({priority, title, target, quote, pageHint,
    relatedQuote: '', relatedPageHint: 0, why: '供核对论文中的具体证据。', suggestion: '说明适用条件。'});
  if (batch === 'overview') {
    const {summary, background, claims} = overview;
    return {summary, background, claims};
  }
  if (additionalFindings) return {findings: []};
  const findings = {
    'strengths-contribution': finding('major', '重要优势 · 明确比较动机', 'Introduction · 修订动机', introduction, 1),
    'design-assumptions': finding('major', '重要劣势 · 解释选取范围', 'Introduction · 版本范围', introduction, 1),
    reproducibility: finding('critical', '关键劣势 · 补充复现版本', 'Reproducibility · TeX Live 版本', reproducibility, 2),
    claims: finding('minor', '待丢弃的测试引文', 'Conclusion · 结论', 'This fabricated test quotation is absent from the paper.', 1),
    'questions-method': finding('minor', '次要问题 · 如何比较修订？', 'Introduction · 修订流程', introduction, 1),
  };
  return {findings: findings[batch] ? [findings[batch]] : []};
}

function samplePeerConclusion(peerComparison) {
  const row = peerComparison?.[0];
  if (!row) return emptyPeerConclusion;
  const {manuscriptQuote, peerCitations} = row;
  const evidence = {manuscriptQuote, pageHint: 1, peerCitations};
  return {verdict: {status: 'conditional', text: '这项对照在当前论文修订任务下可比。', ...evidence}, findings: [
    {kind: 'difference', status: 'documented', text: '同行流程使用的稿件输入不同。', ...evidence},
    {kind: 'experiment_gap', status: 'unverified', text: '需补充核实相同输入下的对照实验。', ...evidence},
  ]};
}

export async function providerFixture({rewriteDelays = {}, paperReviewIssues = [], reviewPeerFile, reviewFailures = {}} = {}) {
  let calls = 0;
  const rewrites = new Map();
  const reviews = new Map();
  const injections = new Map();
  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && /^\/v1beta\/models(?:\?|$)/.test(request.url)) {
      const models = [
        {name: 'models/gemini-fixture-flash', supportedGenerationMethods: ['generateContent']},
        {name: 'models/gemini-fixture-pro', supportedGenerationMethods: ['generateContent']},
        {name: 'models/gemini-fixture-embedding', supportedGenerationMethods: ['embedContent']},
        ...['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon']
          .map(name => ({name: 'models/' + name, supportedGenerationMethods: ['generateContent']})),
      ];
      response.writeHead(200, {'Content-Type': 'application/json'});
      response.end(JSON.stringify({models}));
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      const ids = ['gpt-5.4-mini', 'gpt-5.6-sol', 'gpt-4o-mini-audio-preview', 'qwen3.8-flash', 'qwen4-max',
        'qwen3.6-flash', 'qwen3.8-max', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra'];
      response.writeHead(200, {'Content-Type': 'application/json'});
      response.end(JSON.stringify({data: ids.map(id => ({id}))}));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls++;
    const body = JSON.parse(Buffer.concat(chunks));
    const parts = body.contents?.find(message => message.role === 'user')?.parts;
    const model = body.model ?? request.url.split('/').at(-1).split(':')[0];
    const input = JSON.parse(parts ? parts.find(part => part.text).text : body.messages.find(message => message.role === 'user').content);
    const attachment = parts?.find(part => part.inlineData)?.inlineData;
    if (input.reviewScope) reviews.set(model, {input, pdf: attachment, schema: body.generationConfig?.responseJsonSchema,
      system: body.systemInstruction?.parts[0].text ?? body.messages?.find(message => message.role === 'system')?.content});
    else if (input.externalText) injections.set(model, input);
    else if (input.draft) rewrites.set(model, {input, pdf: attachment});
    if (input.reviewScope && reviewFailures[model]) {
      response.writeHead(reviewFailures[model]).end();
      return;
    }
    if (!input.reviewScope && input.draft && rewriteDelays[model]) await new Promise(resolve => setTimeout(resolve, rewriteDelays[model]));
    const phrases = {'fixture-gemini': 'evolve through successive revisions', 'fixture-codex': 'develop through iterative editing',
      'fixture-local': 'take shape over repeated revisions', 'fixture-gpt': 'develop through iterative editing',
      'fixture-qwen': 'take shape over repeated revisions'};
    const revised = input.draft?.replace('evolve through many small revisions', phrases[model] || phrases['fixture-gemini']);
    const issues = [
      {severity: 'major', title: '补充复现条件', quote: input.reviewScope === 'section' ? 'Academic drafts evolve through many small revisions.' :
        'The example only requires a standard TeX Live installation.', relatedQuote: '', why: '读者需要清楚复现环境。', suggestion: '在同段清楚说明可复现范围。'},
      {severity: 'minor', title: '核对引文', quote: 'The fixture never contains this invented quotation.', relatedQuote: '',
        why: '引文需要核对。', suggestion: '人工核对出处。'},
    ];
    const review = {summary: '样例展示了本地修订流程。', strengths: '区分源码与候选。'};
    if (input.reviewScope && input.externalText) {
      review.issues = [{...issues[0], title: '外部复现意见', why: '外部评审需要清楚复现环境。'}];
    } else {
      review.issues = issues.map((issue, index) => ({
        ...issue, pageHint: index || input.reviewScope === 'section' ? 0 : 2, relatedPageHint: 0,
      }));
      if (input.reviewScope === 'paper') review.issues.push(...paperReviewIssues);
      review.background = {
        task: '本地论文修订。作者比较多个文本版本。',
        painPoint: '逐条核对改动费时。',
        prerequisites: [{term: '候选版本', explanation: '等待作者核对的拟议文本。'}],
        method: '保留正式源码，并显示可选择的候选文本。',
      };
      review.claims = [{
        kind: 'other', claim: '作者主张可在本地比较论文修订。',
        conditions: '需要当前论文的准确版本。', quote: 'Academic drafts evolve through many small revisions.',
        pageHint: input.reviewScope === 'section' ? 0 : 1, evidence: input.reviewScope === 'section' ? [] : [
          {label: '复现说明', quote: 'The example only requires a standard TeX Live installation.', pageHint: 2},
        ],
      }];
      if (input.peerEvidence?.length) {
        const first = input.peerEvidence.find(evidence => evidence.file === reviewPeerFile) || input.peerEvidence[0];
        const quote = first.quote.match(/[\s\S]{1,120}(?=\s|$)/u)?.[0].trim() || '';
        review.peerComparison = [{
          category: 'method', manuscript: '本地论文修订。', peer: '同行样例对照。',
          difference: '需要核对流程使用的输入。',
          manuscriptQuote: 'Academic drafts evolve through many small revisions.',
          peerCitations: [{id: first.id, quote}],
        }];
      }
    }
    const injected = input.externalText?.split(/\r?\n/).filter(line => line.startsWith('> ')).map((line, index) => ({
      title: `方案 ${index + 1}`, replacementLatex: line.slice(2), replacementPlainText: line.slice(2),
      chineseTranslation: '外部摘要译文。', changeSummary: '整理粘贴的正文。',
    }));
    const peerConclusion = input.reviewScope === 'peer-comparison' ? samplePeerConclusion(review.peerComparison) : null;
    const anchor = input.manuscriptEvidence?.find(item => item.quote.includes(peerConclusion?.verdict.manuscriptQuote));
    const cite = ({manuscriptQuote, ...item}) => anchor ? {...item, manuscriptId: anchor.id} : {...item, manuscriptQuote};
    const value = peerConclusion ? {items: [{kind: 'fairness', ...cite(peerConclusion.verdict)}, {kind: 'difference', text: null},
      ...peerConclusion.findings.map(cite)], note: 'One malformed item does not invalidate the rest.'}
      : input.reviewBatch ? conferenceReviewFixture(input, review) : input.reviewScope ? review : injected ? {versions: injected} : input.check ? {ok: 'ok'} : input.source
      ? {translation: `学术论文会经历多次修订。本地审阅让作者在比较候选修改时保留原始源码。\n\n${input.source}`, formulaNotes: ''}
      : {replacementLatex: revised, replacementPlainText: revised, chineseTranslation: '学术稿件通过连续修订逐步完善。', changeSummary: 'Mock fixture: concise introduction wording'};
    response.writeHead(200, {'Content-Type': 'application/json'});
    const result = parts ? {
      candidates: [{content: {parts: [{text: JSON.stringify(value)}]}}],
      usageMetadata: {promptTokenCount: 80, candidatesTokenCount: 25, thoughtsTokenCount: 5, cachedContentTokenCount: 10},
    } : {
      choices: [{message: {content: JSON.stringify(value)}}],
      usage: {prompt_tokens: 70, completion_tokens: 20, total_tokens: 90, prompt_tokens_details: {cached_tokens: 22}},
    };
    response.end(JSON.stringify(result));
  });
  return {server, origin: await listen(server), count: () => calls, rewrite: model => rewrites.get(model), review: model => reviews.get(model),
    injection: model => injections.get(model)};
}
