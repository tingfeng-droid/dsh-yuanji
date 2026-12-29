import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { RecallStore } from '../src/store.js';
import { search } from '../src/search.js';
import { sync } from '../src/sync.js';
import { isSubagentSession } from '../src/session-gate.js';
import { createToolExecutors } from '../src/tools.js';
import { makeTempDir, makeMockCtx, makeMemorySource, msgEvent } from './helpers/env.mjs';

test('isSubagentSession 判定：origin subagent 或 depth>0，普通 fork 不算', () => {
  assert.equal(isSubagentSession({ origin: 'subagent', delegationDepth: 0 }), true);
  assert.equal(isSubagentSession({ origin: 'subagent', delegationDepth: 2 }), true);
  assert.equal(isSubagentSession({ delegationDepth: 1 }), true);
  assert.equal(isSubagentSession({ parentSession: 'p1', origin: 'rewind', delegationDepth: 0 }), false);
  assert.equal(isSubagentSession({ parentSession: 'p1', delegationDepth: 0 }), false);
  assert.equal(isSubagentSession(null), false);
});

test('子代理门禁：origin=subagent depth=0 默认 search/list 排除、read/restore 拦截与放行', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());

  const secretRaw = 'sk-' + 'z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6l5K4j3H2';
  const fixtures = {
    sub0: {
      session: { id: 'sub0', origin: 'subagent', delegationDepth: 0, cwd: '/w', createdAt: 1000 },
      title: '子代理0',
      events: [msgEvent(1, 'user/message', `子代理普通内容 subGateKw ${secretRaw}`)],
    },
    fork1: {
      session: { id: 'fork1', origin: 'rewind', parentSession: 'main1', delegationDepth: 0, cwd: '/w', createdAt: 2000 },
      title: '普通分叉',
      events: [msgEvent(1, 'user/message', '普通 fork 的 subGateKw 正文')],
    },
    normal1: {
      session: { id: 'normal1', origin: 'side', parentSession: '', delegationDepth: 0, cwd: '/w', createdAt: 3000 },
      title: '普通会话',
      events: [msgEvent(1, 'user/message', `正常会话 subGateKw ${secretRaw}`)],
    },
  };
  for (const [id, f] of Object.entries(fixtures)) {
    store.replaceSession({
      sessionId: id, cwd: f.session.cwd, createdAt: f.session.createdAt,
      parentSession: f.session.parentSession ?? '', delegationDepth: 0, origin: f.session.origin,
      title: f.title, fingerprint: `fp-${id}`, eventCount: f.events.length, partial: false,
    }, [{ seq: 1, type: 'user/message', time: 1000, text: f.events[0].data.content[0].text }]);
  }
  await store.setMeta('totalSessions', 3);

  // 写库 delegation_depth 对 origin=subagent 至少 1
  const rows = store.db.prepare('SELECT session_id, delegation_depth FROM sessions ORDER BY session_id').all();
  assert.equal(rows.find((r) => r.session_id === 'sub0').delegation_depth, 1);

  const rSearch = await search(store, { query: 'subGateKw' });
  assert.deepEqual(rSearch.hits.map((h) => h.sessionId).sort(), ['fork1', 'normal1']);

  const ctx = makeMockCtx(fixtures);
  const execs = createToolExecutors({ store, ctx, searchFn: (o) => search(store, o) });

  const listDef = await execs.yuanji_list({}, {});
  assert.ok(!listDef.content.includes('[sub0]'));
  assert.ok(listDef.content.includes('[fork1]'), '普通 fork 不应被 list 误伤');

  // read 默认拒 sub0
  const rReadDeny = await execs.yuanji_read({ sessionId: 'sub0' }, {});
  assert.match(rReadDeny.content, /子代理会话/);
  assert.ok(!rReadDeny.content.includes(secretRaw));
  const rReadAllow = await execs.yuanji_read({ sessionId: 'sub0', includeSubagents: true }, {});
  assert.ok(rReadAllow.content.includes('子代理普通内容'));
  assert.ok(!rReadAllow.content.includes(secretRaw), 'read 出口仍须打码');

  // restore 未开 includeSubagents 即使 confirmUnmasked=true 也拒
  const rRestoreDeny = await execs.yuanji_restore({ sessionId: 'sub0', seq: 1, confirmUnmasked: true }, {});
  assert.match(rRestoreDeny.content, /子代理会话/);
  assert.ok(!rRestoreDeny.content.includes(secretRaw));

  // includeSubagents=true 后走其余门控成功返回明文
  const rRestoreOk = await execs.yuanji_restore({ sessionId: 'sub0', seq: 1, confirmUnmasked: true, includeSubagents: true }, {});
  assert.ok(rRestoreOk.content.includes(secretRaw), '显式授权后回源应还原原文');

  // 普通 fork read/restore 不被误伤
  assert.ok(!(await execs.yuanji_read({ sessionId: 'fork1' }, {})).content.includes('子代理会话，默认不读取'));
  assert.ok((await execs.yuanji_restore({ sessionId: 'fork1', seq: 1, confirmUnmasked: true }, {})).content.includes('普通 fork'));
});

