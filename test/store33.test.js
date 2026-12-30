import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { RecallStore } from '../src/store.js';
import { search } from '../src/search.js';
import { makeTempDir } from './helpers/env.mjs';

const APP_ID = 0x52434c4c;

function seed(store, id, docs, title = `T-${id}`) {
  store.replaceSession({
    sessionId: id, cwd: 'C:\\w', createdAt: 1700000000000, title, fingerprint: `fp-${id}`,
    eventCount: docs.length, partial: false,
  }, docs);
}

test('schema 33 结构：contentless_delete、docs 无 token_text、idx_docs_session(session_id,seq)、无触发器', (t) => {
  const store = new RecallStore(path.join(makeTempDir(t), 'db.sqlite'));
  t.after(() => store.close());
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 33);
  assert.equal(store.db.prepare('PRAGMA application_id').get().application_id, APP_ID);

  const cols = store.db.prepare('PRAGMA table_info(docs)').all().map((c) => c.name);
  assert.deepEqual(cols, ['rowid', 'session_id', 'seq', 'type', 'time', 'raw_text'], `docs 列不符: ${cols}`);

  const ftsRow = store.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'docs_fts'").get();
  assert.match(ftsRow.sql, /contentless_delete\s*=\s*1/i);
  assert.match(ftsRow.sql, /content\s*=\s*''/i);
  assert.match(ftsRow.sql, /tokenize\s*=\s*'unicode61'/i);

  const trig = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all();
  assert.equal(trig.length, 0, '不应存在 docs 触发器');

  const idx = store.db.prepare("PRAGMA index_list(docs)").all().find((r) => r.name === 'idx_docs_session');
  assert.ok(idx, 'idx_docs_session 索引应存在');
  const idxCols = store.db.prepare("PRAGMA index_info(idx_docs_session)").all().map((r) => r.name);
  assert.deepEqual(idxCols, ['session_id', 'seq']);
});

test('replace/append/remove 后 docs_fts 零幽灵残留（直接 FTS MATCH + rowid 集合一致 + search）', async (t) => {
  const store = new RecallStore(path.join(makeTempDir(t), 'db.sqlite'));
  t.after(() => store.close());
  const checkRowidBijection = () => {
    const dIds = store.db.prepare('SELECT rowid FROM docs').all().map((r) => r.rowid).sort((a, b) => a - b);
    const fIds = store.db.prepare('SELECT rowid FROM docs_fts').all().map((r) => r.rowid).sort((a, b) => a - b);
    assert.deepEqual(fIds, dIds, 'docs_fts rowid 集合必须与 docs 完全一致（无幽灵/无缺失）');
  };

  seed(store, 'sGhost', [{ seq: 1, type: 'user/message', time: 1, text: `包含幽灵标记 ghostAlphaMark999 的正文 ${'行'.repeat(20)}` }]);
  assert.equal((await search(store, { query: 'ghostAlphaMark999' })).hits.length, 1);
  checkRowidBijection();

  // 替换同会话为不含旧词的新内容 → 旧词 FTS 直查与 search 都必须为 0
  seed(store, 'sGhost', [{ seq: 1, type: 'user/message', time: 2, text: '全新内容 freshZebraToken111' }]);
  const directFts = store.db.prepare('SELECT count(*) AS c FROM docs_fts WHERE docs_fts MATCH ?').get('"ghostalphamark999"').c;
  assert.equal(Number(directFts), 0, 'replace 后旧 token 在 docs_fts 直查仍残留（幽灵数据）');
  assert.equal((await search(store, { query: 'ghostAlphaMark999' })).hits.length, 0);
  assert.equal((await search(store, { query: 'freshZebraToken111' })).hits.length, 1);
  checkRowidBijection();

  // append 增新行
  store.appendSession({ sessionId: 'sGhost', cwd: 'C:\\w', createdAt: 1700000000000, title: 'T-sGhost', eventCount: 2, fingerprint: 'fp2', prefixHash: 'ph2' },
    [{ seq: 2, type: 'user/message', time: 3, text: 'append 新段 appendOnlyWord777' }]);
  checkRowidBijection();
  assert.equal((await search(store, { query: 'appendOnlyWord777' })).hits.length, 1);

  // remove 清空
  store.removeSession('sGhost');
  checkRowidBijection();
  assert.equal(store.db.prepare('SELECT count(*) AS c FROM docs_fts').get().c, 0);
  assert.equal((await search(store, { query: 'freshZebraToken111' })).hits.length, 0);
});

