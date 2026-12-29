// Worker 线程入口：在本线程内独占打开 RecallStore（主线程不持有同路径第二个 SQLite 连接交叉写库）。
// 串行消息队列执行 SQL / search，避免并发写交错；close 时关闭库连接并 unref 消息端口自然退出。

import { parentPort, workerData } from 'node:worker_threads';
import { RecallStore } from './store.js';
import { search } from './search.js';
import { getSharedSemanticEngine, closeAllSemanticEngines } from './semantic.js';

const store = new RecallStore(workerData.dbPath);
const semanticConfig = workerData.semanticConfig ?? {};

const ALLOWED = new Set([
  'replaceSession', 'appendSession', 'updateSessionStatKey', 'updateSessionMeta',
  'removeSession', 'backfillOriginGate', 'fingerprints', 'sessionSyncMeta',
  'counts', 'setMeta', 'setMetas', 'getMeta', 'querySessions', 'getDocsByKeys',
  'ftsAll', 'ftsGroups', 'ftsSessions', 'substringSessions', 'substringGroups', 'substringAllMulti',
  'ftsSessionDocs', 'substringSessionDocsAny', 'ftsSessionDocsBatch', 'substringSessionDocsBatch', 'listDocsPage',
]);

let closing = false;

async function handle(msg) {
  const { id, method, args = [] } = msg;
  try {
    if (method === 'close') {
      if (!closing) {
        closing = true;
        try { await closeAllSemanticEngines(); } catch { /* 忽略 */ }
        try { store.close(); } catch { /* 已关 */ }
      }
      parentPort.postMessage({ id, ok: true, result: true });
      parentPort.unref();
      return;
    }
    if (closing) throw new Error('store is closing');
    let result;
    if (method === 'search') {
      const opts = { ...args[0] };
      const semEngine = semanticConfig?.enabled === true
        ? getSharedSemanticEngine({ mainDbPath: workerData.dbPath, config: semanticConfig })
        : undefined;
      result = await search(store, { ...opts, semanticConfig, semanticEngine: opts.semanticEngine ?? semEngine });
    } else if (ALLOWED.has(method) && typeof store[method] === 'function') {
      result = await store[method](...args);
    } else {
      throw new Error(`unknown worker method: ${method}`);
    }
    parentPort.postMessage({ id, ok: true, result });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String(e?.message ?? e) });
  }
}

let queue = Promise.resolve();
parentPort.on('message', (msg) => {
  queue = queue.then(() => handle(msg)).catch(() => {});
});
