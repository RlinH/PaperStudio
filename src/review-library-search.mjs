import {normalizePaperTitle, verifiedPublicationByTitle} from './review-publications.mjs';
import {serviceError} from './studio-db.mjs';

const crossrefEndpoint = 'https://api.crossref.org/works';
const arxivEndpoint = 'https://export.arxiv.org/api/query';
const doiPattern = /^10\.\d{4,9}\/[^\s]+$/u;
const arxivPattern = /^(?:arxiv:\s*|https?:\/\/arxiv\.org\/(?:abs|pdf)\/)?((?:[a-z.-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?)(?:\.pdf)?$/iu;
const doiUrl = doi => `https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}`;

async function readCatalog(url, source, accept, exact) {
  const signal = AbortSignal.timeout(9_000);
  try {
    const response = await fetch(url, {headers: {Accept: accept, 'User-Agent': 'PaperStudio/0.1'}, redirect: 'error', signal});
    if (!response.ok) {
      await response.body?.cancel();
      if (exact && response.status === 404) return null;
      const message = response.status === 429 ? '查询频率受限，请稍后重试' : `查询失败（HTTP ${response.status}）`;
      throw serviceError(`${source} ${message}`, 502);
    }
    const decoder = new TextDecoder();
    let raw = '';
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 512 * 1024) throw serviceError(`${source} 返回的书目信息过大`, 502);
      raw += decoder.decode(chunk, {stream: true});
    }
    return raw + decoder.decode();
  } catch (error) {
    if (error.status) throw error;
    throw serviceError(signal.aborted ? `${source} 查询超时` : `无法读取 ${source} 书目，请检查网络后重试`, 502);
  }
}

async function crossref(query, doi) {
  const url = new URL(doi ? `${crossrefEndpoint}/${encodeURIComponent(doi)}` : crossrefEndpoint);
  if (!doi) url.search = new URLSearchParams({'query.bibliographic': query, rows: '8', select: 'DOI,title,container-title,published'});
  const raw = await readCatalog(url, 'Crossref', 'application/json', doi);
  if (raw === null) return [];
  let result;
  try { result = JSON.parse(raw)?.message; } catch {}
  const items = doi ? result && [result] : result?.items;
  if (!Array.isArray(items)) throw serviceError('Crossref 返回的书目格式无效', 502);
  return items.slice(0, 8).flatMap(item => {
    const id = item?.DOI;
    const title = item?.title?.[0];
    if (typeof id !== 'string' || !doiPattern.test(id) || id.length > 300 || typeof title !== 'string' || !title.trim()) return [];
    const venue = item['container-title']?.[0];
    const year = item.published?.['date-parts']?.[0]?.[0];
    return [{doi:id, title:title.slice(0, 400), venue:typeof venue === 'string' ? venue.slice(0, 200) : '',
      year:Number.isSafeInteger(year) ? year : null, url:doiUrl(id), source:'Crossref'}];
  });
}

const xml = {amp:'&', lt:'<', gt:'>', quot:'"', apos:"'"};
const plain = text => text.replace(/&(amp|lt|gt|quot|apos);/gu, (_, key) => xml[key]).replace(/\s+/gu, ' ').trim();

async function arxiv(query, id) {
  const url = new URL(arxivEndpoint);
  url.search = new URLSearchParams(id ? {id_list: id, max_results:'1'} : {
    search_query:`ti:"${query.replace(/["\\]/gu, ' ').trim()}"`, max_results:'6',
  });
  const raw = await readCatalog(url, 'arXiv', 'application/atom+xml', id);
  if (raw === null) return [];
  if (!/<feed(?:\s|>)/u.test(raw)) throw serviceError('arXiv 返回的书目格式无效', 502);
  return [...raw.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gu)].slice(0, 6).flatMap(([, entry]) => {
    const title = plain(entry.match(/<title\b[^>]*>([\s\S]*?)<\/title>/u)?.[1] || '');
    const link = entry.match(/<id\b[^>]*>(https?:\/\/arxiv\.org\/abs\/[^<]+)<\/id>/u)?.[1];
    const arxivId = link?.match(arxivPattern)?.[1];
    if (!arxivId || !title || (id && arxivId.replace(/v\d+$/u, '') !== id.replace(/v\d+$/iu, '').toLowerCase())) return [];
    const doi = entry.match(/<arxiv:doi\b[^>]*>([^<]+)<\/arxiv:doi>/u)?.[1]?.trim();
    const year = Number(entry.match(/<published\b[^>]*>(\d{4})-/u)?.[1]) || null;
    return [{title:title.slice(0, 400), source:'arXiv', arxivId, year, url:`https://arxiv.org/abs/${arxivId}`,
      pdfUrl:`https://arxiv.org/pdf/${arxivId}`, ...(doi && doiPattern.test(doi) ? {doi} : {})}];
  });
}

function rankCandidates(items, query) {
  const queryTitle = normalizePaperTitle(query);
  const tokens = new Set(queryTitle.split(' ').filter(word => word.length > 2));
  const ranked = new Map();
  for (const item of items) {
    const title = normalizePaperTitle(item.title);
    if (!title) continue;
    const key = item.doi?.toLowerCase() || title;
    const previous = ranked.get(key) || [...ranked.values()].find(row => row.title === title);
    if (previous) {
      const {pdfUrl, arxivId} = item;
      if (pdfUrl) Object.assign(previous.item, {pdfUrl, arxivId});
      continue;
    }
    const score = title === queryTitle ? 2 : [...new Set(title.split(' '))].filter(word => tokens.has(word)).length / Math.max(1, tokens.size);
    ranked.set(key, {item, title, score});
  }
  return [...ranked.values()].sort((a, b) => b.score - a.score).slice(0, 8).map(row => row.item);
}

export async function searchPublishedPapers(value) {
  const query = typeof value === 'string' ? value.trim() : '';
  if (!query || query.length > 240 || /[\u0000-\u001f]/u.test(query)) {
    throw serviceError('请输入方法名、论文标题、DOI 或 arXiv 编号（最多 240 字）');
  }
  const verified = verifiedPublicationByTitle(query);
  if (verified) return [verified];
  const doi = query.replace(/^https?:\/\/doi\.org\//iu, '').replace(/^doi:\s*/iu, '');
  const arxivDoi = doi.replace(/^10\.48550\/arxiv\./iu, '');
  if (arxivDoi !== doi && arxivPattern.test(arxivDoi)) return arxiv(query, arxivDoi);
  if (doiPattern.test(doi)) return crossref(query, doi);
  const arxivId = query.match(arxivPattern)?.[1];
  if (arxivId) return arxiv(query, arxivId);
  const catalogs = await Promise.allSettled([crossref(query), arxiv(query)]);
  if (catalogs.every(result => result.status === 'rejected')) {
    throw serviceError(`公开书目暂不可用。${catalogs.map(result => result.reason.message).join(' · ')}`, 502);
  }
  return rankCandidates(catalogs.flatMap(result => result.status === 'fulfilled' ? result.value : []), query);
}
