// dsh-yuanji（原迹）— DSH 宿主插件入口（仅宿主侧，无前端半边）。
// 旁路持久索引 + 中文双字滑窗召回 + 子串兜底 + 可选语义增强（默认关闭）。官方包零改动。
// 四个只读工具：yuanji_search / yuanji_read / yuanji_list / yuanji_restore。
// 索引库默认路径保持 ~/.dsh/recall/index.sqlite；插件内部 name='yuanji'。
// 默认通过 Worker 线程持有唯一 DatabaseSync 连接执行 search/store 写读；dispose 清定时器、等待在途 sync、关闭 Worker/库。

import path from 'node:path';
import os from 'node:os';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { RecallStore } from './store.js';
import { FileSessionSource } from './source-file.js';
import { ServiceSessionSource } from './source-service.js';
import { sync } from './sync.js';
import { search } from './search.js';
import { buildToolSpecs, createToolExecutors, OUTPUT } from './tools.js';
import { createWorkerStore } from './worker-store.js';
import { getSharedSemanticEngine, closeAllSemanticEngines } from './semantic.js';

export const name = 'yuanji';
export const inject = ['tools', 'sessionQuery'];

function clampInt(v, def, max) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : def;
}

function bounded(promise, ms, fallbackValue) {
  let t;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallbackValue),
    new Promise((resolve) => { t = setTimeout(() => resolve(fallbackValue), ms); t.unref?.(); }),
  ]).finally(() => clearTimeout(t));
}

export function apply(ctx, config = {}) {
  const dbPath = config.dbPath ?? path.join(os.homedir(), '.dsh', 'recall', 'index.sqlite');
  const intervalMs = clampInt(config.syncIntervalMs, 60000, 3600000);

  let localStore = null;
  let workerClient = null;
  let store; // 同步层使用的 store 接口（本实例或 Worker 代理）
  if (config.store) {
    store = config.store;
  } else if (config.useWorker !== false) {
    try {
      workerClient = createWorkerStore({ dbPath, semanticConfig: config.semantic });
      store = workerClient.store;
    } catch {
      workerClient = null;
      localStore = new RecallStore(dbPath);
      store = localStore;
    }
  } else {
    localStore = new RecallStore(dbPath);
    store = localStore;
  }

  const source = config.source ?? new ServiceSessionSource(ctx, new FileSessionSource(config.sessionsRoot));

  let syncing = false;
  let disposed = false;
  let cleanupPromise = null;
  let currentSync = Promise.resolve();

  async function runSync() {
    if (syncing || disposed) return;
    syncing = true;
    currentSync = (async () => {
      try {
        await sync(store, source, { listSessionRecords: source?.sq ? () => ctx.sessionQuery.listSessions() : undefined });
        if (!disposed) { try { await bounded(store.setMeta('lastSyncError', ''), 1000, undefined); } catch { /* 库可能已关 */ } }
      } catch (e) {
        if (!disposed) { try { await bounded(store.setMeta('lastSyncError', String(e?.message ?? e).slice(0, 200)), 1000, undefined); } catch { /* 同上 */ } }
      } finally {
        syncing = false;
      }
    })();
    return currentSync;
  }

  if (config.autoSync !== false) runSync();
  const timer = setInterval(runSync, intervalMs);
  timer.unref?.();

  const localSemEngine = !workerClient && config.semantic?.enabled === true
    ? getSharedSemanticEngine({ mainDbPath: dbPath, config: config.semantic })
    : undefined;
  const searchFn = workerClient
    ? (opts) => workerClient.runSearch(opts)
    : (opts) => search(store, { ...opts, semanticConfig: config.semantic, semanticEngine: opts.semanticEngine ?? localSemEngine });
  const executors = createToolExecutors({ store, ctx, searchFn, isDisposed: () => disposed });

  const toolDisposers = [];
  for (const spec of buildToolSpecs()) {
    const reg = ctx.tools.register(defineTool({
      ...spec,
      output: OUTPUT,
      execute: executors[spec.name],
    }));
    if (typeof reg === 'function') toolDisposers.push(reg);
  }

  function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    const cleanupStart = Date.now();
    const BUDGET_MS = clampInt(config.disposeBudgetMs, 4000, 4200); // 总预算 < 5s，给子进程自然退出留余量
    disposed = true;
    clearInterval(timer);

    const runDisposers = async () => {
      for (const d of toolDisposers) { try { await bounded(d(), 300, undefined); } catch { /* 已释放 */ } }
      if (workerClient) {
        await bounded(workerClient.close({ timeoutMs: 1800 }), 2200, undefined);
      }
      if (localStore && !config.store) { try { localStore.close(); } catch { /* 已关 */ } }
    };

    const mainJob = (async () => {
      // 先等在途 sync 落盘，但不超过剩余预算；超时明确标记未落盘状态
      const inFlight = Promise.resolve(currentSync);
      const drained = await bounded(inFlight.then(() => true, () => true), BUDGET_MS - 2300, false);
      if (!drained) {
        // 尽量写未落盘标记；库忙时不强等（本操作本身有界 200ms）
        await bounded(Promise.resolve().then(() => store.setMeta('lastSyncError', 'dispose 超时，在途同步未完整落盘')), 200, undefined);
      }
      await bounded(runDisposers(), BUDGET_MS - (Date.now() - cleanupStart), undefined);
    })();

    cleanupPromise = bounded(mainJob, BUDGET_MS, undefined).then(async () => {
      // 双保险：确保本地 store 已关、worker 已触发 close
      if (localStore && !config.store) { try { localStore.close(); } catch { /* 已关 */ } }
      if (localSemEngine) { try { localSemEngine.close(); } catch { /* 已关 */ } }
    });
    return cleanupPromise;
  }

  try {
    if (typeof ctx.on === 'function') ctx.on('dispose', () => cleanup());
  } catch { /* 非 Cordis mock 或 fiber 已关闭时忽略，返回值 disposer 仍可用 */ }

  return cleanup;
}