test('旧 schema 32 文件自动清空重建为 33；外来 application_id 拒开且不毁表', (t) => {
  const dir = makeTempDir(t);
  // 1) 手工造一个 schema 32 老库（含 token_text 列与旧数据）
  const p32 = path.join(dir, 'old32.sqlite');
  const raw = new DatabaseSync(p32);
  raw.exec(`
    PRAGMA application_id = ${APP_ID};
    PRAGMA user_version = 32;
    CREATE TABLE sessions(session_id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE docs(rowid INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, seq INTEGER, type TEXT, time INTEGER, raw_text TEXT, token_text TEXT);
    CREATE VIRTUAL TABLE docs_fts USING fts5(token_text, content='docs', content_rowid='rowid');
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO sessions VALUES('oldS', 'old title');
    INSERT INTO docs VALUES(1, 'oldS', 1, 'user/message', 1, 'ghostOldData', 'ghostolddata');
    INSERT INTO docs_fts(rowid, token_text) VALUES(1, 'ghostolddata');
  `);
  raw.close();

  const migrated = new RecallStore(p32);
  t.after(() => { try { migrated.close(); } catch {} });
  assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, 33);
  assert.equal(migrated.counts().sessions, 0, '32→33 重建后旧 sessions 应清空');
  assert.equal(migrated.counts().docs, 0, '32→33 重建后旧 docs 应清空');
  assert.ok(!migrated.db.prepare('PRAGMA table_info(docs)').all().some((c) => c.name === 'token_text'));
  migrated.replaceSession({ sessionId: 'newS', title: '新', createdAt: 1, eventCount: 1 }, [{ seq: 1, type: 'user/message', time: 1, text: '新词 33 版本内容' }]);
  assert.equal(migrated.counts().sessions, 1);
  migrated.close();

  // 2) 外来库 application_id 非本插件 → 抛错且原表原数据分毫不动
  const pForeign = path.join(dir, 'foreign.sqlite');
  const fRaw = new DatabaseSync(pForeign);
  fRaw.exec("PRAGMA application_id = 123456789; PRAGMA user_version = 9; CREATE TABLE keep_me(x TEXT); INSERT INTO keep_me VALUES('precious');");
  fRaw.close();
  assert.throws(() => new RecallStore(pForeign), /foreign database/);
  const fCheck = new DatabaseSync(pForeign);
  t.after(() => fCheck.close());
  assert.equal(fCheck.prepare('SELECT x FROM keep_me').get().x, 'precious');
  assert.equal(fCheck.prepare('PRAGMA application_id').get().application_id, 123456789);
  assert.ok(fs.existsSync(pForeign));
});

test('外来 application_id 拒开：句柄立即释放、文件 SHA256 字节零改动、无 WAL/SHM 残留；非 SQLite 损坏文件同样释放句柄', (t) => {
  const dir = makeTempDir(t);
  const pForeign = path.join(dir, 'foreign-strict.sqlite');
  const fRaw = new DatabaseSync(pForeign);
  fRaw.exec("PRAGMA journal_mode = DELETE; PRAGMA application_id = 123456789; PRAGMA user_version = 9; CREATE TABLE keep_me(x TEXT); INSERT INTO keep_me VALUES('precious');");
  fRaw.close();

  const sha256Of = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const beforeHash = sha256Of(pForeign);

  assert.throws(() => new RecallStore(pForeign), /foreign database/);
  // 1) 文件字节逐字节未变（拒开前未执行 journal_mode=WAL 等任何写操作）
  assert.equal(sha256Of(pForeign), beforeHash, '外来库主文件字节不得有任何改动');
  assert.equal(fs.existsSync(`${pForeign}-wal`), false, '不得在外来库上残留 -wal');
  assert.equal(fs.existsSync(`${pForeign}-shm`), false, '不得在外来库上残留 -shm');

  // 2) Windows 下句柄若未释放，rename/rm 会直接报 EBUSY/EPERM
  const pRenamed = path.join(dir, 'foreign-renamed.sqlite');
  fs.renameSync(pForeign, pRenamed);
  assert.equal(fs.existsSync(pForeign), false);
  assert.equal(fs.existsSync(pRenamed), true);
  const check = new DatabaseSync(pRenamed);
  t.after(() => { try { check.close(); } catch {} });
  assert.equal(check.prepare('SELECT x FROM keep_me').get().x, 'precious');
  assert.equal(check.prepare('PRAGMA application_id').get().application_id, 123456789);
  check.close();
  fs.rmSync(pRenamed, { force: true });

  // 3) 非 SQLite 垃圾文件：构造中 SQL 报错也必须关闭已打开的句柄
  const pBad = path.join(dir, 'garbage.sqlite');
  fs.writeFileSync(pBad, Buffer.from('THIS IS NOT A SQLITE DATABASE FILE AT ALL. '.repeat(20)));
  assert.throws(() => new RecallStore(pBad));
  fs.renameSync(pBad, path.join(dir, 'garbage-moved.sqlite'));
  assert.equal(fs.existsSync(pBad), false, '抛错后句柄必须已释放可立即重命名');
});
