import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKnowledge } from '../src/knowledge.mjs';

async function fixture(t, model) {
  const dir = await mkdtemp(join(tmpdir(), 'paperstudio-embedding-'));
  let library = createKnowledge(dir, { embeddingModel: model });
  t.after(async () => {
    library.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { get library() { return library; }, reopen() { library.close(); library = createKnowledge(dir, { embeddingModel: model }); return library; } };
}

test('missing embedding model leaves full-text search available', async (t) => {
  const { library } = await fixture(t, '');
  await library.importBytes('archive.md', Buffer.from('# Archive\n\nSemantics independent of indexing mode.'));
  assert.deepEqual(library.embeddingStatus(), { configured: false });
  await assert.rejects(library.searchHybrid('semantics'), { code: 'EMBEDDING_UNCONFIGURED' });
  assert.equal(library.search('semantics')[0].file, 'archive.md');
});

test('configured local model retrieves nonliteral semantic matches and stores the vectors', {
  skip: !process.env.PAPERSTUDIO_EMBEDDING_MODEL,
}, async (t) => {
  const data = await fixture(t, process.env.PAPERSTUDIO_EMBEDDING_MODEL);
  const { library } = data;
  const transport = await library.importBytes('transport.md', Buffer.from('# Road motion\n\nVehicle speed calibration enables accurate motion estimation.'));
  await library.importBytes('botany.md', Buffer.from('# Seasonal plants\n\nFlower tissues develop during the seasonal heat cycle.'));
  assert.deepEqual(library.embeddingStatus(), { configured: true });
  assert.equal(library.search('automobile velocity').length, 0);
  const match = await library.searchHybrid('automobile velocity', 1);
  assert.equal(match.results[0].id, transport.id);
  assert.ok(match.indexedChunks > 1);
  assert.equal(match.indexedChunks, match.totalChunks);
  const reopened = await data.reopen().searchHybrid('automobile velocity', 1);
  assert.deepEqual(reopened, match);
});
