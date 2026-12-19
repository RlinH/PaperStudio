CREATE TABLE IF NOT EXISTS provider_configs (
  id TEXT PRIMARY KEY,
  config TEXT NOT NULL,
  encrypted_key TEXT
);

CREATE TABLE IF NOT EXISTS project_library_folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  folded_name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS project_library_entries (
  project_id TEXT PRIMARY KEY,
  folder_id TEXT REFERENCES project_library_folders(id),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
);

CREATE TABLE IF NOT EXISTS translations (
  cache_key TEXT PRIMARY KEY,
  result TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS translation_glossaries (
  project_id TEXT PRIMARY KEY,
  entries TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_profiles (
  project_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  edited_at TEXT NOT NULL,
  metadata TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rewrite_jobs (
  id TEXT PRIMARY KEY,
  input TEXT NOT NULL,
  state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_reviews (
  project_id TEXT PRIMARY KEY,
  result TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_review_versions (
  sequence INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  result TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS paper_review_versions_project
ON paper_review_versions (project_id, sequence DESC);

CREATE TABLE IF NOT EXISTS review_jobs (
  sequence INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS review_peer_libraries (
  project_id TEXT PRIMARY KEY,
  peers TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rewrite_candidates (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  result TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS rewrite_candidates_project
ON rewrite_candidates (project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS deleted_candidates (
  id TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS knowledge_papers (
  id TEXT PRIMARY KEY,
  file TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  year INTEGER,
  page_count INTEGER NOT NULL,
  imported_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id INTEGER PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES knowledge_papers(id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  offset INTEGER NOT NULL,
  section TEXT NOT NULL,
  text TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS knowledge_chunks_by_page ON knowledge_chunks (paper_id, page, offset);

CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_terms USING fts5(
  title, author, section, text, tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS knowledge_embeddings (
  model_version TEXT NOT NULL,
  chunk_id INTEGER NOT NULL REFERENCES knowledge_chunks(id) ON DELETE CASCADE,
  vector BLOB NOT NULL,
  PRIMARY KEY (model_version, chunk_id)
);
