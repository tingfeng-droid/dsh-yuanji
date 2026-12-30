// 旁路索引库（schema 33，contentless_delete FTS5）：自己的文件/application_id/schema，绝不碰官方 sessions.sqlite。
// B3：入库即打码（cleanForIndex = normalizeForRedact → redactDeep）。B1：标题 NULL 原样入库。
// schema 33 关键契约：
// - docs_fts 为 contentless_delete（content='', contentless_delete=1, unicode61），token_text 只进 FTS 不落 docs 列；
// - 更新/删除会话先按 rowid 对 docs_fts 做批量 DELETE FROM docs_fts WHERE rowid IN (...)，再动 docs，同事务提交，零幽灵残留；
// - docs 只存 (rowid, session_id, seq, type, time, raw_text) + idx_docs_session(session_id, seq)，省一半体积与全量重建内存；
// - 指纹分 stat_key(size:mtimeMs) 与 fingerprint(内容 sha256)，支持 mtime 触碰只更新 stat_key 不动 docs；
// - 增量 appendSession 仅插入新事件对应 docs + FTS，前缀哈希 prefix_hash 校验不符时由 sync 回退全量 replaceSession。

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeText, foldWidth, stripZeroWidth, sanitizeSurrogates, normalizeForRedact, normalizeSubTerm, isCaseSensitiveSubTerm } from './tokenize.js';
import { redactDeep } from './privacy.js';
import { effectiveDelegationDepth } from './session-gate.js';

const APP_ID = 0x52434c4c; // 'RCLL'
const SCHEMA_VERSION = 33;
const IN_CHUNK = 400;

/** 入库文本处理：防 null → 折半角/去零宽/净化（normalizeForRedact）→ 迭代凭据打码。 */
export function cleanForIndex(text) {
  if (text == null) return '';
  return redactDeep(normalizeForRedact(text)).text;
}

function normCwdSqlExpr() {
  return "rtrim(lower(COALESCE(cwd, '')), '/\\')";
}

function toMsOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

function cleanDocs(docs) {
  const out = [];
  for (const doc of docs ?? []) {
    if (doc.seq === -1) continue; // 标题文档由 title 字段统一维护，避免重复 seq=-1
    const clean = cleanForIndex(doc.text);
    if (!clean) continue;
    out.push({ seq: doc.seq ?? 0, type: doc.type ?? '', time: doc.time ?? 0, clean, token: normalizeText(clean) });
  }
  return out;
}

