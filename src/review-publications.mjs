// Original publications verified against the methods named in the temporal graph tables.
const temporalGraphPapers = {
  dyrep: {
    title: 'DyRep: Learning Representations over Dynamic Graphs', author: 'Trivedi', year: 2019,
    venue: 'ICLR', source: 'OpenReview', url: 'https://openreview.net/forum?id=Hye9lnCct7',
    pdfUrl: 'https://openreview.net/pdf?id=Hye9lnCct7', arxivId: '1803.04051', preprintYear: 2018,
  },
  dygformer: {
    title: 'Towards Better Dynamic Graph Learning: New Architecture and Unified Library', author: 'Yu', year: 2023,
    venue: 'NeurIPS', source: 'NeurIPS Proceedings', doi: '10.52202/075280-2960', arxivId: '2303.13047',
    url: 'https://proceedings.neurips.cc/paper_files/paper/2023/hash/d611019afba70d547bd595e8a4158f55-Abstract.html',
    pdfUrl: 'https://proceedings.neurips.cc/paper_files/paper/2023/file/d611019afba70d547bd595e8a4158f55-Paper-Conference.pdf',
  },
  freedyg: {
    title: 'FreeDyG: Frequency Enhanced Continuous-Time Dynamic Graph Model for Link Prediction', author: 'Tian', year: 2024,
    venue: 'ICLR', source: 'ICLR Proceedings', url: 'https://proceedings.iclr.cc/paper_files/paper/2024/hash/21f7b745f73ce0d1f9bcea7f40b1388e-Abstract-Conference.html',
    pdfUrl: 'https://proceedings.iclr.cc/paper_files/paper/2024/file/21f7b745f73ce0d1f9bcea7f40b1388e-Paper-Conference.pdf',
  },
  graphmixer: {
    title: 'Do We Really Need Complicated Model Architectures For Temporal Networks?', author: 'Cong', year: 2023,
    venue: 'ICLR', source: 'arXiv', arxivId: '2302.11636', url: 'https://arxiv.org/abs/2302.11636',
    pdfUrl: 'https://arxiv.org/pdf/2302.11636',
  },
  jodie: {
    title: 'Predicting Dynamic Embedding Trajectory in Temporal Interaction Networks', author: 'Kumar', year: 2019,
    venue: 'KDD', source: 'Stanford SNAP', doi: '10.1145/3292500.3330895', arxivId: '1908.01207', url: 'https://snap.stanford.edu/jodie/',
    pdfUrl: 'https://arxiv.org/pdf/1908.01207',
  },
  memmap: {
    title: 'MemMap: An Adaptive and Latent Memory Structure for Dynamic Graph Learning', author: 'Ji', year: 2024,
    venue: 'KDD', source: 'ACM', doi: '10.1145/3637528.3672060', url: 'https://doi.org/10.1145/3637528.3672060',
    pdfUrl: 'https://openreview.net/pdf?id=adouxr9O8w',
  },
  tcl: {
    title: 'TCL: Transformer-based Dynamic Graph Modelling via Contrastive Learning', author: 'Wang', year: 2021,
    source: 'arXiv', arxivId: '2105.07944', url: 'https://arxiv.org/abs/2105.07944',
    pdfUrl: 'https://arxiv.org/pdf/2105.07944',
  },
  tgat: {
    title: 'Inductive Representation Learning on Temporal Graphs', author: 'Xu', year: 2020,
    venue: 'ICLR', source: 'arXiv', arxivId: '2002.07962', url: 'https://arxiv.org/abs/2002.07962',
    pdfUrl: 'https://arxiv.org/pdf/2002.07962',
  },
  tidformer: {
    title: 'TIDFormer: Exploiting Temporal and Interactive Dynamics Makes A Great Dynamic Graph Transformer', author: 'Peng', year: 2025,
    venue: 'KDD', source: 'ACM', doi: '10.1145/3711896.3737155', arxivId: '2506.00431', url: 'https://doi.org/10.1145/3711896.3737155',
    pdfUrl: 'https://arxiv.org/pdf/2506.00431',
  },
};

const distinctive = new Set(['dyrep', 'dygformer', 'freedyg', 'graphmixer', 'tidformer']);
const methodKey = name => name.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/gu, '');
const words = input => (input || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

export function normalizePaperTitle(title) {
  return words(title).join(' ');
}

export function verifiedPublicationByTitle(title) {
  const key = normalizePaperTitle(title);
  return Object.values(temporalGraphPapers).find(paper => normalizePaperTitle(paper.title) === key);
}

export function resolveReviewPublications(baselines, introduction = '') {
  const signatures = new Set(baselines.map(row => methodKey(row.method)).filter(name => distinctive.has(name)));
  const temporalGraphs = signatures.size >= 2 || /\b(?:temporal|dynamic|continuous-time)\s+graphs?\b|\btemporal link prediction\b/iu.test(introduction);
  const proposed = new Set([...introduction.matchAll(/\bwe\s+(?:introduce|propose|present|develop)\s+([\p{L}][\p{L}\p{N}-]*)/giu)]
    .map(([, name]) => methodKey(name)));
  return baselines.map(row => {
    const key = methodKey(row.method);
    if (!row.reference && proposed.has(key)) return {...row, ownMethod:true};
    if (row.ownMethod || !Object.hasOwn(temporalGraphPapers, key)) return row;
    const paper = temporalGraphPapers[key];
    const citation = words(row.reference);
    const sourceYear = row.referenceYear?.match(/^(?:19|20)\d\d/u)?.[0] || citation.find(word => /^(?:19|20)\d\d$/u.test(word));
    const matchingYear = [paper.year, paper.preprintYear].includes(Number(sourceYear));
    const corroborated = citation.includes(paper.author.toLowerCase()) && matchingYear;
    if (!(temporalGraphs || corroborated) || (sourceYear && !matchingYear)) return row;
    return {...row, searchQuery: paper.title, publication: paper};
  });
}
