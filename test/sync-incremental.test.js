import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { RecallStore } from '../src/store.js';
import { FileSessionSource } from '../src/source-file.js';
import { search } from '../src/search.js';
import { sync } from '../src/sync.js';
import { makeTempDir, makeMemorySource, msgEvent } from './helpers/env.mjs';

function zframe(obj) {
  return zlib.zstdCompressSync(Buffer.from(JSON.stringify(obj) + '\n'));
}

function writeSessionFile(root, id, events, opts = {}) {
  const dir = path.join(root, 'ws-a', id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  const header = { type: 'session', version: 4, id, createdAt: opts.createdAt ?? 1700000000000, cwd: 'C:\\w', ...(opts.headerExtra ?? {}) };
  const frames = [zframe(header)];
  for (const ev of events) frames.push(zframe(ev));
  if (opts.title !== null) frames.push(zframe({ type: 'session/title', time: 1700000000500, data: { title: opts.title ?? `标题${id}` } }));
  let buf = Buffer.concat(frames);
  if (opts.truncateTailFrame) {
    // 追加一个只写了一半的尾帧模拟未落盘
    const partialFrame = zframe({ type: 'user/message', seq: 999, time: 9, data: { content: [{ type: 'text', text: '未写完尾帧内容' }] } });
    buf = Buffer.concat([buf, partialFrame.subarray(0, Math.max(4, Math.floor(partialFrame.length / 2)))]);
  }
  fs.writeFileSync(file, buf);
  return file;
}

function docSnapshot(store) {
  return store.db.prepare('SELECT rowid, session_id, seq, type, time, raw_text FROM docs ORDER BY rowid').all();
}

test('增量幂等：连续两次 sync 第二次 added=0, updated=0, skipped=全部，跨实例同 stat 免哈希', async (t) => {
  const dir = makeTempDir(t);
  const root = path.join(dir, 'sessions');
  for (let i = 0; i < 4; i++) {
    writeSessionFile(root, `s${i}`, [
      msgEvent(1, 'user/message', `第 ${i} 个会话正文内容 独有词alpha${i}`),
      msgEvent(2, 'assistant/message', '助手答复'),
    ]);
  }
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());

  const r1 = await sync(store, new FileSessionSource(root));
  assert.equal(r1.added, 4);
  assert.equal(r1.skipped, 0);
  const snap1 = docSnapshot(store);

  // 同实例二次 sync（list 阶段 stat 命中缓存）
  const src2 = new FileSessionSource(root);
  let readCalls = 0;
  const origRead = src2.read.bind(src2);
  src2.read = async (e) => { readCalls++; return origRead(e); };
  const r2 = await sync(store, src2);
  assert.equal(r2.added, 0);
  assert.equal(r2.updated, 0);
  assert.equal(r2.appended, 0);
  assert.equal(r2.skipped, 4);
  assert.equal(readCalls, 0, 'stat 未变不应再 read 解压');
  assert.deepEqual(docSnapshot(store), snap1, '二次 sync 不得重写 docs 行');

  // 全新实例（模拟重启）：靠库内 stat_key 直接复用 fingerprint，不重新 hash
  const src3 = new FileSessionSource(root);
  const r3 = await sync(store, src3);
  assert.equal(r3.added, 0);
  assert.equal(r3.updated, 0);
  assert.equal(r3.skipped, 4);
  assert.deepEqual(docSnapshot(store), snap1);
});

test('纯 touch mtime 只更新 stat_key 不重写 docs；随后 stat 快筛跳过', async (t) => {
  const dir = makeTempDir(t);
  const root = path.join(dir, 'sessions');
  const file = writeSessionFile(root, 'sTouch', [msgEvent(1, 'user/message', 'touch 测试内容 touchKw')]);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());

  await sync(store, new FileSessionSource(root));
  const beforeDocs = docSnapshot(store);
  const beforeStatKey = store.db.prepare('SELECT stat_key FROM sessions WHERE session_id=?').get('sTouch').stat_key;

  // 修改 mtime（向前推 10 秒确保整数毫秒不同）
  const newTime = new Date(Date.now() + 10000);
  fs.utimesSync(file, newTime, newTime);
  const afterStatMs = Math.floor(fs.statSync(file).mtimeMs);
  assert.notEqual(afterStatMs, Number(beforeStatKey.split(':')[1]), 'touch 后 mtimeMs 应变化');

  // 用新实例避免内存 hash 缓存干扰，监控写语句
  const storeDb = store.db;
  const writeSqls = [];
  const origPrepare = storeDb.prepare.bind(storeDb);
  storeDb.prepare = function (sql) {
    if (/INSERT INTO docs\b|DELETE FROM docs\b|DELETE FROM docs_fts\b/i.test(sql)) writeSqls.push(sql);
    return origPrepare(sql);
  };
  try {
    const r = await sync(store, new FileSessionSource(root));
    assert.equal(r.added, 0);
    assert.equal(r.updated, 0);
    assert.equal(r.skipped, 1);
    assert.equal(r.statTouched, 1);
  } finally {
    storeDb.prepare = origPrepare;
  }
  assert.deepEqual(writeSqls, [], `touch 不应写 docs 或 docs_fts，实际执行: ${writeSqls.join('; ')}`);
  assert.deepEqual(docSnapshot(store), beforeDocs);
  const afterStatKey = store.db.prepare('SELECT stat_key FROM sessions WHERE session_id=?').get('sTouch').stat_key;
  assert.ok(afterStatKey.endsWith(`:${afterStatMs}`), `stat_key 应更新为新 mtime: ${afterStatKey}`);

  // 再一次 sync 纯 stat 命中跳过（无需再读文件）
  const srcNext = new FileSessionSource(root);
  let reads = 0;
  const origRead = srcNext.read.bind(srcNext);
  srcNext.read = async (e) => { reads++; return origRead(e); };
  const r2 = await sync(store, srcNext);
  assert.equal(r2.skipped, 1);
  assert.equal(reads, 0);
});

