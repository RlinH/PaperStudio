import test from 'node:test';
import assert from 'node:assert/strict';
import {access, readFile, readdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createAntigravityRuntime} from '../src/antigravity-runtime.mjs';
import {workspace} from './fixtures.mjs';

test('Antigravity prepares a text-only workspace and reopens only cached model metadata', async () => {
  process.env.PAPERSTUDIO_ANTIGRAVITY_EXE = process.execPath;
  process.env.PAPERSTUDIO_AGENT_TOKEN = 'local-fixture-token';
  process.env.GEMINI_API_KEY = 'local-fixture-key';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8000';
  process.env.NO_PROXY = 'localhost';
  const data = await workspace('antigravity-runtime-');
  const runtime = createAntigravityRuntime(data);
  const invocation = await runtime.options();
  const profile = join(data, 'antigravity-profile');
  try {
    assert.deepEqual(await readdir(invocation.cwd), []);
    assert.equal(invocation.env.PAPERSTUDIO_AGENT_TOKEN, undefined);
    assert.equal(invocation.env.GEMINI_API_KEY, undefined);
    assert.equal(invocation.env.HTTPS_PROXY, process.env.HTTPS_PROXY);
    assert.equal(invocation.env.NO_PROXY, process.env.NO_PROXY);
    assert.ok(invocation.args.includes('--sandbox'));
    const settings = JSON.parse(await readFile(join(profile, 'antigravity-acp', 'settings.json'), 'utf8'));
    assert.equal(settings.toolPermission, 'strict');
    assert.deepEqual(settings.permissions.deny, ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']);
  } finally {
    await invocation.cleanup();
  }
  await assert.rejects(access(invocation.cwd), {code: 'ENOENT'});
  const ready = {signedIn: true, models: [{id: 'fixture', name: 'Fixture'}], defaultModel: 'fixture'};
  await writeFile(join(profile, 'paperstudio-models.json'), JSON.stringify(ready));
  const reopened = createAntigravityRuntime(data);
  assert.equal(reopened.status().signedIn, true);
  assert.deepEqual(reopened.status().models, ready.models);
  await reopened.invalidate();
  assert.equal(createAntigravityRuntime(data).status().signedIn, false);
});
