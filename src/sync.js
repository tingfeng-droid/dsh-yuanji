// 增量同步：stat 快筛 → 内容哈希触碰免写 docs → 前缀哈希校验 append → 回退全量 replace。
// 所有 store 方法一律 await，兼容同步 RecallStore 与 Worker RPC store 代理。
// 对仅提供 fingerprint 的旧测试替身/源：entry.fingerprint 相等即 skipped，事件变化回退 replaceSession 正常入库。

import crypto from 'node:crypto';
import { buildDocs } from './extract.js';
import { effectiveDelegationDepth } from './session-gate.js';

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 事件前缀哈希：header 核心字段 + 前 count 条事件 JSON，用于 append 前缀一致性校验与全量内容判重。 */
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

async function readSyncMeta(store) {
  if (typeof store.sessionSyncMeta === 'function') {
    const m = await store.sessionSyncMeta();
    if (m instanceof Map) return m;
    if (Array.isArray(m)) return new Map(m.map((r) => [r.session_id, r]));
  }
  const fps = await store.fingerprints();
  const out = new Map();
  for (const [k, v] of fps) out.set(k, { session_id: k, fingerprint: v });
  return out;
}

async function writeSyncMeta(store, metaObj) {
  if (typeof store.setMetas === 'function') { await store.setMetas(metaObj); return; }
  for (const [k, v] of Object.entries(metaObj)) await store.setMeta(k, String(v));
}

export async function sync(store, source, opts = {}) {
  const t0 = Date.now();
  const knownMeta = await readSyncMeta(store);
  const entries = await source.list({ known: knownMeta });
  const seen = new Set();
  let added = 0, updated = 0, appended = 0, skipped = 0, failed = 0, partial = 0, statTouched = 0;
  const failures = [];

  for (const entry of entries) {
    let row = knownMeta.get(entry.dirId);
    const statKey = entry.statKey ?? (entry.size != null && entry.mtimeMs != null ? `${entry.size}:${entry.mtimeMs}` : null);
    const rowStatKey = row?.stat_key ?? row?.statKey;
    const rowPrefixEarly = row ? (row.prefix_hash ?? row.prefixHash) : undefined;

    // 1) stat 快筛：size+mtime 与库内完全一致 → 免读免哈希直接跳过
    if (row && statKey && rowStatKey === statKey) {
      seen.add(entry.dirId);
      skipped++;
      continue;
    }
    // 2) 文件内容 sha256 已在 list 阶段获得且与库内指纹一致（典型纯 touch mtime）：只更新 stat_key，不动 docs
    if (row && entry.contentHash && row.fingerprint && entry.contentHash === row.fingerprint) {
      if (typeof store.updateSessionStatKey === 'function') {
        await store.updateSessionStatKey(entry.dirId, statKey, entry.contentHash);
        if (rowStatKey !== statKey) statTouched++;
      }
      seen.add(entry.dirId);
      skipped++;
      continue;
    }
    // 3) 旧测试替身：无 statKey 仅给 fingerprint 且相等 → skipped
    if (row && !statKey && entry.fingerprint != null && row.fingerprint === entry.fingerprint) {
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
    const id = data.header?.id ?? entry.dirId;
    seen.add(id);
    if (id !== entry.dirId) row = knownMeta.get(id) ?? row;
    const events = Array.isArray(data.events) ? data.events : [];
    const fullHash = hashEventPrefix(data.header, events, events.length);
    const titleVal = data.title === undefined ? (row?.title ?? null) : data.title;
    const headerMeta = {
      sessionId: id,
      cwd: data.header.cwd ?? '',
      createdAt: data.header.createdAt ?? 0,
      parentSession: data.header.parentSession ?? '',
      delegationDepth: delegationForHeader(data.header),
      origin: data.header.origin,
      title: titleVal,
      fingerprint: entry.contentHash ?? data.contentHash ?? data.fingerprint ?? null,
      statKey: statKey ?? row?.stat_key ?? row?.statKey ?? null,
      eventCount: events.length,
      prefixHash: fullHash,
      partial: data.partial ? 1 : 0,
    };

    const rowCount = row ? Number(row.event_count ?? row.eventCount) : -1;
    const rowPrefix = row ? (row.prefix_hash ?? row.prefixHash) : undefined;
    const sameEvents = !!(row && Number.isInteger(rowCount) && rowCount === events.length
      && typeof rowPrefix === 'string' && rowPrefix.length > 0 && rowPrefix === fullHash);
    const legacySame = !!(row && !rowPrefix && row.fingerprint && headerMeta.fingerprint && row.fingerprint === headerMeta.fingerprint);
    if (row && (sameEvents || legacySame)) {
      if (typeof store.updateSessionMeta === 'function') await store.updateSessionMeta(headerMeta);
      if (typeof store.updateSessionStatKey === 'function' && headerMeta.statKey) {
        await store.updateSessionStatKey(id, headerMeta.statKey, headerMeta.fingerprint);
      }
      seen.add(id);
      skipped++;
      continue;
    }

    // 增量 append：新事件更多且前 oldEventCount 条前缀哈希完全一致（含 partial 边界由前缀哈希实证）
    const canAppend = !!row && typeof store.appendSession === 'function'
      && Number.isInteger(rowCount) && rowCount >= 0
      && events.length > rowCount
      && typeof rowPrefix === 'string' && rowPrefix.length > 0
      && hashEventPrefix(data.header, events, rowCount) === rowPrefix;

    if (canAppend) {
      const allBuilt = buildDocs(events); // 全量 buildDocs 以正确配对跨边界 tool/call ↔ tool/result
      const tailSeqs = new Set(events.slice(rowCount).map((e, idx) => e.seq ?? (rowCount + idx)));
      const newDocs = allBuilt.filter((d) => d.seq !== -1 && tailSeqs.has(d.seq));
      await store.appendSession(headerMeta, newDocs);
      appended++;
      updated++;
    } else {
      const docs = buildDocs(events);
      await store.replaceSession(headerMeta, docs);
      if (knownMeta.has(id)) updated++; else added++;
    }
    if (data.partial) partial++;
    if (opts.onProgress && (added + updated) % (opts.batchSize ?? 20) === 0) {
      opts.onProgress({ added, updated, skipped, failed, done: seen.size, total: entries.length });
    }
  }

  let removed = 0;
  for (const id of knownMeta.keys()) {
    if (!seen.has(id)) { await store.removeSession(id); removed++; }
  }

  if (!opts.skipBackfill && (await store.getMeta('originGateBackfillV1')) !== '1') {
    const records = await collectSessionHeaders(source, entries, opts);
    if (records) {
      await store.backfillOriginGate(records);
      await store.setMeta('originGateBackfillV1', '1');
    }
  }

  const elapsedMs = Date.now() - t0;
  await writeSyncMeta(store, {
    lastSyncAt: Date.now(),
    totalSessions: entries.length,
    lastSyncMs: elapsedMs,
    partialSessions: partial,
  });
  return { added, updated, appended, removed, skipped, failed, partial, statTouched, total: entries.length, elapsedMs, failures };
}
