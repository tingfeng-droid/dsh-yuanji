// 主线程侧 Worker Store 客户端：把 store 方法与 search 通过消息 RPC 交给 Worker 线程内独占的 RecallStore。
// close() 幂等：先发 close 消息让 Worker 关闭 SQLite 句柄（FIFO 排在已发写请求之后自然落盘），
// 超时或返回后立即 terminate 兜底并 unref，保证主进程不被残留 Worker 句柄挂住。

import { Worker } from 'node:worker_threads';

const RPC_METHODS = [
  'replaceSession', 'appendSession', 'updateSessionStatKey', 'updateSessionMeta',
  'removeSession', 'backfillOriginGate', 'fingerprints', 'sessionSyncMeta',
  'counts', 'setMeta', 'setMetas', 'getMeta', 'querySessions', 'getDocsByKeys',
  'ftsAll', 'ftsGroups', 'ftsSessions', 'substringSessions', 'substringGroups', 'substringAllMulti',
  'ftsSessionDocs', 'substringSessionDocsAny', 'ftsSessionDocsBatch', 'substringSessionDocsBatch', 'listDocsPage',
];

function sleep(ms) {
  const p = new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
  return p;
}

export function createWorkerStore({ dbPath, semanticConfig, workerEntryUrl }) {
  const entry = workerEntryUrl ?? new URL('./store-worker-entry.js', import.meta.url);
  const worker = new Worker(entry, { workerData: { dbPath, semanticConfig: semanticConfig ?? {} } });
  worker.unref?.();

  let idSeq = 1;
  const pending = new Map();
  let closed = false;
  let closingPromise = null;
  let failedError = null;

  function failAll(err) {
    failedError = failedError ?? err;
    for (const [, p] of pending) p.reject(failedError);
    pending.clear();
  }

  worker.on('message', (msg) => {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'worker rpc failed'));
  });
  worker.on('error', (err) => { failAll(err instanceof Error ? err : new Error(String(err))); });
  worker.on('exit', (code) => { failAll(new Error(`store worker exited (code=${code})`)); });

  function postAndWait(method, args) {
    if (closed) return Promise.reject(new Error('worker store is closed'));
    if (failedError && method !== 'close') return Promise.reject(failedError);
    const id = idSeq++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, method, args });
      } catch (e) {
        pending.delete(id);
        reject(e);
      }
    });
  }

  const store = { isWorkerProxy: true };
  for (const m of RPC_METHODS) store[m] = (...args) => postAndWait(m, args);

  function close(opts = {}) {
    if (closingPromise) return closingPromise;
    const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Math.max(100, Number(opts.timeoutMs)) : 3000;
    closed = true;
    closingPromise = (async () => {
      // 直接发 close（绕过 closed 检查），与排队的 RPC 按 FIFO 顺序在 Worker 内执行完才关库
      const closeAck = new Promise((resolve) => {
        const id = idSeq++;
        pending.set(id, { resolve: () => { pending.delete(id); resolve(true); }, reject: () => { pending.delete(id); resolve(false); } });
        try { worker.postMessage({ id, method: 'close', args: [] }); } catch { resolve(false); }
      });
      const exitPromise = new Promise((resolve) => worker.once('exit', resolve));
      await Promise.race([closeAck, sleep(timeoutMs)]);
      // 兜底 terminate；即便 closeAck 已到，也等 exit 确保 threadId=-1（不占后续测试句柄）
      try { await Promise.race([worker.terminate(), sleep(800)]); } catch { /* 忽略 */ }
      await Promise.race([exitPromise, sleep(500)]);
      failAll(new Error('worker store closed'));
    })();
    return closingPromise;
  }

  return {
    store,
    runSearch: (opts) => postAndWait('search', [opts]),
    close,
    get closed() { return closed; },
    worker,
    get threadId() { return worker.threadId; },
  };
}
