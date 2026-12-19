import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInbox } from '../src/inbox.mjs';

async function exchange() {
  const outputs = resolve('.artifacts');
  await mkdir(outputs, { recursive: true });
  return mkdtemp(join(outputs, 'inbox-'));
}

function newTask() {
  const latex = 'A short manuscript draft.';
  return {
    id: randomUUID(), projectId: 'studio-project', baseRevision: 'project-revision', blockIds: ['introduction'], scope: 'paragraph',
    target: { file: 'sections/introduction.tex', start: 10, end: 10 + latex.length, hash: createHash('sha256').update(latex).digest('hex'), latex, text: latex },
    prompt: 'Edit the wording.', references: [{ title: 'Example reference', file: 'C:/documents/ref.pdf', page: 1, excerptEn: 'Quoted evidence.' }],
  };
}

async function submit(paths, id, input) {
  const temporary = join(paths.candidates, `.${id}.tmp`);
  await writeFile(temporary, JSON.stringify(input), { flag: 'wx' });
  await rename(temporary, join(paths.candidates, `${id}.json`));
}

test('filesystem inbox publishes immutable tasks and deduplicates submissions after restart', async () => {
  const root = await exchange();
  let accepted = 0;
  const accept = async (incoming, task, { submissionId }) => {
    accepted++;
    assert.equal(incoming.replacementLatex, 'A revised manuscript draft.');
    assert.equal(task.target.file, 'sections/introduction.tex');
    assert.equal(task.baseRevision, 'project-revision');
    return { id: submissionId };
  };
  const inbox = await createInbox(root, { accept });
  const task = { ...newTask(), credentials: 'secret-value' };
  const copies = await Promise.all([inbox.publish(task), inbox.publish(task)]);
  assert.deepEqual(copies[0], copies[1]);
  const published = JSON.parse(await readFile(join(inbox.paths.tasks, `${task.id}.json`), 'utf8'));
  assert.equal(published.references[0].file, 'ref.pdf');
  assert.equal(published.credentials, undefined);
  assert.equal(published.outputSchema.additionalProperties, false);
  await assert.rejects(inbox.publish({ ...task, prompt: 'A second draft.' }), /内容不同/);

  const id = randomUUID();
  await submit(inbox.paths, id, { taskId: task.id, replacementLatex: 'A revised manuscript draft.' });
  const results = await Promise.all([inbox.scan(), inbox.scan()]);
  assert.equal(results[0][0].candidateId, id);
  assert.equal(results[0][0].status, 'accepted');
  assert.equal(accepted, 1);
  await inbox.stop();

  const restarted = await createInbox(root, { accept });
  assert.deepEqual(await restarted.scan(), []);
  assert.equal(accepted, 1);
});

test('filesystem inbox rejects malformed, oversized, hard-linked and out-of-scope inputs', async t => {
  const root = await exchange();
  let invoked = 0;
  const inbox = await createInbox(root, { accept: async () => { invoked++; } });
  const task = await inbox.publish(newTask());
  const candidate = id => join(inbox.paths.candidates, `${id}.json`);
  const submissions = new Map();
  const submitCase = async (reason, input) => {
    const id = randomUUID();
    submissions.set(id, reason);
    await submit(inbox.paths, id, input);
  };
  const linked = randomUUID();
  const outside = join(root, 'outside.json');
  await writeFile(outside, JSON.stringify({ taskId: task.id, replacementLatex: 'Out of scope.' }));
  try {
    await link(outside, candidate(linked));
    submissions.set(linked, 'invalid_file');
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('Windows denied creation of a hard link in this test session.');
  }
  const symlinked = randomUUID();
  try {
    await symlink(outside, candidate(symlinked), 'file');
    submissions.set(symlinked, 'invalid_file');
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('Windows denied creation of a symbolic link in this test session.');
  }
  const badJson = randomUUID();
  await writeFile(candidate(badJson), '{broken');
  submissions.set(badJson, 'invalid_json');
  const tooBig = randomUUID();
  await writeFile(candidate(tooBig), 'x'.repeat(262145));
  submissions.set(tooBig, 'invalid_size');
  await submitCase('invalid_candidate', { taskId: '../outside', replacementLatex: 'Not valid.' });
  await submitCase('invalid_candidate', { taskId: task.id, replacementLatex: 'Not valid.', path: '../paper.tex' });
  await submitCase('task_missing', { taskId: randomUUID(), replacementLatex: 'Not valid.' });
  await writeFile(join(inbox.paths.candidates, '.temporary-writing.tmp'), '{"incomplete"');
  await writeFile(join(inbox.paths.candidates, 'unused.json'), 'ignored');
  await assert.rejects(inbox.publish({ ...newTask(), target: { ...task.target, file: '../outside.tex' } }), /范围无效/);

  const reports = await inbox.scan();
  assert.equal(reports.length, submissions.size);
  for (const report of reports) {
    assert.equal(report.status, 'rejected');
    assert.equal(report.reason, submissions.get(report.submissionId));
  }
  assert.equal(invoked, 0);
});

test('filesystem inbox propagates conflicts and retries temporary service errors', async () => {
  const root = await exchange();
  let attempts = 0;
  const inbox = await createInbox(root, { accept: async (candidate, _task, { submissionId }) => {
    if (candidate.replacementLatex === 'Stale.') throw Object.assign(new Error('Private details.'), { status: 409 });
    if (++attempts === 1) throw new Error('Service unavailable.');
    return { id: submissionId };
  } });
  const task = await inbox.publish(newTask());
  const stale = randomUUID();
  const retry = randomUUID();
  await submit(inbox.paths, stale, { taskId: task.id, replacementLatex: 'Stale.' });
  await submit(inbox.paths, retry, { taskId: task.id, replacementLatex: 'Retry.' });
  const first = await inbox.scan();
  assert.equal(first.find(row => row.submissionId === stale).reason, 'conflict');
  assert.equal(first.find(row => row.submissionId === retry).status, 'retry');
  const report = await readFile(join(inbox.paths.reports, `${stale}.json`), 'utf8');
  assert.doesNotMatch(report, /Private details/);
  assert.equal((await inbox.scan())[0].status, 'accepted');
  assert.equal(attempts, 2);
});