test('yuanji_restore 全部门控失败关闭矩阵', async (t) => {
  const store = new RecallStore(path.join(makeTempDir(t), 'db.sqlite'));
  t.after(() => store.close());
  const secretRaw = 'sk-' + 'RestoreGateTest1234567890abcdefABCDEF';
  const fixtures = {
    normal: { session: { id: 'normal', delegationDepth: 0 }, title: '正常', events: [msgEvent(1, 'user/message', secretRaw)] },
    priv: { session: { id: 'priv', delegationDepth: 0 }, title: '【私密】我的会话', events: [msgEvent(1, 'user/message', secretRaw)] },
    titleFail: { session: { id: 'titleFail', delegationDepth: 0 }, title: '', titleThrows: true, events: [msgEvent(1, 'user/message', secretRaw)] },
    headMissing: { session: { id: 'headMissing', delegationDepth: 0 }, title: '无头', missingHeader: true, events: [msgEvent(1, 'user/message', secretRaw)] },
    evMissing: { session: { id: 'evMissing', delegationDepth: 0 }, title: '事件异常', events: null },
  };
  const ctx = makeMockCtx(fixtures);
  const execs = createToolExecutors({ store, ctx, searchFn: async () => ({ hits: [] }) });

  const assertNoSecret = (r) => assert.ok(!r.content.includes(secretRaw), `泄露了明文密钥: ${r.content}`);

  assertNoSecret(await execs.yuanji_restore({ sessionId: 'normal', seq: 1 }, {}));
  assertNoSecret(await execs.yuanji_restore({ sessionId: 'normal', seq: 1, confirmUnmasked: false }, {}));
  assertNoSecret(await execs.yuanji_restore({ sessionId: 'normal', seq: 1, confirmUnmasked: 'true' }, {}));
  assertNoSecret(await execs.yuanji_restore({ sessionId: 'priv', seq: 1, confirmUnmasked: true }, {}));
  assertNoSecret(await execs.yuanji_restore({ sessionId: 'titleFail', seq: 1, confirmUnmasked: true }, {}));
  assertNoSecret(await execs.yuanji_restore({ sessionId: 'headMissing', seq: 1, confirmUnmasked: true }, {}));
  assertNoSecret(await execs.yuanji_restore({ sessionId: 'evMissing', seq: 1, confirmUnmasked: true }, {}));
  assertNoSecret(await execs.yuanji_restore({ sessionId: '', seq: 1, confirmUnmasked: true }, {}));
  assertNoSecret(await execs.yuanji_restore({ sessionId: 'normal', seq: NaN, confirmUnmasked: true }, {}));

  const noSeq = await execs.yuanji_restore({ sessionId: 'normal', seq: 99, confirmUnmasked: true }, {});
  assert.match(noSeq.content, /未找到 seq=99/);
  assertNoSecret(noSeq);
});

test('存量 origin=subagent delegation_depth=0 一次性补正（originGateBackfillV1 幂等）', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());

  // 模拟库内已有存量行 delegation_depth=0（绕过 replaceSession 直接 SQL 写入模拟历史行）
  store.db.prepare(`INSERT INTO sessions(session_id, cwd, created_at, parent_session, delegation_depth, title, fingerprint, event_count, doc_count, indexed_at, partial)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('legacySub', '/w', 1000, '', 0, '存量代理', 'fp-sub', 1, 1, 1000, 0);
  store.db.prepare(`INSERT INTO sessions(session_id, cwd, created_at, parent_session, delegation_depth, title, fingerprint, event_count, doc_count, indexed_at, partial)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('legacyFork', '/w', 1001, 'main', 0, '存量fork', 'fp-fork', 1, 1, 1001, 0);

  const items = [
    { header: { id: 'legacySub', cwd: '/w', createdAt: 1000, origin: 'subagent', delegationDepth: 0 }, title: '存量代理', fingerprint: 'fp-sub', events: [msgEvent(1, 'user/message', 'body')] },
    { header: { id: 'legacyFork', cwd: '/w', createdAt: 1001, parentSession: 'main', delegationDepth: 0 }, title: '存量fork', fingerprint: 'fp-fork', events: [msgEvent(1, 'user/message', 'body')] },
  ];
  const source = makeMemorySource(items);
  const r1 = await sync(store, source, {
    listSessionRecords: async () => [
      { header: items[0].header }, { header: items[1].header },
    ],
  });
  assert.equal(r1.skipped, 2, '指纹未变不重读正文');
  assert.equal(store.db.prepare('SELECT delegation_depth FROM sessions WHERE session_id=?').get('legacySub').delegation_depth, 1);
  assert.equal(store.db.prepare('SELECT delegation_depth FROM sessions WHERE session_id=?').get('legacyFork').delegation_depth, 0);
  assert.equal(await store.getMeta('originGateBackfillV1'), '1');

  // 二次 sync 不再重复补正（手动改回 0 后保持 0，证明只跑一次）
  store.db.prepare('UPDATE sessions SET delegation_depth = 0 WHERE session_id = ?').run('legacySub');
  await sync(store, source, { listSessionRecords: async () => [{ header: items[0].header }] });
  assert.equal(store.db.prepare('SELECT delegation_depth FROM sessions WHERE session_id=?').get('legacySub').delegation_depth, 0);
});

test('私密标记、null 标题在 search 结果中失败关闭', async (t) => {
  const store = new RecallStore(path.join(makeTempDir(t), 'db.sqlite'));
  t.after(() => store.close());
  store.replaceSession({ sessionId: 'p1', title: '[私密] 客户', cwd: '', createdAt: 1, eventCount: 1 }, [{ seq: 1, type: 'user/message', time: 1, text: 'privacyKw' }]);
  store.replaceSession({ sessionId: 'n1', title: null, cwd: '', createdAt: 1, eventCount: 1 }, [{ seq: 1, type: 'user/message', time: 1, text: 'privacyKw' }]);
  store.replaceSession({ sessionId: 'ok1', title: '正常', cwd: '', createdAt: 1, eventCount: 1 }, [{ seq: 1, type: 'user/message', time: 1, text: 'privacyKw' }]);
  const r = await search(store, { query: 'privacyKw' });
  assert.deepEqual(r.hits.map((h) => h.sessionId), ['ok1']);
  assert.equal(r.privacy.hidden, 1);
  assert.equal(r.privacy.unreadable, 1);
});
