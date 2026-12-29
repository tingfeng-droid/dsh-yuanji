// 可选语义向量增强（dsh-yuanji）：默认关闭，关闭时零 HTTP、零向量侧车文件、纯词法排序完全不变。
// 支持 Ollama /api/embed（404 回退 /api/embeddings）与 OpenAI /v1/embeddings（按 index 对齐乱序返回）。
// 隐私：查询与候选文档文本均在发送 HTTP 前经 cleanForIndex（normalizeForRedact + redactDeep）打码；
// 密钥只放 Authorization 头（apiKey 配置时），绝不出现在日志/错误消息/semantic 返回对象中。
// 侧车向量表：独立 SQLite 文件（vectors 表 PK (session_id, seq, model) + (session_id, model) 索引），绝不写主库。

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cleanForIndex } from './store.js';
import { buildMatch } from './tokenize.js';
import { privacyFilter } from './privacy.js';

function sha256Text(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function clampInt(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

class SemanticAbort extends Error {
  constructor(kind, httpStatus) { super(kind); this.kind = kind; this.httpStatus = httpStatus; }
}

function isVector(v) {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number' && Number.isFinite(x));
}

/** HTTP 请求层：只返回 Float32Array 列表；失败抛 SemanticAbort（kind 为安全枚举串，不含密钥/响应体原文）。 */
export async function requestEmbeddings(texts, cfg, fetchImpl) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') throw new SemanticAbort('unreachable');
  const timeoutMs = clampInt(cfg.timeoutMs, 3000, 10, 120000);
  const apiType = cfg.apiType ?? 'ollama';
  const ep = String(cfg.endpoint ?? '').replace(/\/+$/u, '');
  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey != null && String(cfg.apiKey) !== '') headers.authorization = `Bearer ${String(cfg.apiKey)}`;

  const postJson = async (url, body) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await doFetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
      return res;
    } catch (e) {
      if (ctrl.signal.aborted || e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new SemanticAbort('timeout');
      throw new SemanticAbort('unreachable');
    } finally {
      clearTimeout(timer);
    }
  };

  const readJson = async (res) => {
    if (!res || typeof res.status !== 'number') throw new SemanticAbort('unreachable');
    if (res.status < 200 || res.status >= 300) throw new SemanticAbort('http-error', res.status);
    try { return await res.json(); } catch { throw new SemanticAbort('bad-vector'); }
  };

  if (apiType === 'ollama') {
    let primary;
    let legacy;
    if (/\/api\/embed$/iu.test(ep)) {
      primary = ep; legacy = ep.replace(/\/api\/embed$/iu, '/api/embeddings');
    } else if (/\/api\/embeddings$/iu.test(ep)) {
      primary = null; legacy = ep;
    } else if (/\/api$/iu.test(ep)) {
      primary = ep + '/embed'; legacy = ep + '/embeddings';
    } else {
      primary = ep + '/api/embed'; legacy = ep + '/api/embeddings';
    }

    const parseLegacy = async () => {
      const out = [];
      for (const t of texts) {
        const r = await postJson(legacy, { model: cfg.model, prompt: t });
        const data = await readJson(r);
        if (!isVector(data?.embedding)) throw new SemanticAbort('bad-vector');
        out.push(Float32Array.from(data.embedding));
      }
      return out;
    };

    if (primary) {
      const r1 = await postJson(primary, { model: cfg.model, input: texts });
      if (r1 && r1.status === 404) return parseLegacy();
      const data = await readJson(r1);
      const embs = Array.isArray(data?.embeddings) ? data.embeddings : null;
      if (!embs || embs.length !== texts.length || !embs.every(isVector)) throw new SemanticAbort('bad-vector');
      const dim = embs[0].length;
      if (!embs.every((v) => v.length === dim)) throw new SemanticAbort('bad-vector');
      return embs.map((v) => Float32Array.from(v));
    }
    return parseLegacy();
  }

  if (apiType === 'openai') {
    const url = /\/embeddings$/iu.test(ep) ? ep : (/\/v1$/iu.test(ep) ? ep + '/embeddings' : ep + '/v1/embeddings');
    const r = await postJson(url, { model: cfg.model, input: texts });
    const data = await readJson(r);
    const list = Array.isArray(data?.data) ? data.data : null;
    if (!list || list.length !== texts.length) throw new SemanticAbort('bad-vector');
    const slots = new Array(texts.length).fill(null);
    const hasAllIndices = list.every((it) => Number.isInteger(it?.index));
    for (let i = 0; i < list.length; i++) {
      const idx = hasAllIndices ? list[i].index : i;
      if (idx < 0 || idx >= texts.length || !isVector(list[i]?.embedding)) throw new SemanticAbort('bad-vector');
      slots[idx] = list[i].embedding;
    }
    if (slots.some((s) => !s)) throw new SemanticAbort('bad-vector');
    const dim = slots[0].length;
    if (!slots.every((v) => v.length === dim)) throw new SemanticAbort('bad-vector');
    return slots.map((v) => Float32Array.from(v));
  }

  throw new SemanticAbort('bad-api-type');
}

