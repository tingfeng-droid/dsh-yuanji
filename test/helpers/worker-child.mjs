// 子进程退出测试助手：真实加载 plugin.js apply，dispose 后绝不显式 process.exit，验证进程自然退出。
import fs from 'node:fs';
import path from 'node:path';
import { ensureToolStub, makeMockCtx } from './env.mjs';

ensureToolStub();
const { apply } = await import('../../src/plugin.js');

const [mode, dir] = process.argv.slice(2);
fs.mkdirSync(dir, { recursive: true });
const dbPath = path.join(dir, 'index.sqlite');

function mkItem(id, kw) {
  return {
    header: { id, cwd: 'C:\\w', createdAt: 1700000000000, version: 4 },
    title: `标题-${id}`,
    fingerprint: `fp-${id}-1`,
    events: [{ type: 'user/message', seq: 1, time: 1700000001000, data: { content: [{ type: 'text', text: `子进程检索词 ${kw}` }] } }],
  };
}

const items = [mkItem('child-s1', 'childSearchKw'), mkItem('child-s2', 'childSearchKw')];

const source = {
  async list() {
    return items.map((it) => ({ dirId: it.header.id, file: `${it.header.id}.jsonl`, fingerprint: it.fingerprint }));
  },
  async read(entry) {
    if (mode === 'inflight') {
      await new Promise((r) => {
        const t = setTimeout(r, 1200);
        t.unref?.();
      });
    }
    const it = items.find((x) => x.header.id === entry.dirId);
    return { header: it.header, title: it.title, events: it.events, partial: false, fingerprint: it.fingerprint };
  },
};

const ctx = makeMockCtx();
const cleanup = apply(ctx, {
  dbPath,
  source,
  autoSync: true,
  useWorker: true,
  syncIntervalMs: 60000,
});

async function findSearchTool() {
  for (let i = 0; i < 100; i++) {
    const t = ctx.tools.registered.find((x) => x.name === 'yuanji_search');
    if (t) return t;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('yuanji_search not registered');
}

const searchTool = await findSearchTool();

if (mode === 'normal' || mode === 'event') {
  // 先确认后台同步已把数据写入 Worker 库（确保 Worker 持有打开的连接与已完成的 SQLite 写事务）
  let ok = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await searchTool.execute({ query: 'childSearchKw' }, {});
      const d = JSON.parse(r.content);
      if (d.total >= 1) { ok = true; break; }
    } catch { /* worker 启动中 */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!ok) {
    console.error('child sync did not index in time');
    process.exitCode = 3;
  }
  console.log('DISPOSE_START');
  const t0 = Date.now();
  if (mode === 'event') await ctx.emitDispose();
  else await cleanup();
  console.log(`DISPOSE_DONE ms=${Date.now() - t0}`);
  // 不调用 process.exit：若 Worker / SQLite / 定时器未释放，进程会挂住并由父进程判超时
} else if (mode === 'inflight') {
  // 在初始 sync 仍在途（read 内 1.2s 等待）时触发 dispose
  await new Promise((r) => setTimeout(r, 120));
  console.log('DISPOSE_START');
  const t0 = Date.now();
  await cleanup();
  console.log(`DISPOSE_DONE ms=${Date.now() - t0}`);
}
