// 旁路索引库（schema 32；M2 升 33 contentless_delete）：自己的文件/application_id/schema，绝不碰官方 sessions.sqlite。
// B3：入库即打码（cleanForIndex = normalizeForRedact → redactDeep）。B1：标题 NULL 原样入库。
// 本阶段（M1）新增：参数化会话过滤下推 querySessions、子串按文档命中关键词数 kwHits 排序、
// 子代理存量 origin 门禁一次性补正 backfillOriginGate；全表 SELECT * 不再用于 search/list 热路径。

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeText, foldWidth, stripZeroWidth, sanitizeSurrogates, normalizeForRedact } from './tokenize.js';
import { redact, redactDeep } from './privacy.js';
import { effectiveDelegationDepth } from './session-gate.js';

const APP_ID = 0x52434c4c; // 'RCLL'
const SCHEMA_VERSION = 32;

/** 入库文本处理：防 null → 折半角/去零宽/净化（normalizeForRedact）→ 迭代凭据打码。 */
export function cleanForIndex(text) {
  if (text == null) return '';
  return redactDeep(normalizeForRedact(text)).text;
}

function normCwdSqlExpr() {
  // 与 JS String(cwd).replace(/[\\/]+$/u, '').toLowerCase() 完全同口径
  return "rtrim(lower(COALESCE(cwd, '')), '/\\')";
}

function toMsOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