function float32ToBuf(f32) {
  return Buffer.from(f32.buffer.slice(f32.byteOffset, f32.byteOffset + f32.byteLength));
}

function bufToFloat32(buf, dim) {
  try {
    if (!buf || !Number.isInteger(dim) || dim <= 0) return null;
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (b.byteLength !== dim * 4) return null;
    const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    const f32 = new Float32Array(ab);
    for (let i = 0; i < f32.length; i++) if (!Number.isFinite(f32[i])) return null;
    return f32;
  } catch {
    return null;
  }
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

/** 侧车向量表（仅在真正启用语义计算时才懒打开文件）。 */
export class VectorSidecar {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = null;
    this._closed = false;
  }

  open() {
    if (this._closed) throw new Error('sidecar closed');
    if (this.db) return this;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vectors(
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        model TEXT NOT NULL,
        text_hash TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vec BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(session_id, seq, model)
      );
      CREATE INDEX IF NOT EXISTS idx_vectors_session_model ON vectors(session_id, model);
    `);
    this._getStmt = this.db.prepare('SELECT text_hash, dim, vec FROM vectors WHERE model = ? AND session_id = ? AND seq = ?');
    this._upStmt = this.db.prepare(`
      INSERT INTO vectors(session_id, seq, model, text_hash, dim, vec, updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(session_id, seq, model) DO UPDATE SET text_hash=excluded.text_hash, dim=excluded.dim, vec=excluded.vec, updated_at=excluded.updated_at
    `);
    this._topStmt = this.db.prepare('SELECT session_id, seq, text_hash, dim, vec FROM vectors WHERE model = ? ORDER BY updated_at DESC LIMIT ?');
    return this;
  }

  getMany(pairs, model) {
    this.open();
    const out = new Map();
    const now = Date.now();
    for (const p of pairs) {
      const row = this._getStmt.get(model, p.session_id, Number(p.seq));
      if (!row || row.text_hash !== p.text_hash) continue;
      const f32 = bufToFloat32(row.vec, row.dim);
      if (!f32) continue;
      out.set(`${p.session_id}\u0000${p.seq}`, { vec: f32, textHash: row.text_hash, updatedAt: now });
    }
    return out;
  }

  upsertMany(rows, model) {
    if (!rows.length) return;
    this.open();
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const r of rows) this._upStmt.run(r.session_id, Number(r.seq), model, r.text_hash, r.vec.length, float32ToBuf(r.vec), now);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  recentByModel(model, limit = 1000) {
    this.open();
    const out = [];
    for (const row of this._topStmt.all(model, limit)) {
      const f32 = bufToFloat32(row.vec, row.dim);
      if (!f32) continue;
      out.push({ session_id: row.session_id, seq: row.seq, text_hash: row.text_hash, vec: f32 });
    }
    return out;
  }

  /** 限量清理孤儿向量行：返回当前 model 最旧的至多 limit 行供调用方回查主库。 */
  oldestKeysForModel(model, limit = 200) {
    this.open();
    return this.db.prepare('SELECT session_id, seq FROM vectors WHERE model = ? ORDER BY updated_at ASC LIMIT ?')
      .all(model, Math.min(Math.max(1, Math.floor(limit)), 1000));
  }

  deleteKeys(keys, model) {
    if (!keys.length) return 0;
    this.open();
    const del = this.db.prepare('DELETE FROM vectors WHERE session_id = ? AND seq = ? AND model = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const k of keys) del.run(k.session_id, k.seq, model);
      this.db.exec('COMMIT');
      return keys.length;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  close() {
    if (this.db) { try { this.db.close(); } catch {} this.db = null; }
    this._closed = true;
  }
}

export function resolveSidecarPath(mainDbPath, config = {}) {
  const raw = config.dbPath != null && String(config.dbPath).trim() ? String(config.dbPath) : path.join(path.dirname(mainDbPath), 'vectors.sqlite');
  return path.resolve(raw);
}

export class SemanticEngine {
  constructor({ mainDbPath, config = {}, fetchImpl } = {}) {
    this.mainDbPath = mainDbPath;
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.sidecar = null;
    this.circuitOpenUntil = 0;
    this._lastPruneAt = 0;
  }

  #mapReason(e) {
    if (e instanceof SemanticAbort) {
      if (e.kind === 'http-error') return { reason: 'unreachable', httpStatus: e.httpStatus };
      if (['timeout', 'unreachable', 'bad-vector', 'bad-api-type'].includes(e.kind)) return { reason: e.kind };
    }
    return { reason: 'unreachable' };
  }

  #tripCircuit() {
    const cool = clampInt(this.config.circuitCooldownMs, 60000, 10, 3600000);
    this.circuitOpenUntil = Date.now() + cool;
  }

  async #embed(texts) {
    return requestEmbeddings(texts, this.config, this.fetchImpl);
  }

  close() {
    if (this.sidecar) { this.sidecar.close(); this.sidecar = null; }
  }

  /**
   * 对词法候选做语义 RRF 重排（保底词法候选全部参与，可补充侧车里语义相近但无字面命中的文档候选）。
   * ctxInfo: { query, kws, visible, store, limit, offset, semanticParam, querySessionsFn, sessionFilter }
   */
  async rerank(ctxInfo) {
    const cfg = this.config ?? {};
    const { query, kws, store, limit, offset } = ctxInfo;
    let visible = ctxInfo.visible ?? [];
    const param = ctxInfo.semanticParam;
    const noop = (reason, extra = {}) => ({ visible, semantic: { used: false, reason, ...extra } });

    if (cfg.enabled !== true) return noop('disabled');
    if (param === 'off') return noop('off');
    if (cfg.model == null || String(cfg.model).trim() === '') return noop('no-model');
    if ((cfg.apiType ?? 'ollama') !== 'ollama' && cfg.apiType !== 'openai') return noop('bad-api-type');
    const now = Date.now();
    if (now < this.circuitOpenUntil) return noop('circuit-open', { cooldownMs: Math.max(0, this.circuitOpenUntil - now) });
    const sidecarPath = resolveSidecarPath(this.mainDbPath, cfg);
    if (sidecarPath === path.resolve(this.mainDbPath)) return noop('bad-sidecar-path');

    const topK = clampInt(cfg.topK, 60, 1, 1000);
    const rrfK = clampInt(cfg.rrfK, 60, 1, 10000);
    const model = String(cfg.model);
    const sessionFilter = ctxInfo.sessionFilter ?? {};

    try {
      // 1) 查询先打码再 embed；查询失败立即熔断并原样返回词法结果（不继续做多余 HTTP）
      const qClean = cleanForIndex(query);
      if (!qClean) return noop('empty-query');
      const qVecArr = await this.#embed([qClean]);
      const qVec = qVecArr?.[0];
      if (!qVec || !qVec.length) throw new SemanticAbort('bad-vector');

      // 2) 收集词法可见候选窗口内的候选文档（每会话限量，重排窗口 ≥ topK 且 ≥ limit+offset）
      const winSize = Math.max(topK, (limit || 10) + (offset || 0));
      const baseVisible = visible.slice(0, winSize);
      const baseIds = baseVisible.map((e) => e.sessionId);
      const docsByKey = new Map(); // key -> { session_id, seq, type, time, text, lexPos }
      const orMatch = kws.length ? buildMatch(query, 'OR') : '';
      let rawDocs = [];
      if (baseIds.length) {
        if (orMatch) rawDocs = await store.ftsSessionDocsBatch(orMatch, baseIds, 3, {});
        if (!rawDocs.length && kws.length) rawDocs = await store.substringSessionDocsBatch(kws, baseIds, 3, {});
      }
      const sessionLexOrder = new Map(baseVisible.map((e, i) => [e.sessionId, i]));
      const sortedRaw = [...rawDocs].sort((a, b) => {
        const la = sessionLexOrder.get(a.session_id) ?? 1e6;
        const lb = sessionLexOrder.get(b.session_id) ?? 1e6;
        return (la - lb) || ((a.score ?? 0) - (b.score ?? 0)) || ((a.seq ?? 0) - (b.seq ?? 0));
      });
      for (const d of sortedRaw) {
        const key = `${d.session_id}\u0000${d.seq}`;
        if (docsByKey.has(key)) continue;
        const cleanText = cleanForIndex(d.raw_text);
        if (!cleanText) continue;
        docsByKey.set(key, { session_id: d.session_id, seq: d.seq, type: d.type, time: d.time, text: cleanText, hash: sha256Text(cleanText) });
      }

      // 3) 侧车缓存命中直接取向量；未命中按预算懒 embed 并写回侧车
      this.sidecar ??= new VectorSidecar(sidecarPath);
      this.sidecar.open();
      const candList = [...docsByKey.values()];
      const cachedMap = this.sidecar.getMany(candList.map((d) => ({ session_id: d.session_id, seq: d.seq, text_hash: d.hash })), model);
      const vecByKey = new Map();
      for (const d of candList) {
        const hit = cachedMap.get(`${d.session_id}\u0000${d.seq}`);
        if (hit) vecByKey.set(`${d.session_id}\u0000${d.seq}`, hit.vec);
      }
      const uncached = candList.filter((d) => !vecByKey.has(`${d.session_id}\u0000${d.seq}`));
      const lazyBudget = cfg.autoIndex === true ? Math.max(200, topK) : clampInt(cfg.lazyMaxDocs, 32, 1, 500);
      const toEmbed = uncached.slice(0, lazyBudget);
      const batchSize = clampInt(cfg.batchSize, 16, 1, 128);
      const toWrite = [];
      for (let i = 0; i < toEmbed.length; i += batchSize) {
        const chunk = toEmbed.slice(i, i + batchSize);
        const vecs = await this.#embed(chunk.map((d) => d.text));
        for (let j = 0; j < chunk.length; j++) {
          const v = vecs[j];
          if (!v || v.length !== qVec.length) throw new SemanticAbort('bad-vector');
          const key = `${chunk[j].session_id}\u0000${chunk[j].seq}`;
          vecByKey.set(key, v);
          toWrite.push({ session_id: chunk[j].session_id, seq: chunk[j].seq, text_hash: chunk[j].hash, vec: v });
        }
      }
      if (toWrite.length) this.sidecar.upsertMany(toWrite, model);

      // 4c) 限量孤儿向量清理（每次语义检索最多扫最旧 200 行、10 分钟节流一次，绝不影响检索结果与主流程）
      if (now - this._lastPruneAt >= 600000 && typeof store.getDocsByKeys === 'function') {
        this._lastPruneAt = now;
        try {
          const oldest = this.sidecar.oldestKeysForModel(model, 200);
          if (oldest.length) {
            const found = await store.getDocsByKeys(oldest.map((r) => ({ session_id: r.session_id, seq: r.seq })));
            const alive = new Set(found.map((r) => `${r.session_id}\u0000${r.seq}`));
            const orphans = oldest.filter((r) => !alive.has(`${r.session_id}\u0000${r.seq}`));
            if (orphans.length) this.sidecar.deleteKeys(orphans, model);
          }
        } catch { /* 孤儿清理失败不影响检索 */ }
      }

      // 4) 语义候选 = 上述词法候选文档向量 + 侧车里与查询向量 cosine 最近但不在词法候选里的补充候选
      const docCos = [];
      for (const d of candList) {
        const v = vecByKey.get(`${d.session_id}\u0000${d.seq}`);
        if (!v) continue;
        docCos.push({ doc: d, sim: cosine(qVec, v) });
      }
      const candKeySet = new Set(docCos.map((x) => `${x.doc.session_id}\u0000${x.doc.seq}`));

      // 4a) autoIndex=true：从主库有界分页拉取文档，未缓存的按预算懒 embed 写侧车，使非词法命中文档也可被发现
      const autoExtra = new Map(); // key -> { doc, sim }
      if (cfg.autoIndex === true && typeof store.listDocsPage === 'function') {
        const poolN = clampInt(cfg.autoIndexPoolSize, Math.max(topK * 4, 200), 1, 2000);
        const pageRows = await store.listDocsPage({ limit: poolN });
        const autoItems = [];
        const seenAuto = new Set();
        for (const r of pageRows) {
          const key = `${r.session_id}\u0000${r.seq}`;
          if (seenAuto.has(key)) continue;
          seenAuto.add(key);
          const cleanText = cleanForIndex(r.raw_text);
          if (!cleanText) continue;
          autoItems.push({ session_id: r.session_id, seq: r.seq, type: r.type, time: r.time, text: cleanText, hash: sha256Text(cleanText) });
        }
        const autoCached = this.sidecar.getMany(autoItems.map((d) => ({ session_id: d.session_id, seq: d.seq, text_hash: d.hash })), model);
        const autoVecs = new Map();
        for (const d of autoItems) {
          const key = `${d.session_id}\u0000${d.seq}`;
          const v = vecByKey.get(key) ?? autoCached.get(key)?.vec;
          if (v && v.length === qVec.length) autoVecs.set(key, v);
        }
        const autoUncached = autoItems.filter((d) => !autoVecs.has(`${d.session_id}\u0000${d.seq}`));
        const autoBudget = clampInt(cfg.autoIndexEmbedBudget, Math.max(64, topK * 2), 1, 1000);
        const autoWrite = [];
        const toDo = autoUncached.slice(0, autoBudget);
        for (let i = 0; i < toDo.length; i += batchSize) {
          const chunk = toDo.slice(i, i + batchSize);
          const vecs = await this.#embed(chunk.map((d) => d.text));
          for (let j = 0; j < chunk.length; j++) {
            const v = vecs[j];
            if (!v || v.length !== qVec.length) throw new SemanticAbort('bad-vector');
            const key = `${chunk[j].session_id}\u0000${chunk[j].seq}`;
            autoVecs.set(key, v);
            autoWrite.push({ session_id: chunk[j].session_id, seq: chunk[j].seq, text_hash: chunk[j].hash, vec: v });
          }
        }
        if (autoWrite.length) this.sidecar.upsertMany(autoWrite, model);
        for (const d of autoItems) {
          const key = `${d.session_id}\u0000${d.seq}`;
          if (candKeySet.has(key)) continue; // 已在词法候选中，避免重复进 semDocs
          const v = autoVecs.get(key);
          if (!v) continue;
          autoExtra.set(key, { doc: d, sim: cosine(qVec, v) });
        }
      }

      const recent = this.sidecar.recentByModel(model, Math.max(topK * 8, 500));
      const extraByKey = new Map();
      const scoredExtra = [];
      for (const r of recent) {
        if (r.vec.length !== qVec.length) continue;
        const key = `${r.session_id}\u0000${r.seq}`;
        if (candKeySet.has(key)) continue;
        scoredExtra.push({ r, sim: cosine(qVec, r.vec) });
      }
      scoredExtra.sort((a, b) => b.sim - a.sim || String(a.r.session_id).localeCompare(String(b.r.session_id)));
      const extraTop = scoredExtra.slice(0, topK);

      // 校验侧车补充候选在当前主库仍真实存在且文本哈希未变（防陈旧向量）
      let extraDocs = [];
      if (extraTop.length) {
        const pairs = extraTop.map((x) => ({ session_id: x.r.session_id, seq: x.r.seq }));
        const liveRows = await store.getDocsByKeys(pairs);
        const liveMap = new Map(liveRows.map((d) => [`${d.session_id}\u0000${d.seq}`, d]));
        for (const x of extraTop) {
          const d = liveMap.get(`${x.r.session_id}\u0000${x.r.seq}`);
          if (!d) continue;
          const cleanText = cleanForIndex(d.raw_text);
          if (sha256Text(cleanText) !== x.r.text_hash) continue; // 内容已变，哈希不符的缓存不计分
          const doc = { session_id: d.session_id, seq: d.seq, type: d.type, time: d.time, text: cleanText };
          extraByKey.set(`${d.session_id}\u0000${d.seq}`, doc);
          extraDocs.push({ doc, sim: x.sim });
        }
      }
      // 合入 autoIndex 新发现的语义候选（同样避免与侧车重复 key）
      for (const [k, item] of autoExtra) {
        if (extraByKey.has(k)) continue;
        extraByKey.set(k, item.doc);
        extraDocs.push(item);
      }

      const semDocs = [...docCos, ...extraDocs].sort((a, b) => b.sim - a.sim);
      // 标准 topK 截断的 RRF：两个检索列表各自只取前 topK 名参与融合（另一榜未进 topK 记 0 项贡献）。
      // 这样词法精确 Top1 同时进两榜拿双项加成不被洗掉，而语义榜 Top 的相关新文档能越过词法榜中后段候选上浮。
      const semTop = semDocs.slice(0, topK);
      const semRank = new Map();
      for (let i = 0; i < semTop.length; i++) semRank.set(`${semTop[i].doc.session_id}\u0000${semTop[i].doc.seq}`, i + 1);

      // 5) 文档级 RRF：1/(rrfK + rank_lex) + 1/(rrfK + rank_sem)（某榜未进 topK 时对应项为 0）
      const lexDocs = candList.slice(0, topK);
      const lexRank = new Map();
      for (let i = 0; i < lexDocs.length; i++) lexRank.set(`${lexDocs[i].session_id}\u0000${lexDocs[i].seq}`, i + 1);

      const allKeys = new Set([...lexRank.keys(), ...semRank.keys()]);
      const docRrf = new Map();
      for (const k of allKeys) {
        const lr = lexRank.get(k);
        const sr = semRank.get(k);
        let s = 0;
        if (lr != null) s += 1 / (rrfK + lr);
        if (sr != null) s += 1 / (rrfK + sr);
        docRrf.set(k, s);
      }

      // 会话分 = 其最优文档 RRF 分（同分看原词法名次）
      const docObjByKey = new Map([...docsByKey, ...extraByKey]);
      const bestBySession = new Map(); // sessionId -> { rrf, lexIdx }
      for (const [k, s] of docRrf) {
        const d = docObjByKey.get(k);
        if (!d || !Number.isFinite(s) || s <= 0) continue;
        const sid = d.session_id;
        const lexIdx = sessionLexOrder.has(sid) ? sessionLexOrder.get(sid) : Number.MAX_SAFE_INTEGER;
        const cur = bestBySession.get(sid);
        if (!cur || s > cur.rrf || (s === cur.rrf && lexIdx < cur.lexIdx)) {
          bestBySession.set(sid, { rrf: s, lexIdx, key: k });
        }
      }

      // 6) 构造融合候选列表（原词法候选保底全部保留；额外语义会话经同一 querySessions 过滤与隐私过滤）
      const entryById = new Map(baseVisible.map((e) => [e.sessionId, e]));
      const extraSids = [...bestBySession.keys()].filter((sid) => !entryById.has(sid));
      const extraEntries = new Map();
      if (extraSids.length) {
        const rows = await ctxInfo.querySessionsFn({ ...sessionFilter, sessionIds: extraSids });
        const un = new Set();
        for (const r of rows) if (r.title == null) un.add(r.session_id);
        const { visible: pv } = privacyFilter(rows.map((r) => ({ sessionId: r.session_id, title: r.title, session: r, g: {} })), un);
        const pvSet = new Set(pv.map((e) => e.sessionId));
        for (const r of rows) {
          if (pvSet.has(r.session_id)) {
            extraEntries.set(r.session_id, { sessionId: r.session_id, title: r.title, session: r, g: { matchCount: 0, latestTime: 0, bestScore: 0, sessionKwHits: 0 }, semanticOnly: true });
          }
        }
      }

      const mergedPool = [];
      for (const e of visible) {
        if (!mergedPool.some((x) => x.sessionId === e.sessionId)) mergedPool.push(entryById.get(e.sessionId) ?? e);
      }
      for (const [sid, e] of extraEntries) mergedPool.push(e);

      const fused = [];
      for (const e of mergedPool) {
        const b = bestBySession.get(e.sessionId);
        fused.push({ ...e, _fusedScore: b ? b.rrf : 0, _bestDocKey: b?.key ?? null });
      }
      const baseOrder = new Map(visible.map((e, i) => [e.sessionId, i]));
      fused.sort((a, b) => (b._fusedScore - a._fusedScore)
        || ((baseOrder.get(a.sessionId) ?? 1e9) - (baseOrder.get(b.sessionId) ?? 1e9))
        || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));

      // 把语义最强的一篇文档附给每个重排后的会话，供 search.js 生成摘录（尤其 semanticOnly 会话无关键词字面命中）
      const resultVisible = fused.map((e) => {
        const bestDoc = e._bestDocKey ? docObjByKey.get(e._bestDocKey) : null;
        const clean = { ...e };
        delete clean._fusedScore;
        delete clean._bestDocKey;
        if (bestDoc) clean._semanticDocs = [{ ...bestDoc, raw_text: bestDoc.raw_text ?? bestDoc.text }];
        return clean;
      });

      return {
        visible: resultVisible,
        semantic: { used: true, model, candidates: resultVisible.length, cosineDocs: semDocs.length },
      };
    } catch (e) {
      // HTTP 500/超时/连不上/坏向量：熔断冷却 + 原样返回词法排序结果，绝不抛给调用方
      if (e instanceof SemanticAbort || e?.name === 'TypeError' || e?.name === 'AbortError') this.#tripCircuit();
      const safe = this.#mapReason(e);
      return { visible, semantic: { used: false, ...safe } };
    }
  }
}

const sharedEngines = new Map();
const customFetchIds = new WeakMap();
let fetchIdSeq = 1;

export function getSharedSemanticEngine({ mainDbPath, config }) {
  const sidecarPath = resolveSidecarPath(mainDbPath ?? path.join(process.cwd(), 'index.sqlite'), config ?? {});
  let fid = 'global-fetch';
  if (typeof config?.fetchImpl === 'function') {
    if (!customFetchIds.has(config.fetchImpl)) customFetchIds.set(config.fetchImpl, fetchIdSeq++);
    fid = `fetch-${customFetchIds.get(config.fetchImpl)}`;
  }
  const key = [
    sidecarPath, String(mainDbPath ?? ''), String(config?.endpoint ?? ''), String(config?.model ?? ''), String(config?.apiType ?? ''),
    String(config?.timeoutMs ?? ''), String(config?.circuitCooldownMs ?? ''), fid,
  ].join('|');
  let e = sharedEngines.get(key);
  if (!e) {
    e = new SemanticEngine({ mainDbPath, config, fetchImpl: config?.fetchImpl });
    sharedEngines.set(key, e);
  }
  return e;
}

export async function closeAllSemanticEngines() {
  for (const e of sharedEngines.values()) { try { e.close(); } catch {} }
  sharedEngines.clear();
}
