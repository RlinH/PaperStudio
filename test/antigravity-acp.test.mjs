import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authenticateAntigravity, inspectAntigravity, requestAntigravity } from '../src/antigravity-acp.mjs';

const child = String.raw`
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';

const scenario = process.argv[1];
const sessionId = 'fixture-session';
let model = 'gemini-fixture-one';
let mode = 'auto';
const models = [
  {name: 'Fixture One', value: model},
  {name: 'Fixture Two', value: 'gemini-fixture-two'},
];
const send = value => console.log(JSON.stringify({jsonrpc: '2.0', ...value}));
const update = update => send({method: 'session/update', params: {sessionId, update}});

for await (const line of createInterface({input: process.stdin})) {
  const {id, method, params} = JSON.parse(line);
  const result = value => send({id, result: value});
  switch (method) {
    case 'initialize':
      assert.equal(params.protocolVersion, 1);
      assert.equal(params.clientCapabilities.terminal, false);
      result({protocolVersion: 1, agentInfo: {name: 'agy', version: '1.5.12'}});
      break;
    case 'authenticate':
      assert.equal(scenario, 'login');
      assert.equal(params.methodId, 'oauth-personal');
      console.log('Open the following link to authenticate the ACP server: (synthetic)');
      result({});
      break;
    case 'session/new':
      assert.deepEqual(params.mcpServers, []);
      if (scenario === 'signed-out') send({id, error: {code: -32000, message: 'Auth required'}});
      else result({sessionId, configOptions: [
        {id: 'mode', type: 'select', currentValue: mode, options: [{value: 'default', name: 'Default'}]},
        {id: 'model', type: 'select', currentValue: model, options: [{name: 'Gemini group', options: models}]},
      ]});
      break;
    case 'session/set_config_option':
      assert.equal(params.sessionId, sessionId);
      if (params.configId === 'model') model = params.value;
      else if (params.configId === 'mode') mode = params.value;
      else throw new Error('Unexpected fixture config');
      result({});
      break;
    case 'session/prompt':
      assert.equal(mode, 'default');
      assert.equal(model, 'gemini-fixture-two');
      assert.equal(params.sessionId, sessionId);
      assert.equal(params.prompt.length, 1);
      assert.match(params.prompt[0].text, /fixture input/);
      if (scenario === 'tool-request') send({id: 'tool', method: 'terminal/create', params: {sessionId}});
      else if (scenario === 'tool-update') update({sessionUpdate: 'tool_call', toolCallId: 'tool'});
      else if (scenario === 'verification') {
        update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '\n⚠ Verification Required\n'}});
        result({stopReason: 'end_turn'});
      }
      else {
        update({sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: 'Exclude this'}});
        update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '{"ok":'}});
        if (scenario !== 'cancel') {
          update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '"ok"}'}});
          result({stopReason: 'end_turn', usage: {inputTokens: 4, outputTokens: 2}});
        }
      }
      break;
  }
}
`;

const fixture = scenario => ({executable: process.execPath, args: ['--input-type=module', '--eval', child, scenario],
  cwd: process.cwd(), env: {}, model: 'gemini-fixture-two', timeoutMs: 5000});
const rewrite = (scenario, signal, onPartial) => requestAntigravity(fixture(scenario), 'Rewrite.', {draft: 'fixture input'},
  {ok: 12}, signal, onPartial);

test('Antigravity ACP discovers models and generates validated text via the chosen model', async () => {
  assert.deepEqual(await inspectAntigravity(fixture('signed-out')), {signedIn: false, models: []});
  assert.deepEqual(await authenticateAntigravity(fixture('login')), {});
  assert.deepEqual(await inspectAntigravity(fixture('models')), {signedIn: true,
    models: [{id: 'gemini-fixture-one', name: 'Fixture One'}, {id: 'gemini-fixture-two', name: 'Fixture Two'}], defaultModel: 'gemini-fixture-one'});
  const chunks = [];
  assert.deepEqual(await rewrite('text', undefined, part => chunks.push(part)), {result: {ok: 'ok'},
    model: 'gemini-fixture-two', usage: {inputTokens: 4, outputTokens: 2, totalTokens: 6, cost: null}});
  assert.deepEqual(chunks, ['{"ok":', '{"ok":"ok"}']);
});

test('Antigravity ACP rejects client or native tool use and cancels a streaming response', async () => {
  const controller = new AbortController();
  await assert.rejects(rewrite('cancel', controller.signal, () => controller.abort()), {code: 'CANCELLED'});
  for (const scenario of ['tool-request', 'tool-update']) {
    await assert.rejects(rewrite(scenario), {code: 'ANTIGRAVITY_TOOLS_BLOCKED'});
  }
});

test('Antigravity account verification notice stays separate from candidates', async () => {
  await assert.rejects(rewrite('verification'), {code: 'ANTIGRAVITY_VERIFICATION_REQUIRED'});
});
