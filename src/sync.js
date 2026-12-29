// 增量同步（M1：内容指纹 + 子代理 origin 门禁写库与一次性存量补正；M2 扩展 stat 快筛与 append 增量）。
// 所有 store 方法一律 await，兼容同步 RecallStore 与 Worker RPC store 代理。

import crypto from 'node:crypto';
import { buildDocs } from './extract.js';
import { effectiveDelegationDepth } from './session-gate.js';

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 已处理事件前缀哈希：header 核心字段 + 前 count 条事件的确定性 JSON 序列化滚动 sha256。 */
export function hashEventPrefix(header, events, count) {
  const h = crypto.createHash('sha256');
  h.update(JSON.stringify({
    cwd: header?.cwd ?? '',
    createdAt: header?.createdAt ?? 0,
    parentSession: header?.parentSession ?? header?.parent_session ?? '',
    origin: header?.origin ?? '',
    delegationDepth: Number(header?.delegationDepth ?? 0) || 0,
  }));
  h.update('\n');
  const n = Math.min(count, events.length);
  for (let i = 0; i < n; i++) {
    h.update(JSON.stringify(events[i]));
    h.update('\n');
  }
  return h.digest('hex');
}

export function delegationForHeader(header) {
  return effectiveDelegationDepth(header);
}

/** 从可用的 sessionQuery / entry 列表获取带 origin 的会话头（用于 originGateBackfillV1）。 */
async function collectSessionHeaders(source, entries, opts) {
  if (typeof opts.listSessionRecords === 'function') {
    try { return await opts.listSessionRecords(); } catch { /* 降级 */ }
  }
  if (source?.sq && typeof source.sq.listSessions === 'function') {
    try { return await source.sq.listSessions(); } catch { /* 降级 */ }
  }
  const fromEntries = (entries ?? []).filter((e) => e?.header?.origin !== undefined || e?.header?.id).map((e) => ({ header: e.header }));
  return fromEntries.length ? fromEntries : null;
}

/**
 * @param {object} store RecallStore 或 worker store 代理
 * @param {object} source {list(opts?), read(entry)}
 * @param {object} opts {onProgress, batchSize, listSessionRecords, skipBackfill}
 */
export async function sync(store, source, opts = {}) {
  const t0 = Date.now();
  const entries = await source.list(opts.sourceListOpts);
  const known = await store.fingerprints();
  const seen = new Set();
  let added = 0, updated = 0, skipped = 0, failed = 0, partial = 0;
  const failures = [];

  for (const entry of entries) {
    if (known.get(entry.dirId) === entry.fingerprint && entry.fingerprint != null) {
      seen.add(entry.dirId);
      skipped++;
      continue;
    }
    let data;
    try {
      data = await source.read(entry);
    } catch (e) {
      failed++;
      failures.push({ file: entry.file, error: String(e?.message ?? e) });
      continue;
    }
    const id = data.header.id ?? entry.dirId;
    seen.add(id);
    const fp = data.fingerprint ?? entry.fingerprint;
    if (known.get(id) === fp) { skipped++; continue; }
    const docs = buildDocs(data.events);
    if (typeof data.title === 'string' && data.title) {
      docs.push({ seq: -1, type: 'session/title', time: data.header.createdAt ?? 0, text: data.title });
    }
    await store.replaceSession({
      sessionId: id,
      cwd: data.header.cwd ?? '',
      createdAt: data.header.createdAt ?? 0,
      parentSession: data.header.parentSession ?? '',
      delegationDepth: delegationForHeader(data.header),
      origin: data.header.origin,
      title: data.title ?? null,
      fingerprint: fp,
      eventCount: data.events.length,
      partial: data.partial,
    }, docs);
    if (known.has(id)) updated++; else added++;
    if (data.partial) partial++;
    if (opts.onProgress && (added + updated) % (opts.batchSize ?? 20) === 0) {
      opts.onProgress({ added, updated, skipped, failed, done: seen.size, total: entries.length });
    }
  }

  let removed = 0;
  for (const id of known.keys()) {
    if (!seen.has(id)) { await store.removeSession(id); removed++; }
  }

  // 存量 delegation_depth=0 但 origin='subagent' 行一次性幂等补正（不触发全量重读正文）
  if (!opts.skipBackfill && (await store.getMeta('originGateBackfillV1')) !== '1') {
    const records = await collectSessionHeaders(source, entries, opts);
    if (records) {
      await store.backfillOriginGate(records);
      await store.setMeta('originGateBackfillV1', '1');
    }
  }

  const elapsedMs = Date.now() - t0;
  await store.setMeta('lastSyncAt', Date.now());
  await store.setMeta('totalSessions', entries.length);
  await store.setMeta('lastSyncMs', elapsedMs);
  await store.setMeta('partialSessions', partial);
  return { added, updated, removed, skipped, failed, partial, total: entries.length, elapsedMs, failures };
}
