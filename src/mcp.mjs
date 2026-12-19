import {createInterface} from 'node:readline';

const port = Number(process.env.PAPERSTUDIO_PORT || 17890);
const token = process.env.PAPERSTUDIO_AGENT_TOKEN || '';
const origin = `http://127.0.0.1:${port}/api/v1`;
const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const info = {name: 'PaperStudio', version: '0.1.0'};
const string = {type: 'string'};
const integer = {type: 'integer', minimum: 1};
const projectPath = value => `/projects/${encodeURIComponent(value.projectId)}`;
const blockPath = value => `/blocks/${encodeURIComponent(value.blockId)}`;
const blocksQuery = value => new URLSearchParams({projectId: value.projectId, ...(value.providerId ? {providerId: value.providerId} : {})});

async function request(path, payload) {
  if (token.length < 32) throw new Error('Configure PAPERSTUDIO_AGENT_TOKEN with the same value as the desktop service.');
  const response = await fetch(origin + path, {
    method: payload ? 'POST' : 'GET',
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error?.message || `PaperStudio responded with HTTP ${response.status}`);
  return data;
}

const project = {projectId: string};
const block = {...project, blockId: string};
const tools = new Map();
function register(name, description, properties, required, run, {write = false} = {}) {
  tools.set(name, {
    name, description, inputSchema: {type: 'object', properties, required, additionalProperties: false},
    annotations: {readOnlyHint: !write, destructiveHint: false, openWorldHint: false}, run,
  });
}
register('list_projects', 'List local PaperStudio projects.', {}, [], () => request('/projects'));
register('get_paper_outline', 'Read the current structural outline.', project, ['projectId'], value => request(projectPath(value) + '/structure'));
register('get_project_context', 'Read project title, source revision and section names.', project, ['projectId'], value => request(projectPath(value) + '/context'));
register('read_paragraph', 'Read the current block including its source range and hash.', block, ['projectId', 'blockId'], value => request(`${blockPath(value)}?${blocksQuery(value)}`));
register('read_section', 'Read source blocks belonging to the requested section title.', {...project, section: string}, ['projectId', 'section'], async value => {
  const blocks = await request(projectPath(value) + '/blocks');
  return blocks.filter(item => item.section === value.section || item.title === value.section);
});
register('get_translation', 'Read the locally cached Chinese translation.', {...block, providerId: string}, ['projectId', 'blockId'], value => request(`${blockPath(value)}/translation?${blocksQuery(value)}`));
register('search_knowledge_base', 'Search locally indexed papers and page excerpts.', {query: string, limit: integer}, ['query'], value => request('/knowledge/search', value));
register('get_revision_history', 'List local revision history.', project, ['projectId'], value => request(projectPath(value) + '/history'));
register('get_compile_errors', 'Read diagnostics from the last attempt.', project, ['projectId'], async value => (await request(projectPath(value))).lastCompile?.diagnostics || []);
register('submit_rewrite_candidate', 'Submit a LaTeX replacement against a fixed source revision for desktop review.', {
  ...block, baseRevision: string, replacementLatex: string, chineseTranslation: string, changeSummary: string,
  scope: {type: 'string', enum: ['paragraph', 'section', 'table', 'equation', 'figure', 'abstract', 'caption']},
}, ['projectId', 'blockId', 'baseRevision', 'replacementLatex'], value => request('/candidates', value), {write: true});
register('request_apply_candidate', 'Request a desktop user decision for a specific candidate.', {candidateId: string}, ['candidateId'],
  value => request(`/candidates/${encodeURIComponent(value.candidateId)}/request-apply`, {}), {write: true});

const write = (id, fields) => process.stdout.write(JSON.stringify({jsonrpc: '2.0', id, ...fields}) + '\n');
const list = () => [...tools.values()].map(({run, ...tool}) => tool);
for await (const line of createInterface({input: process.stdin, crlfDelay: Infinity})) {
  let message;
  try {
    if (line.length > 2000000) throw new Error();
    message = JSON.parse(line);
  } catch {
    write(null, {error: {code: -32700, message: 'Parse error'}});
    continue;
  }
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    write(message?.id ?? null, {error: {code: -32600, message: 'Invalid request'}});
    continue;
  }
  if (!Object.hasOwn(message, 'id')) continue;
  const {id, params, method} = message;
  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    const protocolVersion = supported.includes(requested) ? requested : supported[0];
    write(id, {result: {protocolVersion, capabilities: {tools: {}}, serverInfo: info}});
  } else if (method === 'ping') write(id, {result: {}});
  else if (method === 'tools/list') write(id, {result: {tools: list()}});
  else if (method === 'tools/call') {
    const tool = tools.get(params?.name);
    if (!tool) {
      write(id, {error: {code: -32602, message: 'Unknown tool'}});
      continue;
    }
    try {
      const args = params.arguments || {};
      for (const key of tool.inputSchema.required) {
        if (typeof args[key] !== tool.inputSchema.properties[key].type || !args[key]) throw new Error(`Invalid argument: ${key}`);
      }
      const data = await tool.run(args);
      write(id, {result: {content: [{type: 'text', text: JSON.stringify(data)}]}});
    } catch (failure) {
      write(id, {result: {isError: true, content: [{type: 'text', text: failure.message}]}});
    }
  } else write(id, {error: {code: -32601, message: 'Unknown method'}});
}
