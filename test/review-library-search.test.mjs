import assert from 'node:assert/strict';
import {test} from 'node:test';
import {searchPublishedPapers} from '../src/review-library-search.mjs';
import {resolveReviewPublications} from '../src/review-publications.mjs';

test('published baseline links require context and retain the manuscript citation', () => {
  const p = {method:'TCL', page:6, table:'Table 1'};
  assert.equal(resolveReviewPublications([p])[0].publication, undefined);
  const reference = 'Lu Wang et al. 2021. TCL: Transformer-based Dynamic Graph Modelling via Contrastive Learning.';
  const [matched] = resolveReviewPublications([{...p, reference}]);
  assert.equal(matched.reference, reference);
  assert.equal(matched.publication.arxivId, '2105.07944');
  assert.equal(matched.searchQuery, matched.publication.title);
  assert.equal(resolveReviewPublications([{...p, reference:'Authors. 2017. Different TCL.'}], 'temporal graph')[0].publication, undefined);
  const [free] = resolveReviewPublications([{method:'FreeDyG'}, {method:'DyGFormer'}]);
  assert.match(free.publication.url, /^https:\/\/proceedings\.iclr\.cc\//);
  assert.equal(resolveReviewPublications([{method:'ResearchModel'}], 'We introduce ResearchModel, a temporal graph model.')[0].ownMethod, true);
});

test('exact titles of verified papers need no public catalog lookup', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected catalog lookup'); });
  const matches = await searchPublishedPapers('FreeDyG: Frequency Enhanced Continuous-Time Dynamic Graph Model for Link Prediction');
  assert.deepEqual(matches.map(item => [item.venue, item.year]), [['ICLR', 2024]]);
  assert.equal(fetch.mock.callCount(), 0);
});

const title = 'A publication with an exact title';
const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
  <id>http://arxiv.org/abs/2506.00431v2</id><title>${title}</title><published>2025-06-02T00:00:00Z</published>
  <link href="https://unrelated.example/file.pdf" type="application/pdf"/><arxiv:doi>10.1111/example</arxiv:doi>
  </entry></feed>`;

test('title search places exact publications before tangential hits and merges arXiv PDF metadata', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async url => {
    if (url.hostname === 'export.arxiv.org') return new Response(atom);
    assert.equal(url.hostname, 'api.crossref.org');
    assert.equal(url.searchParams.get('query.bibliographic'), title);
    return Response.json({message:{items:[{DOI:'10.1111/noise',title:['A loose match']}, {DOI:'10.1111/example',title:[title]}]}});
  });
  const matches = await searchPublishedPapers(title);
  assert.equal(mock.mock.callCount(), 2);
  assert.deepEqual(matches.map(item => item.title), [title, 'A loose match']);
  assert.equal(matches[0].pdfUrl, 'https://arxiv.org/pdf/2506.00431v2');
  assert.equal(matches[0].doi, '10.1111/example');
});

test('arXiv identifiers use an exact lookup and a failed source leaves other candidates available', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url.hostname === 'export.arxiv.org') return new Response(atom);
    return new Response(null, {status:503});
  });
  const [identified] = await searchPublishedPapers('https://arxiv.org/abs/2506.00431');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].searchParams.get('id_list'), '2506.00431');
  assert.equal(identified.arxivId, '2506.00431v2');
  assert.equal((await searchPublishedPapers(title))[0].title, title);
});
