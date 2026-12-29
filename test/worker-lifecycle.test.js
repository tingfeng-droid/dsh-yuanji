import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createWorkerStore } from '../src/worker-store.js';
import { RecallStore } from '../src/store.js';
import { ensureToolStub, makeTempDir, makeMockCtx, makeMemorySource, findTool, REPO_ROOT } from './helpers/env.mjs';

ensureToolStub();
const pluginMod = await import('../src/plugin.js');

test('Worker Store 独占 DatabaseSync：RPC 读写/search 可用，主线程无 store.db，close 后 threadId=-1', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'w.sqlite');
  const wc = createWorkerStore({ dbPath });
  assert.ok(wc.threadId > 0, 'Worker 线程应已创建');
  t.after(async () => { await wc.close({ timeoutMs: 1000 }); });

  await wc.store.replaceSession(
    { sessionId: 'wS1', cwd: 'C:/w', createdAt: 1, title: 'Worker会话', eventCount: 1, fingerprint: 'f1' },
    [{ seq: 1, type: 'user/message', time: 1000, text: 'workerThreadOnlyKeyword 命中正文' }],
  );
  assert.equal(wc.store.db, undefined, '主线程 store 代理不得暴露/持有 DatabaseSync');

  const meta = await wc.store.sessionSyncMeta();
  assert.ok(meta instanceof Map && meta.get('wS1')?.event_count === 1);

  const sr = await wc.runSearch({ query: 'workerThreadOnlyKeyword' });
  assert.equal(sr.total, 1);
  assert.equal(sr.hits[0].sessionId, 'wS1');

  await wc.close();
  assert.equal(wc.threadId, -1, 'close 后 Worker 必须已退出（threadId=-1）');
  // Worker 退出后同路径可由本地库正常打开写，无残留写连接抢占
  const local = new RecallStore(dbPath);
  t.after(() => { try { local.close(); } catch {} });
  local.setMeta('afterCloseCheck', 'ok');
  assert.equal(local.getMeta('afterCloseCheck'), 'ok');
  assert.equal(local.counts().sessions, 1);
  local.close();
});

test('plugin 默认 Worker 模式：端到端同步+搜索/list，dispose 关闭库并可安全删除目录', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'index.sqlite');
  const items = [
    { header: { id: 'pW1', cwd: 'C:\\w', createdAt: 1000 }, title: 'Worker插件会话', fingerprint: 'fp1',
      events: [{ type: 'user/message', seq: 1, time: 1000, data: { content: [{ type: 'text', text: 'pluginWorkerKw 正文' }] } }] },
  ];
  const ctx = makeMockCtx();
  const cleanup = pluginMod.apply(ctx, { dbPath, source: makeMemorySource(items), useWorker: true, autoSync: true });
  const st = findTool(ctx, 'yuanji_search');
  const lt = findTool(ctx, 'yuanji_list');

  let found = false;
  for (let i = 0; i < 60; i++) {
    const r = await st.execute({ query: 'pluginWorkerKw' }, {});
    try { if (JSON.parse(r.content).total >= 1) { found = true; break; } } catch {}
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.ok(found, 'Worker 模式下 yuanji_search 应检索到已同步会话');
  const lr = await lt.execute({}, {});
  assert.ok(lr.content.includes('[pW1]'), 'yuanji_list 在 Worker 模式下正常返回会话行');

  const t0 = Date.now();
  await cleanup();
  assert.ok(Date.now() - t0 < 3000, 'dispose 本身应快速完成');

  // Worker 已关闭库句柄，主进程重开读到已落盘数据
  const reopened = new RecallStore(dbPath);
  assert.equal(reopened.counts().sessions, 1);
  reopened.close();
});

async function runChildUntilNaturalExit(mode, dir) {
  const childScript = path.join(REPO_ROOT, 'test', 'helpers', 'worker-child.mjs');
  const child = spawn(process.execPath, [childScript, mode, dir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  let disposeAt = null;
  let disposedStartLogged = false;

  return await new Promise((resolve, reject) => {
    let settled = false;
    let overallTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`子进程在 DISPOSE_START 前超时未进入 dispose，mode=${mode}\nstdout=${stdout}\nstderr=${stderr}`));
    }, 12000);

    const onData = (chunk) => {
      stdout += chunk.toString('utf8');
      if (!disposedStartLogged && stdout.includes('DISPOSE_START')) {
        disposedStartLogged = true;
        disposeAt = Date.now();
        clearTimeout(overallTimer);
        overallTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill('SIGKILL'); } catch {}
          reject(new Error(`dispose 后 5 秒内进程未自然退出（未关 Worker/库/定时器泄漏），mode=${mode}\nstdout=${stdout}\nstderr=${stderr}`));
        }, 5000);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      reject(err);
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      if (code !== 0) {
        reject(new Error(`子进程非零退出 code=${code} signal=${signal}, mode=${mode}\nstdout=${stdout}\nstderr=${stderr}`));
        return;
      }
      resolve({ stdout, stderr, disposeElapsedMs: disposeAt != null ? Date.now() - disposeAt : -1 });
    });
  });
}

test('Worker 模式子进程卸载后自然退出（≤5s，不显式 process.exit）：普通同步后', { timeout: 20000 }, async (t) => {
  const dir = makeTempDir(t);
  const r = await runChildUntilNaturalExit('normal', path.join(dir, 'c1'));
  assert.ok(r.stdout.includes('DISPOSE_DONE'), `dispose 必须执行完毕: ${r.stdout}`);
  assert.ok(r.disposeElapsedMs >= 0 && r.disposeElapsedMs < 5000, `退出耗时超 5s: ${r.disposeElapsedMs}ms`);
  const check = new RecallStore(path.join(dir, 'c1', 'index.sqlite'));
  t.after(() => { try { check.close(); } catch {} });
  assert.equal(check.counts().sessions, 2, '在途正常完成后关闭，库内数据已落盘');
  check.close();
});

test('Worker 模式子进程 ctx.emitDispose 路径自然退出（≤5s）', { timeout: 20000 }, async (t) => {
  const dir = makeTempDir(t);
  const r = await runChildUntilNaturalExit('event', path.join(dir, 'c2'));
  assert.ok(r.stdout.includes('DISPOSE_DONE'));
  assert.ok(r.disposeElapsedMs >= 0 && r.disposeElapsedMs < 5000, `退出耗时超 5s: ${r.disposeElapsedMs}ms`);
});

test('Worker 模式在途 sync 中 dispose：清 interval、等待/超时收尾后 ≤5s 自然退出', { timeout: 20000 }, async (t) => {
  const dir = makeTempDir(t);
  const r = await runChildUntilNaturalExit('inflight', path.join(dir, 'c3'));
  assert.ok(r.stdout.includes('DISPOSE_DONE'), `在途 dispose 必须执行完成: ${r.stdout}`);
  assert.ok(r.disposeElapsedMs >= 0 && r.disposeElapsedMs < 5000, `在途 dispose 退出耗时超 5s: ${r.disposeElapsedMs}ms`);
});
