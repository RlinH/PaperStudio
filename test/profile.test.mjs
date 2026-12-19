import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProfiles } from '../src/profile.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'paperstudio-profile-'));
  let profiles = createProfiles(dir);
  t.after(async () => {
    profiles.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { get profiles() { return profiles; }, reopen() { profiles.close(); profiles = createProfiles(dir); return profiles; } };
}

test('profiles persist author edits per project and reject stale revisions', async (t) => {
  const fixtureStore = await fixture(t);
  const { profiles } = fixtureStore;
  assert.equal(profiles.get('paper').revision, 0);
  const first = profiles.put('paper', { expectedRevision: 0, researchQuestion: 'Does the representation remain stable?', symbols: [{ symbol: 'X', meaning: 'Input' }],
    datasets: ['Synthetic benchmark'], contributions: ['A deterministic characterization'] });
  assert.equal(first.revision, 1);
  assert.ok(first.updatedAt);
  assert.throws(() => profiles.put('paper', { expectedRevision: 0, targetVenue: 'ACL' }), { status: 409, code: 'PROFILE_CONFLICT' });
  const second = profiles.put('paper', { expectedRevision: 1, targetVenue: 'ICLR' });
  assert.deepEqual(second.datasets, first.datasets);
  assert.deepEqual(second.symbols, first.symbols);
  assert.equal(profiles.put('paper', { expectedRevision: 2, targetVenue: 'ICLR' }).revision, 2);
  assert.deepEqual(fixtureStore.reopen().get('paper'), second);
  assert.equal(fixtureStore.profiles.get('different-paper').revision, 0);
});

test('profile context emits confirmed facts and precise protection rules only', async (t) => {
  const { profiles } = await fixture(t);
  const confirmedFacts = [{ text: 'The experiment uses the fixed split.', source: 'methods.tex:28' }];
  const writingPreferences = 'Prefer plain scientific English.';
  const protectedContent = [{ kind: 'number', value: '2.7', note: 'Recorded metric' }, { kind: 'dataset', value: 'FixedBench', note: '' }];
  profiles.put('paper', { confirmedFacts, writingPreferences, inferredFacts: ['The method probably generalizes.'], protectedContent,
    results: ['Unreviewed estimate'], methodology: 'Unknown fields are ignored.' });
  assert.deepEqual(profiles.context('paper'), { confirmedFacts, writingPreferences, protectedContent });
  assert.deepEqual(profiles.get('paper').inferredFacts, [{ text: 'The method probably generalizes.', source: '' }]);
  const warnings = profiles.protectionWarnings('paper', 'FixedBench measured 2.7.', 'OtherBench measured 2.71.');
  assert.equal(warnings.length, 2);
  assert.equal(profiles.protectionWarnings('paper', 'FixedBench measured 2.7.', 'FixedBenchPlus measured -2.7.').length, 2);
  assert.deepEqual(profiles.protectionWarnings('paper', 'FixedBench measured 2.7.', 'The 2.7 result comes from FixedBench.'), []);
  assert.deepEqual(profiles.protectionWarnings('paper', 'Section prose without data.', 'An equivalent revision.'), []);
  assert.throws(() => profiles.put('paper', { protectedContent: [{ kind: 'number', value: 'unknown' }] }), { code: 'INVALID_PROFILE' });
  assert.equal(profiles.get('paper').revision, 1);
});
