import { openStudioDb, serviceError } from './studio-db.mjs';

const textFields = {
  researchDirection: 200, researchQuestion: 4000, motivation: 4000, methodName: 200, targetVenue: 200, writingPreferences: 8000,
};
const listFields = ['contributions', 'modules', 'datasets', 'baselines', 'results'];
const lockKinds = new Set(['number', 'formula', 'phrase', 'dataset', 'result']);

function string(value, label, length, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.includes('\0') || value.length > length || (required && !value.trim())) {
    throw serviceError(`${label}必须为 ${length} 字以内的文本`, 400, 'INVALID_PROFILE');
  }
  return value.trim();
}

function list(input, label, length, normalize) {
  if (input == null) return [];
  if (!Array.isArray(input) || input.length > length) throw serviceError(`${label}最多包含 ${length} 项`, 400, 'INVALID_PROFILE');
  return input.map(normalize);
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw serviceError(`${label}格式无效`, 400, 'INVALID_PROFILE');
  return value;
}

function fact(value) {
  const { text, source } = typeof value === 'string' ? { text: value } : object(value, '事实');
  return { text: string(text, '事实', 1600, true), source: string(source, '来源', 500) };
}

function lock(value) {
  const { kind, value: raw, note } = object(value, '保护项');
  if (!lockKinds.has(kind)) throw serviceError('保护项类型无效', 400, 'INVALID_PROFILE');
  const token = string(raw, '受保护内容', 1200, true);
  if (kind === 'number' && !/\p{N}/u.test(token)) throw serviceError('数值保护项需要包含数字', 400, 'INVALID_PROFILE');
  return { kind, value: token, note: string(note, '保护说明', 500) };
}

function symbols(value) {
  const { symbol, meaning } = object(value, '符号');
  return { symbol: string(symbol, '符号', 200, true), meaning: string(meaning, '符号定义', 800, true) };
}

function normalize(data, current = {}) {
  return {
    ...Object.fromEntries(Object.entries(textFields).map(([key, length]) => [key, string(Object.hasOwn(data, key) ? data[key] : current[key], key, length)])),
    ...Object.fromEntries(listFields.map((key) => [key, list(Object.hasOwn(data, key) ? data[key] : current[key], key, 50, (entry) => string(entry, key, 1200, true))])),
    symbols: list(Object.hasOwn(data, 'symbols') ? data.symbols : current.symbols, '符号定义', 50, symbols),
    confirmedFacts: list(Object.hasOwn(data, 'confirmedFacts') ? data.confirmedFacts : current.confirmedFacts, '已确认事实', 50, fact),
    inferredFacts: list(Object.hasOwn(data, 'inferredFacts') ? data.inferredFacts : current.inferredFacts, '待确认推断', 50, fact),
    protectedContent: list(Object.hasOwn(data, 'protectedContent') ? data.protectedContent : current.protectedContent, '保护项', 75, lock),
  };
}

function occurrences(haystack, needle, kind) {
  if (!haystack.includes(needle)) return 0;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (kind === 'number') {
    const before = /^[+−-]?\d/.test(needle) ? '(?<![\\d.,+−-])' : '';
    const after = /\d$/.test(needle) ? '(?!\\d|[.,]\\d)' : '';
    return [...haystack.matchAll(new RegExp(`${before}${escaped}${after}`, 'g'))].length;
  }
  if (kind === 'phrase' || kind === 'dataset') {
    const before = /^\w/.test(needle) ? '\\b' : '';
    const after = /\w$/.test(needle) ? '\\b' : '';
    return [...haystack.matchAll(new RegExp(`${before}${escaped}${after}`, 'g'))].length;
  }
  return haystack.split(needle).length - 1;
}

export function createProfiles(dataDir) {
  const db = openStudioDb(dataDir);
  const find = db.prepare('SELECT revision, edited_at, metadata FROM paper_profiles WHERE project_id = ?');
  const save = db.prepare('INSERT OR REPLACE INTO paper_profiles VALUES (?, ?, ?, ?)');

  function get(projectId) {
    const id = string(projectId, '项目 ID', 120, true);
    const row = find.get(id);
    const data = row ? normalize(JSON.parse(row.metadata)) : normalize({});
    return { projectId: id, revision: row?.revision ?? 0, updatedAt: row?.edited_at ?? null, ...data };
  }

  function put(projectId, input) {
    const values = object(input, 'Paper Profile');
    if (values.expectedRevision != null && (!Number.isSafeInteger(values.expectedRevision) || values.expectedRevision < 0)) {
      throw serviceError('Paper Profile 版本无效', 400, 'INVALID_PROFILE');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const { projectId: id, revision, updatedAt, ...current } = get(projectId);
      if (values.expectedRevision != null && values.expectedRevision !== revision) {
        throw Object.assign(serviceError('Paper Profile 已在另一个窗口更新，请重新加载', 409, 'PROFILE_CONFLICT'), {
          details: { expectedRevision: values.expectedRevision, actualRevision: revision },
        });
      }
      const next = normalize(values, current);
      const serialized = JSON.stringify(next);
      if (serialized.length > 50_000) throw serviceError('Paper Profile 超出 5 万字符限制', 400, 'INVALID_PROFILE');
      const changed = serialized !== JSON.stringify(current);
      const editedAt = changed ? new Date().toISOString() : updatedAt;
      if (changed) save.run(id, revision + 1, editedAt, serialized);
      db.exec('COMMIT');
      return { projectId: id, revision: revision + Number(changed), updatedAt: editedAt, ...next };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function context(projectId) {
    const { confirmedFacts, writingPreferences, protectedContent } = get(projectId);
    return { confirmedFacts, writingPreferences, protectedContent };
  }

  function protectionWarnings(projectId, original, replacement) {
    if (typeof original !== 'string' || typeof replacement !== 'string') return [];
    const { protectedContent } = context(projectId);
    const before = original.replace(/\r\n/g, '\n');
    const after = replacement.replace(/\r\n/g, '\n');
    return [...new Set(protectedContent.filter(({ value, kind }) => {
      const literal = value.replace(/\r\n/g, '\n');
      return occurrences(before, literal, kind) > occurrences(after, literal, kind);
    }).map(({ value }) => `Paper Profile 保护内容发生变化：${value}`))];
  }

  return { get, put, context, protectionWarnings, close: () => db.close() };
}
