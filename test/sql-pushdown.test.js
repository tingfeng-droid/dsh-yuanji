import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { RecallStore } from '../src/store.js';
import { search } from '../src/search.js';
import { createToolExecutors } from '../src/tools.js';
import { makeTempDir, makeMockCtx } from './helpers/env.mjs';

function jsToMs(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

function jsNormCwd(c) {
  return String(c).replace(/[\\/]+$/u, '').toLowerCase();
}

test('querySessions 与 JS 参照筛选 200 组随机差分测试完全一致', (t) => {
  const store = new RecallStore(path.join(makeTempDir(t), 'db.sqlite'));
  t.after(() => store.close());

  const cwds = ['C:/Work/Proj', 'c:\\work\\proj\\', 'C:\\WORK\\PROJ\\\\', 'D:/Other', '/root/Alpha/', '', null];
  const allIds = [];
  const ref = new Map(); // id -> { cwd, created_at, delegation_depth }
  for (let i = 0; i < 60; i++) {
    const id = `sess-${String(i).padStart(3, '0')}`;
    allIds.push(id);
    const cwd = cwds[i % cwds.length];
    const created = 1750000000000 + (i % 17) * 3600000 + i * 1000;
    const depth = i % 4 === 0 ? 2 : (i % 5 === 0 ? 1 : 0);
    ref.set(id, { session_id: id, cwd, created_at: created, delegation_depth: depth });
    store.db.prepare(`INSERT INTO sessions(session_id, cwd, created_at, delegation_depth, title, event_count, doc_count, partial)
      VALUES(?,?,?,?,?,1,1,0)`).run(id, cwd, created, depth, '标题');
  }

  // 确定性伪随机生成 200 组 filter
  let seed = 20261230;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

  for (let iter = 0; iter < 200; iter++) {
    const useCand = rnd() < 0.4;
    const filter = {
      includeSubagents: rnd() < 0.4,
      cwd: rnd() < 0.55 ? pick(cwds.filter(Boolean)) : undefined,
      dateFrom: rnd() < 0.4 ? 1750000000000 + Math.floor(rnd() * 10) * 3600000 : undefined,
      dateTo: rnd() < 0.4 ? (rnd() < 0.5 ? 1750000036000000 : new Date(1750000060000000).toISOString()) : undefined,
      excludeSessionIds: rnd() < 0.5 ? allIds.slice(Math.floor(rnd() * 40), Math.floor(rnd() * 40) + 3).filter(Boolean) : undefined,
      sessionIds: useCand ? allIds.filter(() => rnd() < 0.4) : undefined,
    };
    const got = store.querySessions(filter).map((r) => r.session_id);

    const dFrom = jsToMs(filter.dateFrom);
    const dTo = jsToMs(filter.dateTo);
    const exSet = new Set(filter.excludeSessionIds ?? []);
    const expected = [];
    for (const id of allIds) {
      const r = ref.get(id);
      if (filter.includeSubagents !== true && (r.delegation_depth ?? 0) > 0) continue;
      if (filter.cwd != null && filter.cwd !== '') {
        if (jsNormCwd(r.cwd ?? '') !== jsNormCwd(filter.cwd)) continue;
      }
      if (exSet.has(id)) continue;
      if (dFrom != null && (r.created_at ?? 0) < dFrom) continue;
      if (dTo != null && (r.created_at ?? 0) > dTo) continue;
      if (filter.sessionIds && !filter.sessionIds.includes(id)) continue;
      expected.push(id);
    }
    expected.sort();
    assert.deepEqual(got, expected, `第 ${iter} 组差分不一致 filter=${JSON.stringify(filter)}`);
  }
});

test('search / yuanji_list 热路径无 SELECT * FROM sessions，过滤与候选集在 SQL WHERE 下推', async (t) => {
  const store = new RecallStore(path.join(makeTempDir(t), 'db.sqlite'));
  t.after(() => store.close());
  for (let i = 0; i < 5; i++) {
    store.replaceSession({ sessionId: `s${i}`, title: `标题${i}`, cwd: i === 0 ? 'C:/W' : 'D:/W', createdAt: 1700000000000 + i, eventCount: 1 },
      [{ seq: 1, type: 'user/message', time: 1000 + i, text: i === 0 ? '客户机 C++ 特殊配置' : '普通关键词 ordinaryPushKw' }]);
  }

  const sqlLog = [];
  const origPrepare = store.db.prepare.bind(store.db);
  store.db.prepare = function (sql) {
    sqlLog.push(String(sql));
    return origPrepare(sql);
  };
  try {
    await search(store, { query: 'ordinaryPushKw', cwd: 'd:/w' });
    await search(store, { query: '客户机 C++' }); // 子串路径同样走 querySessions 与限定 sessionIds 的 substringSessionDocsBatch
    const ctx = makeMockCtx();
    const execs = createToolExecutors({ store, ctx, searchFn: (o) => search(store, o) });
    await execs.yuanji_list({ cwd: 'd:/w' }, {});
  } finally {
    store.db.prepare = origPrepare;
  }

  assert.ok(!sqlLog.some((s) => /select\s+\*\s+from\s+sessions/i.test(s)), '发现全表 SELECT * FROM sessions 查询');
  const sessionSelects = sqlLog.filter((s) => /FROM\s+sessions/i.test(s) && /^\s*SELECT\s/i.test(s));
  assert.ok(sessionSelects.length >= 3, '应走 querySessions 查询');
  assert.ok(sessionSelects.every((s) => /\bWHERE\b/i.test(s)), '会话查询必须带 WHERE 下推');
  assert.ok(sessionSelects.some((s) => s.includes('delegation_depth')), '下推 delegation_depth 子代理过滤');
  assert.ok(sessionSelects.some((s) => s.includes('rtrim(lower(COALESCE(cwd')), '下推 cwd 过滤');
  assert.ok(sqlLog.some((s) => s.includes('substringSessionDocs') || /kw_hits/.test(s) && /d\.session_id IN \(/.test(s)),
    'substringSessionDocsBatch SQL 限定在候选 session_id 集合内扫描');
});