export class RecallStore {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.#guard();
    this.#migrate();
  }

  #guard() {
    const app = this.db.prepare('PRAGMA application_id').get().application_id;
    const ver = this.db.prepare('PRAGMA user_version').get().user_version;
    if (app !== 0 && app !== APP_ID) {
      throw new Error(`foreign database (application_id=${app}), refuse to open: ${this.dbPath}`);
    }
    if ((app === APP_ID && ver !== SCHEMA_VERSION) || (app === 0 && ver !== 0 && ver !== SCHEMA_VERSION)) {
      this.db.exec('DROP TABLE IF EXISTS docs_fts; DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS meta;');
    }
    this.db.exec(`PRAGMA application_id = ${APP_ID}; PRAGMA user_version = ${SCHEMA_VERSION};`);
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions(
        session_id TEXT PRIMARY KEY,
        cwd TEXT, created_at INTEGER, parent_session TEXT,
        delegation_depth INTEGER, title TEXT,
        fingerprint TEXT, event_count INTEGER, doc_count INTEGER,
        indexed_at INTEGER, partial INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS docs(
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL, seq INTEGER, type TEXT, time INTEGER,
        raw_text TEXT, token_text TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_docs_session ON docs(session_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
        token_text, content='docs', content_rowid='rowid', tokenize='unicode61'
      );
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    `);
    this._stmts = {
      oldDocs: this.db.prepare('SELECT rowid, token_text FROM docs WHERE session_id = ?'),
      delFts: this.db.prepare("INSERT INTO docs_fts(docs_fts, rowid, token_text) VALUES('delete', ?, ?)"),
      delDocs: this.db.prepare('DELETE FROM docs WHERE session_id = ?'),
      insDoc: this.db.prepare('INSERT INTO docs(session_id, seq, type, time, raw_text, token_text) VALUES(?,?,?,?,?,?)'),
      insFts: this.db.prepare('INSERT INTO docs_fts(rowid, token_text) VALUES(?, ?)'),
      upsertSession: this.db.prepare(`
        INSERT INTO sessions(session_id, cwd, created_at, parent_session, delegation_depth, title,
                             fingerprint, event_count, doc_count, indexed_at, partial)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET
          cwd=excluded.cwd, created_at=excluded.created_at, parent_session=excluded.parent_session,
          delegation_depth=excluded.delegation_depth, title=excluded.title, fingerprint=excluded.fingerprint,
          event_count=excluded.event_count, doc_count=excluded.doc_count, indexed_at=excluded.indexed_at,
          partial=excluded.partial
      `),
      delSession: this.db.prepare('DELETE FROM sessions WHERE session_id = ?'),
      bumpDelegation: this.db.prepare('UPDATE sessions SET delegation_depth = MAX(COALESCE(delegation_depth,0), 1) WHERE session_id = ?'),
      fingerprints: this.db.prepare('SELECT session_id, fingerprint FROM sessions'),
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
  }

  replaceSession(meta, docs) {
    const s = this._stmts;
    const title = meta.title == null ? null : cleanForIndex(meta.title);
    const depth = meta.origin !== undefined
      ? effectiveDelegationDepth({ origin: meta.origin, delegationDepth: meta.delegationDepth })
      : (Number(meta.delegationDepth ?? 0) || 0);
    this.db.exec('BEGIN');
    try {
      for (const old of s.oldDocs.all(meta.sessionId)) s.delFts.run(old.rowid, old.token_text);
      s.delDocs.run(meta.sessionId);
      let inserted = 0;
      for (const doc of docs) {
        const clean = cleanForIndex(doc.text);
        if (!clean) continue;
        const token = normalizeText(clean);
        const r = s.insDoc.run(meta.sessionId, doc.seq, doc.type, doc.time, clean, token);
        s.insFts.run(Number(r.lastInsertRowid), token);
        inserted++;
      }
      s.upsertSession.run(
        meta.sessionId, meta.cwd ?? '', meta.createdAt ?? 0, meta.parentSession ?? '',
        depth, title, meta.fingerprint ?? '',
        meta.eventCount ?? 0, inserted, Date.now(), meta.partial ? 1 : 0,
      );
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  removeSession(sessionId) {
    const s = this._stmts;
    this.db.exec('BEGIN');
    try {
      for (const old of s.oldDocs.all(sessionId)) s.delFts.run(old.rowid, old.token_text);
      s.delDocs.run(sessionId);
      s.delSession.run(sessionId);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** 存量 origin='subagent' 但 delegation_depth=0 行一次性补正（事务执行，不改指纹）。 */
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
    return stripZeroWidth(foldWidth(sanitizeSurrogates(String(t)))).toLowerCase();
  }

  substringSessions(term) {
    const t = this.#normTerm(term);
    if (!t) return [];
    return this.db.prepare('SELECT DISTINCT session_id FROM docs WHERE instr(lower(raw_text), ?) > 0').all(t).map((r) => r.session_id);
  }

  substringGroups(term, sessionIds) {
    const t = this.#normTerm(term);
    if (!t) return [];
    const where = /[A-Za-z0-9]/u.test(t) ? 'instr(lower(raw_text), ?) > 0' : 'instr(raw_text, ?) > 0';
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
    const cond = clean.map(() => 'instr(lower(raw_text), ?) > 0').join(op === 'OR' ? ' OR ' : ' AND ');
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

  /** 参数化 SQL 会话过滤下推（消除 search/list 每次 SELECT * FROM sessions 全表水合）。
   *  口径：includeSubagents=false 时 delegation_depth<=0；cwd 归一（小写+去尾斜杠）；
   *  dateFrom/dateTo 比 sessions.created_at；excludeSessionIds 用 json_each 单参数避免 SQLite 变量上限；
   *  sessionIds（可选）把候选会话集合下推，只回传候选且通过过滤的行，按 session_id 字典序稳定返回。 */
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
      // 与当前会话的直接/间接父子关系也一并排除（父链 + 后代链）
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
          const relSet = [...new Set(relRows)];
          // 单独 AND NOT IN，避免前面已 push 的参数错位
          where.push('session_id NOT IN (SELECT value FROM json_each(?))');
          params.push(JSON.stringify(relSet));
        }
      }
    }
    const sql = `
      SELECT session_id, cwd, created_at, parent_session, delegation_depth, title, fingerprint, event_count, doc_count, indexed_at, partial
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
    const cond = clean.map(() => 'instr(lower(d.raw_text), ?) > 0').join(' OR ');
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

  /** 子串候选按「单条文档命中的不同关键词数 kwHits」SQL 打分排序，限定在候选 sessionIds 集合内。 */
  substringSessionDocsBatch(terms, sessionIds, perSession = 3, filter = {}) {
    const clean = terms.map((t) => this.#normTerm(t)).filter(Boolean);
    if (!clean.length || !sessionIds.length) return [];
    const f = this.#docFilter(filter);
    const exprFor = (t) => (/[A-Za-z0-9]/u.test(t) ? 'instr(lower(d.raw_text), ?) > 0' : 'instr(d.raw_text, ?) > 0');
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

  counts() {
    return this._stmts.counts.get();
  }

  setMeta(key, value) {
    this._stmts.setMeta.run(key, String(value));
  }

  getMeta(key) {
    return this._stmts.getMeta.get(key)?.value;
  }

  close() {
    this.db.close();
  }
}
