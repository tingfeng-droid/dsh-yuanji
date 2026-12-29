// dsh-yuanji（原迹）— DSH 宿主插件入口（仅宿主侧，无前端半边）。
// 旁路持久索引 + 中文双字滑窗召回 + 子串兜底 + 可选语义增强（默认关闭）。官方包零改动。
// 四个只读工具：yuanji_search / yuanji_read / yuanji_list / yuanji_restore。
// 索引库默认路径保持 ~/.dsh/recall/index.sqlite；插件内部 name='yuanji'。

import path from 'node:path';
import os from 'node:os';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { RecallStore } from './store.js';
import { FileSessionSource } from './source-file.js';
import { ServiceSessionSource } from './source-service.js';
import { sync } from './sync.js';
import { search } from './search.js';
import { buildToolSpecs, createToolExecutors, OUTPUT } from './tools.js';

export const name = 'yuanji';
export const inject = ['tools', 'sessionQuery'];

function clampInt(v, def, max) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : def;
}

export function apply(ctx, config = {}) {
  const dbPath = config.dbPath ?? path.join(os.homedir(), '.dsh', 'recall', 'index.sqlite');
  const intervalMs = clampInt(config.syncIntervalMs, 60000, 3600000);
  const store = config.store ?? new RecallStore(dbPath);
  const ownStore = !config.store;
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
        await sync(store, source);
        if (!disposed) { try { await store.setMeta('lastSyncError', ''); } catch { /* 库可能已关 */ } }
      } catch (e) {
        if (!disposed) { try { await store.setMeta('lastSyncError', String(e?.message ?? e).slice(0, 200)); } catch { /* 同上 */ } }
      } finally {
        syncing = false;
      }
    })();
    return currentSync;
  }

  if (config.autoSync !== false) runSync();
  const timer = setInterval(runSync, intervalMs);
  timer.unref?.();

  const searchFn = (opts) => search(store, { ...opts, semanticConfig: config.semantic, semanticEngine: opts.semanticEngine });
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
    disposed = true;
    clearInterval(timer);
    let timeoutHandle;
    let drained = false;
    const drain = Promise.resolve(currentSync).then(() => { drained = true; }, () => { drained = true; });
    const timeout = new Promise((resolve) => {
      timeoutHandle = setTimeout(resolve, 5000);
      timeoutHandle.unref?.();
    });
    cleanupPromise = Promise.race([drain, timeout]).then(async () => {
      clearTimeout(timeoutHandle);
      if (!drained && ownStore) {
        try { await store.setMeta('lastSyncError', 'dispose 超时（5s）强制关库，在途同步可能未完成'); } catch { /* 库可能已关 */ }
      }
      for (const d of toolDisposers) { try { await d(); } catch { /* 已释放 */ } }
      if (ownStore) { try { await store.close(); } catch { /* 已关 */ } }
    });
    return cleanupPromise;
  }

  try {
    if (typeof ctx.on === 'function') ctx.on('dispose', () => cleanup());
  } catch { /* 非 Cordis mock 或 fiber 已关闭时忽略，返回值 disposer 仍可用 */ }

  return cleanup;
}