test('正常 append 增量：旧 doc rowid 不变，新词入库；rewind 改前文触发 replace 不留旧词', async (t) => {
  const dir = makeTempDir(t);
  const root = path.join(dir, 'sessions');
  const ev = (seq, text) => msgEvent(seq, 'user/message', text);
  writeSessionFile(root, 'sInc', [ev(0, '基础词 baseWordAlpha'), ev(1, '第二段 betaText'), ev(2, '第三段 gammaText')]);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  await sync(store, new FileSessionSource(root));

  const oldRowids = store.db.prepare('SELECT rowid FROM docs WHERE session_id=? AND seq <> -1 ORDER BY seq').all('sInc').map((r) => r.rowid);

  // 正常 append：追加 2 条新事件
  writeSessionFile(root, 'sInc', [
    ev(0, '基础词 baseWordAlpha'), ev(1, '第二段 betaText'), ev(2, '第三段 gammaText'),
    ev(3, '追加新词 appendedFreshDelta'), ev(4, '追加第五段 epsilonTail'),
  ]);
  const rApp = await sync(store, new FileSessionSource(root));
  assert.equal(rApp.appended, 1, `应走 append 增量: ${JSON.stringify(rApp)}`);
  assert.equal(rApp.added, 0);
  const newRowids = store.db.prepare('SELECT rowid FROM docs WHERE session_id=? AND seq <> -1 ORDER BY seq').all('sInc').map((r) => r.rowid);
  assert.deepEqual(newRowids.slice(0, 3), oldRowids, 'append 不得重建旧 docs 行');
  assert.equal((await search(store, { query: 'baseWordAlpha' })).hits.length, 1, '旧词仍在');
  assert.equal((await search(store, { query: 'appendedFreshDelta' })).hits.length, 1, '追加新词可搜到');

  // rewind：修改前部事件文本（含旧词改为新词）且总长增加 → 前缀哈希不匹配必须回退 replace
  writeSessionFile(root, 'sInc', [
    ev(0, '基础词被回滚改成 rewindBrandNewWord99'), ev(1, '第二段 betaText'), ev(2, '第三段 gammaText'),
    ev(3, '追加新词 appendedFreshDelta'), ev(4, '追加第五段 epsilonTail'),
    ev(5, 'rewind 后再追加的 zetaNewSegment'),
  ]);
  const rRew = await sync(store, new FileSessionSource(root));
  assert.equal(rRew.appended, 0, '前缀不一致严禁 append，应回退全量 replace');
  assert.equal((await search(store, { query: 'baseWordAlpha' })).hits.length, 0, 'rewind 后旧词必须消失');
  const directOld = store.db.prepare('SELECT count(*) AS c FROM docs_fts WHERE docs_fts MATCH ?').get('"baseWordAlpha"').c;
  assert.equal(Number(directOld), 0, 'FTS 索引中旧词也应清空');
  assert.equal((await search(store, { query: 'rewindBrandNewWord99' })).hits.length, 1);
  assert.equal((await search(store, { query: 'zetaNewSegment' })).hits.length, 1);
});

test('partial 会话尾帧未写完：前缀一致后续 append 安全合并，partial 标记同步更新', async (t) => {
  const dir = makeTempDir(t);
  const root = path.join(dir, 'sessions');
  const ev = (seq, text) => msgEvent(seq, 'user/message', text);
  const f = writeSessionFile(root, 'sPart', [ev(0, 'pAlpha 词甲'), ev(1, 'pBeta 词乙')], { truncateTailFrame: true });
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  const r1 = await sync(store, new FileSessionSource(root));
  assert.equal(r1.partial, 1);
  assert.equal(store.db.prepare('SELECT partial FROM sessions WHERE session_id=?').get('sPart').partial, 1);

  // 重写为完整 4 帧（前缀 0、1 未变），增量 append 后 partial 变 0
  writeSessionFile(root, 'sPart', [ev(0, 'pAlpha 词甲'), ev(1, 'pBeta 词乙'), ev(2, 'pGamma 完整追加词')], { truncateTailFrame: false });
  const r2 = await sync(store, new FileSessionSource(root));
  assert.equal(r2.appended, 1);
  assert.equal(r2.partial, 0);
  assert.equal(store.db.prepare('SELECT partial FROM sessions WHERE session_id=?').get('sPart').partial, 0);
  assert.equal((await search(store, { query: 'pGamma' })).hits.length, 1);
  assert.ok(fs.existsSync(f));
});

test('仅给 fingerprint 的旧测试替身接口正常兼容', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  const items = [
    { header: { id: 'm1', cwd: '/w', createdAt: 1000 }, title: 'm1', fingerprint: 'v1', events: [msgEvent(1, 'user/message', 'memSourceWord')] },
  ];
  const src = makeMemorySource(items);
  const r1 = await sync(store, src);
  assert.equal(r1.added, 1);
  const r2 = await sync(store, src);
  assert.equal(r2.skipped, 1);
  assert.equal(r2.updated, 0);
  items[0].fingerprint = 'v2';
  items[0].events.push(msgEvent(2, 'user/message', 'memSourceAddedWord'));
  const r3 = await sync(store, src);
  assert.equal(r3.added + r3.updated, 1);
  assert.equal((await search(store, { query: 'memSourceAddedWord' })).hits.length, 1);
});
