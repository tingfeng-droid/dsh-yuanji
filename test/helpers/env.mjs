// 测试公共工具：临时目录隔离、@deepseek-ai/dsh-tools 最小桩（仅 node_modules，gitignore 忽略）、mock ctx。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

let stubEnsured = false;

/** 若宿主包 @deepseek-ai/dsh-tools 在仓库不可解析，写入最小本地测试桩到被 git 忽略的 node_modules/。 */
export function ensureToolStub() {
  if (stubEnsured) return;
  const require = createRequire(path.join(REPO_ROOT, 'package.json'));
  let resolvable = false;
  try { require.resolve('@deepseek-ai/dsh-tools'); resolvable = true; } catch { resolvable = false; }
  if (!resolvable) {
    const dir = path.join(REPO_ROOT, 'node_modules', '@deepseek-ai', 'dsh-tools');
    fs.mkdirSync(dir, { recursive: true });
    // 先写 index.js 再写 package.json：并发测试子进程看到 package.json 时 index.js 必已就绪
    if (!fs.existsSync(path.join(dir, 'index.js'))) {
      fs.writeFileSync(path.join(dir, 'index.js'),
        'export const defineTool = (options) => ({ ...options, __testDefineTool: true });\n');
    }
    if (!fs.existsSync(path.join(dir, 'package.json'))) {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: '@deepseek-ai/dsh-tools',
        version: '0.4.1-alpha.1',
        type: 'module',
        main: 'index.js',
        exports: { '.': './index.js' },
      }, null, 2));
    }
  }
  stubEnsured = true;
}

export function makeTempDir(t, prefix = 'yuanji-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
  });
  return dir;
}

/** 内存会话源（用于 sync 测试）：items 为 { header, title, events, partial, fingerprint, size, mtimeMs, statKey } 数组。 */
export function makeMemorySource(items, opts = {}) {
  let listCalls = 0;
  let readCalls = 0;
  return {
    get listCalls() { return listCalls; },
    get readCalls() { return readCalls; },
    items,
    async list() {
      listCalls++;
      return items.map((it) => ({
        dirId: it.header.id,
        file: it.file ?? `${it.header.id}.jsonl`,
        size: it.size,
        mtimeMs: it.mtimeMs,
        statKey: it.statKey,
        fingerprint: it.fingerprint,
        header: opts.includeEntryHeader === false ? undefined : it.header,
      }));
    },
    async read(entry) {
      readCalls++;
      const it = items.find((x) => x.header.id === entry.dirId);
      if (!it) throw new Error('not found ' + entry.dirId);
      return {
        header: it.header,
        title: it.title ?? '',
        events: it.events ?? [],
        partial: !!it.partial,
        fingerprint: it.fingerprint,
      };
    },
  };
}

/** mock Cordis ctx：支持 tools.register、on('dispose')、sessionQuery 三件套。 */
export function makeMockCtx(sessionFixtures = {}) {
  const registered = [];
  const disposeHandlers = [];
  const fixtureMap = new Map(Object.entries(sessionFixtures));
  const sessionQuery = {
    async listSessions() {
      return [...fixtureMap.values()].map((f) => ({ header: f.session, live: false, persisted: true }));
    },
    async readTitleSnapshots(ids) {
      return ids.map((id) => {
        const f = fixtureMap.get(id);
        if (!f || f.titleThrows) return { status: 'rejected', reason: new Error('title read fail') };
        return { status: 'fulfilled', value: { title: { title: f.title ?? '' } } };
      });
    },
    async readSession(id) {
      const f = fixtureMap.get(id);
      if (!f || f.readThrows) throw new Error('session not found ' + id);
      return { session: f.missingHeader ? null : f.session, events: f.events, inheritedEventCount: f.inheritedEventCount ?? 0 };
    },
  };
  const ctx = {
    sessionQuery,
    _fixtureMap: fixtureMap,
    tools: {
      registered,
      register(def) {
        registered.push(def);
        return () => {
          const i = registered.indexOf(def);
          if (i >= 0) registered.splice(i, 1);
        };
      },
    },
    on(evt, cb) {
      if (evt === 'dispose') disposeHandlers.push(cb);
      return () => {};
    },
    async emitDispose() {
      for (const cb of [...disposeHandlers]) await cb();
    },
  };
  return ctx;
}

export function findTool(ctx, name) {
  const t = ctx.tools.registered.find((x) => x.name === name);
  if (!t) throw new Error('tool not registered: ' + name + ' (have: ' + ctx.tools.registered.map((x) => x.name).join(',') + ')');
  return t;
}

export function msgEvent(seq, type, text, extraData = {}) {
  const data = type === 'assistant/message'
    ? { message: { content: [{ type: 'text', text }] } }
    : { content: [{ type: 'text', text }], ...extraData };
  return { type, seq, time: 1700000000000 + seq * 1000, data };
}

export function rawMsgEvent(seq, type, text, time = 1700000000000) {
  return { type, seq, time: time + seq * 1000, data: { content: [{ type: 'text', text }] } };
}
