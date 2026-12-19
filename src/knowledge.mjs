import { execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { createEmbeddingWorker } from './embedding.mjs';
import { openStudioDb, serviceError } from './studio-db.mjs';

const exec = promisify(execFile);
const maxInput = 64 * 1024 * 1024;
const fileTypes = new Set(['.pdf', '.md', '.tex', '.bib', '.ris', '.txt']);
const knownHeading = /^(?:\d+(?:\.\d+)*[. ]+)?(?:abstract|introduction|related work|background|method(?:ology)?|experiments?|results?|discussion|conclusions?|references|appendix)\b[^.!?]{0,55}$/i;
const semanticScanLimit = 8000;
const embeddingsPerSearch = 24;

export function knowledgeTitle(file, title) {
  const extension = extname(file);
  const sourceMetadata = extension.toLowerCase() === '.pdf' && /\.(?:dvi|eps|ps|tex|latex|lyx|odt|docx?)$|\\[a-z]+/iu.test(title);
  return title && !sourceMetadata ? title : basename(file, extension);
}

function heading(line) {
  return line.match(/^#{1,6}\s+(.+)$/)?.[1] ?? line.match(/^\\(?:sub)*section\*?\{([^}]+)\}/)?.[1] ?? (knownHeading.test(line) ? line : null);
}

function chunks(pages) {
  const entries = [];
  let section = '';
  for (const [index, pageText] of pages.entries()) {
    for (const segment of pageText.matchAll(/\S[^\n]*(?:\n(?![ \t]*\n)[^\n]*)*/g)) {
      const raw = segment[0].trim();
      const lines = raw.split('\n');
      const title = heading(lines[0].trim());
      if (title) section = title;
      for (let from = 0; from < raw.length; from += 1600) {
        const part = raw.slice(from, from + 1600).trim();
        if (part) entries.push({ page: index + 1, offset: segment.index + from, section, text: part });
      }
    }
  }
  return entries;
}

function plainPaper(bytes, extension) {
  const source = bytes.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const title = source.match(/^#\s+(.+)$/m)?.[1] ?? source.match(/^\\title\{([^}]+)\}/m)?.[1] ??
    source.match(/^\s*title\s*=\s*[{\"]([^}\"\n]+)/im)?.[1] ?? source.match(/^(?:TI|T1)\s+-\s+(.+)$/m)?.[1] ?? '';
  const author = source.match(/^\\author\{([^}]+)\}/m)?.[1] ?? source.match(/^\s*author\s*=\s*[{\"]([^}\"\n]+)/im)?.[1] ??
    source.match(/^AU\s+-\s+(.+)$/m)?.[1] ?? '';
  const year = ['.bib', '.ris'].includes(extension) ? Number(source.match(/^(?:\s*year\s*=\s*[{\"]?|PY\s+-\s+)(\d{4})/im)?.[1]) || null : null;
  return { title, author, year, pages: [source] };
}

async function pdfPaper(file) {
  const opts = { timeout: 30_000, maxBuffer: 12 * 1024 * 1024, windowsHide: true };
  const [content, meta] = await Promise.allSettled([
    exec('pdftotext', ['-enc', 'UTF-8', '-eol', 'unix', file, '-'], opts),
    exec('pdfinfo', ['-enc', 'UTF-8', file], opts),
  ]);
  if (content.status === 'rejected') {
    throw serviceError(content.reason.code === 'ENOENT' ? '导入 PDF 需要 PATH 中的 Poppler pdftotext' : 'PDF 文本提取失败，请检查文件是否有效或受密码保护',
      content.reason.code === 'ENOENT' ? 503 : 422, 'PDF_EXTRACTION_FAILED');
  }
  const pages = content.value.stdout.split('\f');
  if (pages.length > 1 && !pages.at(-1).trim()) pages.pop();
  const info = meta.status === 'fulfilled' ? meta.value.stdout : '';
  return {
    title: info.match(/^Title:[ \t]*(.+)$/m)?.[1]?.trim() ?? '', author: info.match(/^Author:[ \t]*(.+)$/m)?.[1]?.trim() ?? '', year: null, pages,
  };
}

function paperFrom(row) {
  if (!row) return null;
  return { id: row.id, file: row.file, title: knowledgeTitle(row.file, row.title), author: row.author, year: row.year,
    pageCount: row.page_count, importedAt: row.imported_at, source: row.file };
}

function evidenceFrom(row) {
  return row ? { page: row.page, offset: row.offset, section: row.section, chunkId: row.chunk_id, excerptEn: row.text, excerptZh: null } : {};
}

export function createKnowledge(dataDir, { embeddingModel = process.env.PAPERSTUDIO_EMBEDDING_MODEL } = {}) {
  const db = openStudioDb(dataDir);
  const embedding = createEmbeddingWorker(embeddingModel);
  const library = join(dataDir, 'library');
  const findPaper = db.prepare('SELECT * FROM knowledge_papers WHERE id = ?');
  const insertPaper = db.prepare('INSERT INTO knowledge_papers VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insertChunk = db.prepare('INSERT INTO knowledge_chunks (paper_id, page, offset, section, text) VALUES (?, ?, ?, ?, ?)');
  const addTerms = db.prepare('INSERT INTO knowledge_terms(rowid, title, author, section, text) VALUES (?, ?, ?, ?, ?)');
  const pageEvidence = db.prepare('SELECT id AS chunk_id, page, offset, section, text FROM knowledge_chunks WHERE paper_id = ? AND page = ? ORDER BY offset');
  const reviewEvidence = db.prepare(`SELECT id AS chunk_id, page, offset, section, text FROM knowledge_chunks
    WHERE paper_id = ? AND text <> '' ORDER BY page, offset LIMIT 1000`);
  const stored = new Map();
  let searchingHybrid = false;
  let modelVersion;

  async function importBytes(file, bytes, bundledText) {
    if (typeof file !== 'string' || !file.trim() || file.length > 1000) throw serviceError('无效的参考论文文件名');
    file = basename(file.replaceAll('\\', '/'));
    const ext = extname(file).toLowerCase();
    if (!fileTypes.has(ext)) throw serviceError('支持导入 PDF、Markdown、LaTeX、BibTeX、RIS 及文本文件');
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxInput) throw serviceError('导入文件必须小于 64 MiB 且包含内容');
    if (ext === '.pdf' && !bytes.subarray(0, 1024).includes('%PDF-')) throw serviceError('文件没有有效的 PDF 标识', 422, 'INVALID_PDF');
    const id = createHash('sha256').update(ext).update(bytes).digest('hex');
    const previous = findPaper.get(id);
    if (previous) return get(id);
    if (stored.has(id)) return stored.get(id);
    const pending = (async () => {
      const stem = join(library, id);
      const stage = join(library, `${randomUUID()}${ext}`);
      try {
        await mkdir(library, { recursive: true });
        await writeFile(stage, bytes, { flag: 'wx' });
        const paper = ext === '.pdf' ? (bundledText ?? await pdfPaper(stage)) : plainPaper(bytes, ext);
        const title = knowledgeTitle(file, paper.title).slice(0, 700);
        const author = paper.author.slice(0, 700);
        const indexed = chunks(paper.pages);
        if (indexed.length > 20_000) throw serviceError('参考论文文本超过索引限制', 422, 'INDEX_LIMIT');
        await rename(stage, `${stem}${ext}`);
        db.exec('BEGIN IMMEDIATE');
        try {
          insertPaper.run(id, file, title, author, paper.year, paper.pages.length, new Date().toISOString());
          for (const entry of indexed) {
            const { lastInsertRowid } = insertChunk.run(id, entry.page, entry.offset, entry.section, entry.text);
            addTerms.run(lastInsertRowid, title, author, entry.section, entry.text);
          }
          if (!indexed.length) {
            const { lastInsertRowid } = insertChunk.run(id, 1, 0, '', '');
            addTerms.run(lastInsertRowid, title, author, '', '');
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        return get(id);
      } finally {
        await unlink(stage).catch(() => {});
        stored.delete(id);
      }
    })();
    stored.set(id, pending);
    return pending;
  }

  async function importFile(file) {
    const info = await stat(file);
    if (!info.isFile() || info.size > maxInput) throw serviceError('只能导入 64 MiB 以内的单个文件');
    return importBytes(basename(file), await readFile(file));
  }

  function get(id, page = 1) {
    const row = findPaper.get(id);
    if (!row) return null;
    if (!Number.isInteger(page) || page < 1 || page > row.page_count) throw serviceError('参考论文页码超出范围');
    const entries = pageEvidence.all(id, page);
    const count = db.prepare('SELECT COUNT(*) AS count FROM knowledge_chunks WHERE paper_id = ? AND length(text) > 0').get(id).count;
    return { ...paperFrom(row), page, ...evidenceFrom(entries[0]), excerptEn: entries.map((entry) => entry.text).join('\n\n').slice(0, 4000),
      chunks: entries.map(evidenceFrom), indexedChunks: count, extractWarning: count ? null : '未提取到可检索文本，扫描件需要 OCR' };
  }

  function searchTerms(query) {
    if (typeof query !== 'string' || query.length > 5000) throw serviceError('检索词过长');
    const tokens = [...new Set(query.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 28);
    return tokens.map((token) => `"${token}"*`).join(' OR ');
  }

  function keywordMatches(terms, limit) {
    return db.prepare(`SELECT p.*, c.id AS chunk_id, c.page, c.offset, c.section, c.text
      FROM knowledge_terms JOIN knowledge_chunks c ON c.id = knowledge_terms.rowid
      JOIN knowledge_papers p ON p.id = c.paper_id
      WHERE knowledge_terms MATCH ? ORDER BY bm25(knowledge_terms, 4.0, 2.0, 1.0, 1.0) LIMIT ?`).all(terms, limit);
  }

  function resultLimit(limit) { return Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 40; }

  function uniquePapers(matches, limit) {
    const seen = new Set();
    return matches.filter((row) => !seen.has(row.id) && seen.add(row.id)).slice(0, limit).map((row) => ({ ...paperFrom(row), ...evidenceFrom(row) }));
  }

  function search(query = '', limit = 40) {
    const terms = searchTerms(query);
    limit = resultLimit(limit);
    if (!terms) {
      return db.prepare('SELECT * FROM knowledge_papers ORDER BY imported_at DESC LIMIT ?').all(limit).map((row) => ({ ...paperFrom(row), page: 1, ...evidenceFrom(pageEvidence.all(row.id, 1)[0]) }));
    }
    return uniquePapers(keywordMatches(terms, limit * 12), limit);
  }

  async function searchHybrid(query, limit = 40) {
    const terms = searchTerms(query);
    limit = resultLimit(limit);
    const totalChunks = db.prepare('SELECT COUNT(*) AS count FROM knowledge_chunks WHERE text <> \'\'').get().count;
    if (!terms || !totalChunks) return { results: search(query, limit), indexedChunks: 0, totalChunks };
    if (searchingHybrid) throw serviceError('语义检索正在运行，请等待当前请求', 429, 'EMBEDDING_BUSY');
    searchingHybrid = true;
    try {
      modelVersion ??= (await embedding.run([])).version;
      const pending = db.prepare(`SELECT c.id, c.text FROM (SELECT id, text FROM knowledge_chunks WHERE text <> '' ORDER BY id DESC LIMIT ?) AS c
        WHERE NOT EXISTS (SELECT 1 FROM knowledge_embeddings e WHERE model_version = ? AND chunk_id = c.id) LIMIT ?`).all(semanticScanLimit, modelVersion, embeddingsPerSearch);
      const batch = await embedding.run([query, ...pending.map(({ text }) => text)]);
      if (batch.version !== modelVersion) {
        modelVersion = batch.version;
        throw serviceError('本地模型版本发生变化，请重试语义检索', 409, 'EMBEDDING_MODEL_CHANGED');
      }
      const insert = db.prepare('INSERT OR REPLACE INTO knowledge_embeddings VALUES (?, ?, ?)');
      if (pending.length) {
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const [index, row] of pending.entries()) insert.run(modelVersion, row.id, batch.vectors[index + 1]);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      }
      const queryVector = batch.vectors[0];
      const indexed = db.prepare('SELECT chunk_id, vector FROM knowledge_embeddings WHERE model_version = ? ORDER BY chunk_id DESC LIMIT ?').all(modelVersion, semanticScanLimit);
      const similarities = indexed.filter(({ vector }) => vector.byteLength === queryVector.byteLength).map(({ chunk_id, vector }) => {
        const view = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
        let similarity = 0;
        for (let offset = 0; offset < view.length; offset += 4) similarity += view.readFloatLE(offset) * queryVector.readFloatLE(offset);
        return { chunk_id, similarity };
      }).filter(({ similarity }) => Number.isFinite(similarity) && similarity > 0).sort((a, b) => b.similarity - a.similarity);
      const lexicalRows = keywordMatches(terms, limit * 8);
      const scores = new Map(lexicalRows.map(({ chunk_id }, index) => [chunk_id, 1 / (60 + index)]));
      for (const [index, { chunk_id }] of similarities.slice(0, limit * 8).entries()) {
        scores.set(chunk_id, (scores.get(chunk_id) ?? 0) + 1 / (60 + index));
      }
      const chunkDetails = db.prepare(`SELECT p.*, c.id AS chunk_id, c.page, c.offset, c.section, c.text FROM knowledge_chunks c
        JOIN knowledge_papers p ON p.id = c.paper_id WHERE c.id = ?`);
      const matches = [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => chunkDetails.get(id)).filter(Boolean);
      return { results: uniquePapers(matches, limit), indexedChunks: indexed.length, totalChunks };
    } finally {
      searchingHybrid = false;
    }
  }

  function reference(id, page = 1, chunkId) {
    const row = findPaper.get(id);
    if (!row) return null;
    const entries = pageEvidence.all(id, page);
    const exact = chunkId == null ? entries[0] : entries.find((entry) => entry.chunk_id === chunkId);
    return exact ? { ...paperFrom(row), ...evidenceFrom(exact) } : null;
  }

  function reviewPassages(id) {
    return reviewEvidence.all(id).map(evidenceFrom);
  }

  async function reviewPageLayout(id, page) {
    const row = findPaper.get(id);
    if (!row || extname(row.file).toLowerCase() !== '.pdf' || !Number.isInteger(page) || page < 1 || page > row.page_count) return '';
    try {
      const {stdout} = await exec('pdftotext', ['-f', String(page), '-l', String(page), '-layout', '-enc', 'UTF-8', document(id), '-'],
        {timeout: 8000, maxBuffer: 1024 * 1024, windowsHide: true});
      return stdout;
    } catch {
      return '';
    }
  }

  function filePath(id) {
    const row = findPaper.get(id);
    return row ? join(library, `${row.id}${extname(row.file).toLowerCase()}`) : null;
  }

  function document(id) {
    const file = filePath(id);
    if (!file || extname(file) !== '.pdf') throw serviceError('找不到参考论文 PDF', 404, 'PAPER_PDF_NOT_FOUND');
    return file;
  }

  return { importBytes, importFile, search, searchHybrid, embeddingStatus: () => ({ configured: embedding.configured }), get, reference, reviewPassages, reviewPageLayout, document, close() {
    embedding.close();
    db.close();
  } };
}