export class RecallStore {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    try {
      // 先做只读 guard（不写 journal_mode，避免在陌生外库上产生 WAL/SHM 或改动文件字节），通过后再设 WAL。
      this.#guard();
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      this.#migrate();
    } catch (err) {
      // 构造失败（如外来 application_id 拒开、文件非 SQLite）必须立刻释放句柄，否则 Windows 下文件锁残留。
      try { this.db.close(); } catch {}
      throw err;
    }
  }

  #guard() {
    const app = this.db.prepare('PRAGMA application_id').get().application_id;
    const ver = this.db.prepare('PRAGMA user_version').get().user_version;
    if (app !== 0 && app !== APP_ID) {
      throw new Error(`foreign database (application_id=${app}), refuse to open: ${this.dbPath}`);
    }
    if ((app === APP_ID && ver !== SCHEMA_VERSION) || (app === 0 && ver !== 0 && ver !== SCHEMA_VERSION)) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS docs_ai; DROP TRIGGER IF EXISTS docs_ad; DROP TRIGGER IF EXISTS docs_au;
        DROP TABLE IF EXISTS docs_fts; DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS meta;
      `);
    }
    this.db.exec(`PRAGMA application_id = ${APP_ID}; PRAGMA user_version = ${SCHEMA_VERSION};`);
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions(
        session_id TEXT PRIMARY KEY,
        cwd TEXT, created_at INTEGER, parent_session TEXT,
        delegation_depth INTEGER, title TEXT,
        fingerprint TEXT, stat_key TEXT, prefix_hash TEXT,
        event_count INTEGER, doc_count INTEGER,
        indexed_at INTEGER, partial INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS docs(
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL, seq INTEGER, type TEXT, time INTEGER,
        raw_text TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_docs_session ON docs(session_id, seq);
      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
        token_text, content='', contentless_delete=1, tokenize='unicode61'
      );
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    `);
    this._stmts = {
      selDocRowids: this.db.prepare('SELECT rowid FROM docs WHERE session_id = ?'),
      delFtsByRowid: this.db.prepare('DELETE FROM docs_fts WHERE rowid = ?'),
      delDocs: this.db.prepare('DELETE FROM docs WHERE session_id = ?'),
      insDoc: this.db.prepare('INSERT INTO docs(session_id, seq, type, time, raw_text) VALUES(?,?,?,?,?)'),
      insFts: this.db.prepare('INSERT INTO docs_fts(rowid, token_text) VALUES(?, ?)'),
      selTitleDoc: this.db.prepare("SELECT rowid, raw_text FROM docs WHERE session_id = ? AND seq = -1 LIMIT 1"),
      updTitleDoc: this.db.prepare('UPDATE docs SET raw_text = ?, time = ? WHERE rowid = ?'),
      delDocByRowid: this.db.prepare('DELETE FROM docs WHERE rowid = ?'),
      cntDocs: this.db.prepare('SELECT count(*) AS c FROM docs WHERE session_id = ?'),
      upsertSession: this.db.prepare(`
        INSERT INTO sessions(session_id, cwd, created_at, parent_session, delegation_depth, title,
                             fingerprint, stat_key, prefix_hash, event_count, doc_count, indexed_at, partial)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET
          cwd=excluded.cwd, created_at=excluded.created_at, parent_session=excluded.parent_session,
          delegation_depth=excluded.delegation_depth, title=excluded.title, fingerprint=excluded.fingerprint,
          stat_key=excluded.stat_key, prefix_hash=excluded.prefix_hash,
          event_count=excluded.event_count, doc_count=excluded.doc_count, indexed_at=excluded.indexed_at,
          partial=excluded.partial
      `),
      updStatKey: this.db.prepare('UPDATE sessions SET stat_key = ?, fingerprint = COALESCE(?, fingerprint) WHERE session_id = ?'),
      updSessionMeta: this.db.prepare(`
        UPDATE sessions SET cwd = ?, created_at = ?, parent_session = ?, delegation_depth = ?, title = ?,
          fingerprint = COALESCE(?, fingerprint), stat_key = COALESCE(?, stat_key), partial = ? WHERE session_id = ?
      `),
      delSession: this.db.prepare('DELETE FROM sessions WHERE session_id = ?'),
      bumpDelegation: this.db.prepare('UPDATE sessions SET delegation_depth = MAX(COALESCE(delegation_depth,0), 1) WHERE session_id = ?'),
      fingerprints: this.db.prepare('SELECT session_id, fingerprint FROM sessions'),
      sessionSyncMeta: this.db.prepare(`
        SELECT session_id, fingerprint, stat_key, event_count, doc_count, prefix_hash, partial, title, delegation_depth, parent_session, cwd, created_at
        FROM sessions
      `),
      ftsGroups: this.db.prepare(`
        WITH m AS MATERIALIZED (
          SELECT d.session_id AS session_id, bm25(docs_fts) AS score, d.time AS time
          FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid WHERE docs_fts MATCH ?
        )
        SELECT session_id, min(score) AS best, max(time) AS latest, count(*) AS cnt
        FROM m GROUP BY session_id
      `),
      ftsSessions: this.db.prepare(`
        SELECT DISTINCT d.session_id AS session_id
        FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid WHERE docs_fts MATCH ?
      `),
      counts: this.db.prepare('SELECT (SELECT count(*) FROM sessions) AS sessions, (SELECT count(*) FROM docs) AS docs'),
      setMeta: this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
    };
    this._delFtsInCache = new Map();
  }

  #delFtsStmt(n) {
    let st = this._delFtsInCache.get(n);
    if (!st) {
      st = this.db.prepare(`DELETE FROM docs_fts WHERE rowid IN (${Array.from({ length: n }, () => '?').join(',')})`);
      this._delFtsInCache.set(n, st);
    }
    return st;
  }

  #insertDocsRows(sessionId, cleanList) {
    const s = this._stmts;
    for (const d of cleanList) {
      const r = s.insDoc.run(sessionId, d.seq, d.type, d.time, d.clean);
      const rowid = Number(r.lastInsertRowid);
      s.insFts.run(rowid, d.token);
    }
  }

  #deleteSessionFtsAndDocs(sessionId) {
    const s = this._stmts;
    const rowids = s.selDocRowids.all(sessionId).map((r) => r.rowid);
    // 批量删除 docs_fts：不逐行事务外执行，统一在调用方 BEGIN 事务内分块 IN (?,...)
    for (let i = 0; i < rowids.length; i += IN_CHUNK) {
      const chunk = rowids.slice(i, i + IN_CHUNK);
      this.#delFtsStmt(chunk.length).run(...chunk);
    }
    s.delDocs.run(sessionId);
  }

  #syncTitleDoc(sessionId, titleClean, time) {
    const s = this._stmts;
    const existing = s.selTitleDoc.get(sessionId);
    if (titleClean) {
      if (existing) {
        if (existing.raw_text !== titleClean) {
          s.updTitleDoc.run(titleClean, time ?? 0, existing.rowid);
          s.delFtsByRowid.run(existing.rowid);
          s.insFts.run(existing.rowid, normalizeText(titleClean));
        }
      } else {
        const r = s.insDoc.run(sessionId, -1, 'session/title', time ?? 0, titleClean);
        s.insFts.run(Number(r.lastInsertRowid), normalizeText(titleClean));
      }
    } else if (existing) {
      s.delFtsByRowid.run(existing.rowid);
      s.delDocByRowid.run(existing.rowid);
    }
  }

  #depth(meta) {
    return meta.origin !== undefined
      ? effectiveDelegationDepth({ origin: meta.origin, delegationDepth: meta.delegationDepth })
      : (Number(meta.delegationDepth ?? 0) || 0);
  }

  #sessionValues(meta, docCount) {
    const title = meta.title == null ? null : cleanForIndex(meta.title);
    return [
      meta.sessionId, meta.cwd ?? '', meta.createdAt ?? 0, meta.parentSession ?? '',
      this.#depth(meta), title, meta.fingerprint ?? '', meta.statKey ?? null, meta.prefixHash ?? null,
      meta.eventCount ?? 0, docCount, Date.now(), meta.partial ? 1 : 0,
    ];
  }

  replaceSession(meta, docs) {
    const s = this._stmts;
    const cleanList = cleanDocs(docs);
    const titleClean = meta.title == null ? null : cleanForIndex(meta.title);
    const titleDoc = titleClean ? { seq: -1, type: 'session/title', time: meta.createdAt ?? 0, clean: titleClean, token: normalizeText(titleClean) } : null;
    this.db.exec('BEGIN');
    try {
      this.#deleteSessionFtsAndDocs(meta.sessionId);
      this.#insertDocsRows(meta.sessionId, cleanList);
      if (titleDoc) this.#insertDocsRows(meta.sessionId, [titleDoc]);
      const docCount = Number(s.cntDocs.get(meta.sessionId).c);
      s.upsertSession.run(...this.#sessionValues(meta, docCount));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** 增量追加：仅插入新事件 docs + FTS；标题文档变化时只更新那一行（同 rowid 重建 FTS 项）。 */
  appendSession(meta, newDocs) {
    const s = this._stmts;
    const cleanList = cleanDocs(newDocs);
    this.db.exec('BEGIN');
    try {
      this.#insertDocsRows(meta.sessionId, cleanList);
      this.#syncTitleDoc(meta.sessionId, meta.title == null ? null : cleanForIndex(meta.title), meta.createdAt ?? 0);
      const docCount = Number(s.cntDocs.get(meta.sessionId).c);
      s.upsertSession.run(...this.#sessionValues(meta, docCount));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** 纯 mtime 触碰：内容 sha256 未变时只更新 stat_key，绝不重写 docs/FTS。 */
  updateSessionStatKey(sessionId, statKey, fingerprint) {
    this._stmts.updStatKey.run(statKey ?? null, fingerprint ?? null, sessionId);
  }

  /** 事件数与前缀未变但标题或头元数据变化：只改 sessions 行与标题 doc，不重写正文 docs。 */
  updateSessionMeta(meta) {
    const s = this._stmts;
    const titleClean = meta.title == null ? null : cleanForIndex(meta.title);
    this.db.exec('BEGIN');
    try {
      this.#syncTitleDoc(meta.sessionId, titleClean, meta.createdAt ?? 0);
      s.updSessionMeta.run(
        meta.cwd ?? '', meta.createdAt ?? 0, meta.parentSession ?? '', this.#depth(meta), titleClean,
        meta.fingerprint ?? null, meta.statKey ?? null, meta.partial ? 1 : 0, meta.sessionId,
      );
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  removeSession(sessionId) {
    this.db.exec('BEGIN');
    try {
      this.#deleteSessionFtsAndDocs(sessionId);
      this._stmts.delSession.run(sessionId);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  backfillOriginGate(headers) {
    const ids = [];
    for (const h of headers ?? []) {
      const obj = h?.header ?? h;
      if (obj && obj.origin === 'subagent' && obj.id != null) ids.push(String(obj.id));
    }
    let updated = 0;
    this.db.exec('BEGIN');
    try {
      for (const id of ids) {
        const r = this._stmts.bumpDelegation.run(id);
        updated += Number(r.changes ?? 0);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return { candidates: ids.length, updated };
  }

  fingerprints() {
    const map = new Map();
    for (const row of this._stmts.fingerprints.all()) map.set(row.session_id, row.fingerprint);
    return map;
  }

  /** 同步元数据一次性读取（避免 sync 内 N+1 查询）：Map<session_id, row> */
  sessionSyncMeta() {
    const map = new Map();
    for (const row of this._stmts.sessionSyncMeta.all()) map.set(row.session_id, row);
    return map;
  }

  ftsAll(matchExpr) {
    return this.db.prepare(`
      SELECT d.session_id, d.seq, d.type, d.time, bm25(docs_fts) AS score
      FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid WHERE docs_fts MATCH ?
    `).all(matchExpr);
  }

  ftsGroups(matchExpr) {
    return this._stmts.ftsGroups.all(matchExpr);
  }

  ftsSessions(matchExpr) {
    return this._stmts.ftsSessions.all(matchExpr).map((r) => r.session_id);
  }

  #normTerm(t) {
    return normalizeSubTerm(t);
  }

  #subCond(t, col) {
    return (isCaseSensitiveSubTerm(t) || !/[A-Za-z0-9]/u.test(t)) ? `instr(${col}, ?) > 0` : `instr(lower(${col}), ?) > 0`;
  }

  substringSessions(term) {
    const t = this.#normTerm(term);
    if (!t) return [];
    return this.db.prepare(`SELECT DISTINCT session_id FROM docs WHERE ${this.#subCond(t, 'raw_text')}`).all(t).map((r) => r.session_id);
  }

  substringGroups(term, sessionIds) {
    const t = this.#normTerm(term);
    if (!t) return [];
    const where = this.#subCond(t, 'raw_text');
    if (sessionIds) {
      if (!sessionIds.length) return [];
      return this.db.prepare(`
        SELECT session_id, max(time) AS latest, count(*) AS cnt FROM docs
        WHERE ${where} AND session_id IN (SELECT value FROM json_each(?)) GROUP BY session_id
      `).all(t, JSON.stringify(sessionIds));
    }
    return this.db.prepare(`SELECT session_id, max(time) AS latest, count(*) AS cnt FROM docs WHERE ${where} GROUP BY session_id`).all(t);
  }

  substringAllMulti(terms, op = 'AND', sessionIds) {
    const clean = terms.map((t) => this.#normTerm(t)).filter(Boolean);
    if (!clean.length) return [];
    const cond = clean.map((t) => this.#subCond(t, 'raw_text')).join(op === 'OR' ? ' OR ' : ' AND ');
    if (sessionIds) {
      if (!sessionIds.length) return [];
      return this.db.prepare(`
        SELECT session_id, seq, type, time, 0.0 AS score FROM docs
        WHERE (${cond}) AND session_id IN (SELECT value FROM json_each(?))
      `).all(...clean, JSON.stringify(sessionIds));
    }
    return this.db.prepare(`SELECT session_id, seq, type, time, 0.0 AS score FROM docs WHERE ${cond}`).all(...clean);
  }

  #docFilter(filter = {}, alias = 'd') {
    let sql = '';
    const params = [];
    const types = filter.types ?? (filter.type ? [filter.type] : undefined);
    if (types?.length) {
      sql += ` AND ${alias}.type IN (${types.map(() => '?').join(',')})`;
      params.push(...types);
    }
    if (filter.timeFrom != null) { sql += ` AND ${alias}.time >= ?`; params.push(filter.timeFrom); }
    if (filter.timeTo != null) { sql += ` AND ${alias}.time <= ?`; params.push(filter.timeTo); }
    return { sql, params };
  }

  querySessions(filter = {}) {
    if (Array.isArray(filter.sessionIds) && filter.sessionIds.length === 0) return [];
    const where = [];
    const params = [];
    if (filter.includeSubagents !== true) where.push('COALESCE(delegation_depth, 0) <= 0');
    if (filter.cwd != null && filter.cwd !== '') {
      const nc = String(filter.cwd).replace(/[\\/]+$/u, '').toLowerCase();
      where.push(`${normCwdSqlExpr()} = ?`);
      params.push(nc);
    }
    const ex = new Set();
    if (Array.isArray(filter.excludeSessionIds)) for (const id of filter.excludeSessionIds) if (id != null) ex.add(String(id));
    if (filter.excludeSession != null) {
      if (Array.isArray(filter.excludeSession)) for (const id of filter.excludeSession) ex.add(String(id));
      else ex.add(String(filter.excludeSession));
    }
    if (ex.size) {
      where.push('session_id NOT IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify([...ex]));
    }
    const dFrom = toMsOrNull(filter.dateFrom);
    const dTo = toMsOrNull(filter.dateTo);
    if (dFrom != null) { where.push('COALESCE(created_at, 0) >= ?'); params.push(dFrom); }
    if (dTo != null) { where.push('COALESCE(created_at, 0) <= ?'); params.push(dTo); }
    if (filter.sessionIds) {
      where.push('session_id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(filter.sessionIds));
    }
    if (filter.excludeActive === true) {
      const cutoff = filter.activeSinceMs != null ? Number(filter.activeSinceMs) : (Date.now() - (Number(filter.activeWindowMinutes) || 20) * 60000);
      where.push(`COALESCE((SELECT max(d.time) FROM docs d WHERE d.session_id = sessions.session_id), sessions.created_at, 0) < ?`);
      params.push(cutoff);
      const rootId = filter.activeRootId ? String(filter.activeRootId) : null;
      if (rootId) {
        const relRows = this.db.prepare(`
          WITH RECURSIVE anc(id) AS (
            SELECT parent_session FROM sessions WHERE session_id = ? AND COALESCE(parent_session, '') <> ''
            UNION
            SELECT s.parent_session FROM sessions s JOIN anc a ON s.session_id = a.id WHERE COALESCE(s.parent_session, '') <> ''
          ), desc_chain(id) AS (
            SELECT ? UNION SELECT s.session_id FROM sessions s JOIN desc_chain d ON s.parent_session = d.id
          )
          SELECT id FROM anc WHERE id IS NOT NULL AND id <> ''
          UNION
          SELECT id FROM desc_chain
        `).all(rootId, rootId).map((r) => r.id);
        if (relRows.length) {
          where.push('session_id NOT IN (SELECT value FROM json_each(?))');
          params.push(JSON.stringify([...new Set(relRows)]));
        }
      }
    }
    const sql = `
      SELECT session_id, cwd, created_at, parent_session, delegation_depth, title, fingerprint, stat_key,
             prefix_hash, event_count, doc_count, indexed_at, partial
      FROM sessions
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY session_id ASC
    `;
    return this.db.prepare(sql).all(...params);
  }

  ftsSessionDocs(matchExpr, sessionId, limit = 3, filter = {}) {
    const f = this.#docFilter(filter);
    return this.db.prepare(`
      SELECT d.session_id, d.seq, d.type, d.time, d.raw_text, bm25(docs_fts) AS score
      FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid
      WHERE docs_fts MATCH ? AND d.session_id = ?${f.sql} ORDER BY score, seq LIMIT ?
    `).all(matchExpr, sessionId, ...f.params, limit);
  }

  substringSessionDocsAny(terms, sessionId, limit = 3, filter = {}) {
    const f = this.#docFilter(filter);
    const clean = terms.map((t) => this.#normTerm(t)).filter(Boolean);
    if (!clean.length) return [];
    const cond = clean.map((t) => this.#subCond(t, 'd.raw_text')).join(' OR ');
    return this.db.prepare(`
      SELECT session_id, seq, type, time, raw_text, 0.0 AS score
      FROM docs WHERE (${cond}) AND session_id = ?${f.sql} ORDER BY time DESC, seq DESC LIMIT ?
    `).all(...clean, sessionId, ...f.params, limit);
  }

  ftsSessionDocsBatch(matchExpr, sessionIds, perSession = 3, filter = {}) {
    if (!sessionIds.length || !matchExpr) return [];
    const f = this.#docFilter(filter);
    const ph = sessionIds.map(() => '?').join(',');
    return this.db.prepare(`
      WITH m AS MATERIALIZED (
        SELECT d.session_id AS session_id, d.rowid AS rid, d.seq AS seq, bm25(docs_fts) AS score
        FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid
        WHERE docs_fts MATCH ? AND d.session_id IN (${ph})${f.sql}
      ), r AS (
        SELECT m.*, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY score, seq) AS rn FROM m
      )
      SELECT d.session_id AS session_id, d.seq AS seq, d.type AS type, d.time AS time, d.raw_text AS raw_text, r.score AS score
      FROM r JOIN docs d ON d.rowid = r.rid WHERE r.rn <= ? ORDER BY d.session_id, r.rn
    `).all(matchExpr, ...sessionIds, ...f.params, perSession);
  }

  substringSessionDocsBatch(terms, sessionIds, perSession = 3, filter = {}) {
    const clean = terms.map((t) => this.#normTerm(t)).filter(Boolean);
    if (!clean.length || !sessionIds.length) return [];
    const f = this.#docFilter(filter);
    const exprFor = (t) => this.#subCond(t, 'd.raw_text');
    const cond = clean.map(exprFor).join(' OR ');
    const caseSum = clean.map((t) => `(CASE WHEN ${exprFor(t)} THEN 1 ELSE 0 END)`).join(' + ');
    const ph = sessionIds.map(() => '?').join(',');
    return this.db.prepare(`
      WITH m AS MATERIALIZED (
        SELECT d.session_id AS session_id, d.rowid AS rid, d.seq AS seq, d.time AS time,
               ${caseSum} AS kw_hits
        FROM docs d
        WHERE (${cond}) AND d.session_id IN (${ph})${f.sql}
      ), r AS (
        SELECT m.*, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY kw_hits DESC, time DESC, seq DESC) AS rn FROM m
      )
      SELECT d.session_id AS session_id, d.seq AS seq, d.type AS type, d.time AS time, d.raw_text AS raw_text, 0.0 AS score, r.kw_hits AS kwHits
      FROM r JOIN docs d ON d.rowid = r.rid WHERE r.rn <= ? ORDER BY d.session_id, r.rn
    `).all(...clean, ...clean, ...sessionIds, ...f.params, perSession);
  }

  /** 语义向量侧车按 (session_id, seq) 批量回查当前库内真实文档（用于缓存校验与侧车候选映射）。 */
  getDocsByKeys(pairs) {
    if (!Array.isArray(pairs) || !pairs.length) return [];
    const seen = new Set();
    const uniq = [];
    for (const p of pairs) {
      const sid = Array.isArray(p) ? p[0] : p?.session_id;
      const sq = Array.isArray(p) ? p[1] : p?.seq;
      if (sid == null || sq == null || Number.isNaN(Number(sq))) continue;
      const k = JSON.stringify({ s: String(sid), q: Number(sq) });
      if (!seen.has(k)) { seen.add(k); uniq.push(JSON.parse(k)); }
    }
    return this.db.prepare(`
      SELECT d.session_id, d.seq, d.type, d.time, d.raw_text
      FROM json_each(?) j
      CROSS JOIN docs d ON d.session_id = json_extract(j.value, '$.s') AND d.seq = json_extract(j.value, '$.q')
    `).all(JSON.stringify(uniq));
  }

  /** 供语义 autoIndex 侧车预建按主键 rowid 有界分页取样（显式列名、无 SELECT *）。 */
  listDocsPage(opts = {}) {
    const limit = Math.min(Math.max(1, Math.floor(Number(opts.limit) || 200)), 2000);
    const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
    return this.db.prepare('SELECT session_id, seq, type, time, raw_text FROM docs WHERE seq <> -1 ORDER BY rowid DESC LIMIT ? OFFSET ?').all(limit, offset);
  }

  counts() {
    return this._stmts.counts.get();
  }

  setMeta(key, value) {
    this._stmts.setMeta.run(key, String(value));
  }

  setMetas(obj) {
    this.db.exec('BEGIN');
    try {
      for (const [k, v] of Object.entries(obj ?? {})) this._stmts.setMeta.run(k, String(v));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  getMeta(key) {
    return this._stmts.getMeta.get(key)?.value;
  }

  close() {
    if (!this.db) return;
    try { this.db.close(); } catch {}
  }
}
