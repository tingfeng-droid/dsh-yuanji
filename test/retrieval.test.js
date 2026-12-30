import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { RecallStore } from '../src/store.js';
import { search, snippetAround } from '../src/search.js';
import { isRisky } from '../src/tokenize.js';
import { makeTempDir, makeMockCtx, findTool } from './helpers/env.mjs';
import { createToolExecutors } from '../src/tools.js';
import { ensureToolStub } from './helpers/env.mjs';

ensureToolStub();
const { sync } = await import('../src/sync.js');

function seedSession(store, id, docs, extra = {}) {
  store.replaceSession({
    sessionId: id, cwd: extra.cwd ?? 'C:\\work', createdAt: extra.createdAt ?? 1700000000000,
    parentSession: extra.parentSession ?? '', delegationDepth: extra.delegationDepth ?? 0,
    title: extra.title === undefined ? `标题-${id}` : extra.title, fingerprint: `fp-${id}-${Math.random()}`,
    eventCount: extra.eventCount ?? docs.length, partial: 0, ...extra,
  }, docs);
}

test('isRisky 收窄：. _ - 放行，C++ 与单字汉字仍 risky', () => {
  assert.equal(isRisky('request-finish'), false);
  assert.equal(isRisky('config.js'), false);
  assert.equal(isRisky('administrators_authorized_keys'), false);
  assert.equal(isRisky('C++'), true);
  assert.equal(isRisky('配'), true);
  assert.equal(isRisky('a+b'), true);
});

test('标识符/文件名走 FTS 不降级且精确短语；C++ 不误召字母 c；索引外新词子串兜底', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  seedSession(store, 's-rf', [{ seq: 1, type: 'user/message', time: 1000, text: '我们修复了 request-finish 钩子逻辑' }]);
  seedSession(store, 's-only-request', [{ seq: 1, type: 'user/message', time: 2000, text: '这里只有 request 单词没有连字符' }]);
  seedSession(store, 's-cfg', [{ seq: 1, type: 'user/message', time: 1000, text: '修改 config.js 文件配置' }]);
  seedSession(store, 's-cfg-only', [{ seq: 1, type: 'user/message', time: 2000, text: 'config 普通词没有扩展名' }]);
  seedSession(store, 's-keys', [{ seq: 1, type: 'user/message', time: 1000, text: '客户机 administrators_authorized_keys 配置完成' }]);
  seedSession(store, 's-cpp', [{ seq: 1, type: 'user/message', time: 1000, text: '项目用 C++ 写底层模块' }]);
  seedSession(store, 's-letter-c', [{ seq: 1, type: 'user/message', time: 1000, text: '只含字母 c 的普通会话' }]);
  await store.setMeta('totalSessions', 7);

  const r1 = await search(store, { query: 'request-finish' });
  assert.equal(r1.fallbackUsed, false);
  assert.equal(r1.matchMode, 'AND');
  assert.deepEqual(r1.hits.map((h) => h.sessionId), ['s-rf']);

  const r2 = await search(store, { query: 'config.js' });
  assert.equal(r2.fallbackUsed, false);
  assert.deepEqual(r2.hits.map((h) => h.sessionId), ['s-cfg']);

  const r3 = await search(store, { query: 'C++' });
  assert.equal(r3.fallbackUsed, true);
  assert.equal(r3.matchMode, 'substring');
  assert.deepEqual(r3.hits.map((h) => h.sessionId), ['s-cpp']);

  const r4 = await search(store, { query: '未入库独有词zzq987' });
  assert.equal(r4.fallbackUsed, true);
  assert.equal(r4.hits.length, 0, '不返回无关段');
});

test('C++ / C# 子串大小写敏感：不误中小写 c++ 变量，kwHits/摘录/not/Worker 调用口径一致', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  seedSession(store, 's-lang', [{ seq: 1, type: 'user/message', time: 1000, text: '底层模块用 C++ 编写编译链' }]);
  seedSession(store, 's-cpp17', [{ seq: 1, type: 'user/message', time: 2000, text: '升级到 C++17 标准支持并发' }]);
  seedSession(store, 's-var-only', [{ seq: 1, type: 'user/message', time: 3000, text: '代码里只有小写 c++ 自增变量写法 c++ i' }]);
  seedSession(store, 's-both', [{ seq: 1, type: 'user/message', time: 4000, text: '先讲 c++ 自增，再讲语言 C++ 的模板' }]);
  seedSession(store, 's-csharp', [{ seq: 1, type: 'user/message', time: 1500, text: '后端服务用 C# 开发' }]);
  seedSession(store, 's-csharp-lower', [{ seq: 1, type: 'user/message', time: 1600, text: '字符串里只是 c# 小写标签' }]);

  const rCpp = await search(store, { query: 'C++' });
  assert.equal(rCpp.matchMode, 'substring');
  assert.equal(rCpp.total, 3);
  assert.deepEqual(rCpp.hits.map((h) => h.sessionId).sort(), ['s-both', 's-cpp17', 's-lang'], 'C++ 不得召回只含 c++ 的会话');

  const rLower = await search(store, { query: 'c++' });
  assert.deepEqual(rLower.hits.map((h) => h.sessionId).sort(), ['s-both', 's-var-only'], '小写 c++ 查询精确匹配小写 c++');

  const rCs = await search(store, { query: 'C#' });
  assert.deepEqual(rCs.hits.map((h) => h.sessionId), ['s-csharp'], 'C# 不误中小写 c#');

  // OR 多词：只含「客户机 + c++」的文档 hitKwCount 只能是 1，不能把小写 c++ 算作 C++ 命中
  seedSession(store, 's-or-noise', [{ seq: 1, type: 'user/message', time: 5000, text: '客户机 代码里只有 c++ 自增变量' }]);
  seedSession(store, 's-or-real', [{ seq: 1, type: 'user/message', time: 4500, text: '客户机 编译环境安装 C++ 工具链' }]);
  const rOr = await search(store, { query: '客户机 C++', op: 'OR' });
  const hNoise = rOr.hits.find((h) => h.sessionId === 's-or-noise');
  const hReal = rOr.hits.find((h) => h.sessionId === 's-or-real');
  assert.ok(hNoise && hReal);
  assert.equal(hNoise.snippets[0].hitKwCount, 1, '只含 c++ 的 doc 不能把 C++ 计入 hitKwCount');
  assert.equal(hReal.snippets[0].hitKwCount, 2);
  assert.equal(rOr.hits[0].sessionId, 's-or-real', '真实双词命中应排在单词命中前');

  // 会话级 AND：只有 客户机 + 小写 c++ 的会话不能被「客户机 C++」命中
  const rAnd = await search(store, { query: '客户机 C++' });
  assert.deepEqual(rAnd.hits.map((h) => h.sessionId), ['s-or-real']);

  // snippetAround：C++ 词大小写敏感定位，不被前文大量 c++ 噪声吸走窗口
  const noisy = 'c++ 变量自增。'.repeat(30) + '这里是真正的 C++ 语言说明锚点。';
  const win = snippetAround(noisy, ['C++'], 40);
  assert.ok(win.includes('C++ 语言说明锚点'), `窗口应锚定大写 C++ 而非前文小写 c++: ${win}`);

  // not 排除：not='C++' 只排除真正含大写 C++ 的会话
  seedSession(store, 's-not-cpp', [{ seq: 1, type: 'user/message', time: 6000, text: '编译变量 C++ 头文件' }]);
  seedSession(store, 's-not-var', [{ seq: 1, type: 'user/message', time: 6001, text: '循环变量 i++ 写法讲解' }]);
  const rNot = await search(store, { query: '变量', not: 'C++' });
  assert.ok(rNot.hits.some((h) => h.sessionId === 's-not-var'));
  assert.ok(!rNot.hits.some((h) => h.sessionId === 's-not-cpp'), 'not=C++ 应排除含大写 C++ 的会话');

  // 普通子串查询（不含 +/#）仍保持大小写不敏感：含 '/' 走子串兜底且非 +/# 词
  seedSession(store, 's-path-sub', [{ seq: 1, type: 'user/message', time: 7001, text: '路径 Foo/Bar 配置完成' }]);
  const rPath = await search(store, { query: 'foo/bar' });
  assert.ok(rPath.hits.some((h) => h.sessionId === 's-path-sub'), '普通子串词仍保持大小写不敏感');
});

test('子串路径「客户机 administrators_authorized_keys」按单文档 kwHits 重排，不被 session 计数糊弄', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  // sA 的较新 doc 只含常见词，另一条 doc 同时含两个词；sB 只有常见词重复刷屏
  seedSession(store, 'sA', [
    { seq: 1, type: 'user/message', time: 1000, text: '客户机 的 administrators_authorized_keys 已经下发，关键原话在这。' },
    { seq: 2, type: 'user/message', time: 9000, text: 'administrators_authorized_keys administrators_authorized_keys administrators_authorized_keys' },
  ]);
  seedSession(store, 'sB', [
    { seq: 1, type: 'user/message', time: 8000, text: 'administrators_authorized_keys 又出现一次 administrators_authorized_keys' },
  ]);

  const batch = store.substringSessionDocsBatch(['客户机', 'administrators_authorized_keys'], ['sA'], 3);
  assert.ok(batch.length >= 1);
  assert.equal(batch[0].seq, 1, 'SQL kwHits 必须把两词共现 doc 排在单词高重复 doc 前');
  assert.equal(batch[0].kwHits, 2);

  // 强制走子串路径的等价多词查询（含 C++ 触发 risky）：文档内两词命中排最前
  seedSession(store, 'sSub1', [
    { seq: 1, type: 'user/message', time: 1000, text: '客户机 上配置 C++ 编译链的原始记录。' },
    { seq: 2, type: 'user/message', time: 9999, text: 'C++ C++ C++ C++ C++ C++ C++' },
  ]);
  const sub = await search(store, { query: '客户机 C++', sortBy: 'time' });
  assert.equal(sub.fallbackUsed, true);
  const hitA = sub.hits.find((h) => h.sessionId === 'sSub1');
  assert.ok(hitA, '子串 AND 会话级命中');
  assert.equal(hitA.snippets[0].seq, 1, '会话内摘录优先挑两词共现 doc');
  assert.equal(hitA.snippets[0].hitKwCount, 2);
});

test('snippetAround 最优窗口多词共现优先、无坐标偏移、代理对安全', () => {
  // alpha 首现于 200，beta 在 290；固定首词 -60 偏移窗口 [140,260) 会漏掉 beta@290
  const filler1 = 'x'.repeat(200);
  const filler2 = 'y'.repeat(85);
  const tail = 'z'.repeat(300);
  const text = `${filler1}alpha${filler2}beta${tail}`;
  const win = snippetAround(text, ['alpha', 'beta'], 120);
  assert.ok(win.includes('alpha'), `窗口漏 alpha: ${win}`);
  assert.ok(win.includes('beta'), `窗口漏 beta: ${win}`);
  assert.ok(win.startsWith('…') && win.endsWith('…'));

  // 前缀含 emoji 代理对与零宽字符：切片位置必须在原字符串上精确
  const prefix = '🙂'.repeat(80) + '\u200b'.repeat(5) + '中间内容';
  const t2 = `${prefix}独有锚点甲 ${'填'.repeat(70)} 独有锚点乙${'尾'.repeat(200)}`;
  const w2 = snippetAround(t2, ['独有锚点甲', '独有锚点乙'], 130);
  assert.ok(w2.includes('独有锚点甲') && w2.includes('独有锚点乙'));
  // 精确验证：w2 去掉首尾省略号后，必须是 t2 的连续子串（坐标零偏移）
  const core = w2.replace(/^…/, '').replace(/…$/, '');
  assert.ok(t2.includes(core), '切片必须是原文连续子串');
});

test('文档级全词优先于单词高 bm25，角色优先 user/message 而非 tool/result 刷屏', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  seedSession(store, 'sMix', [
    { seq: 1, type: 'user/message', time: 1000, text: '我们的正文结论：quantumAlpha 与 quantumBeta 联合部署方案已确认。' },
    { seq: 2, type: 'assistant/message', time: 2000, text: 'quantumAlpha quantumAlpha quantumAlpha quantumAlpha quantumAlpha 其他闲聊' },
    { seq: 3, type: 'tool/result', time: 3000, text: `quantumAlpha quantumBeta ${'噪声 quantumAlpha quantumBeta '.repeat(40)}` },
  ]);
  const res = await search(store, { query: 'quantumAlpha quantumBeta' });
  assert.equal(res.hits.length, 1);
  const top = res.hits[0].snippets[0];
  assert.equal(top.seq, 1, '应优先 user/message 正文全词共现，而非 tool/result 噪声');
  assert.equal(top.type, 'user/message');
  assert.ok(top.text.includes('正文结论'));

  // tool/result 独占目标词时仍允许作为摘录
  seedSession(store, 'sToolOnly', [
    { seq: 1, type: 'user/message', time: 1000, text: '完全无关的对话内容' },
    { seq: 2, type: 'tool/result', time: 2000, text: '日志报错 rareTokenZebra 出现一次' },
  ]);
  const r2 = await search(store, { query: 'rareTokenZebra' });
  const h2 = r2.hits.find((h) => h.sessionId === 'sToolOnly');
  assert.equal(h2.snippets[0].type, 'tool/result');
});

test('窗口边缘密钥截切 100+ 位置扫描零泄露，隐私打码链保留', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  const secret = 'sk-' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0';
  const hitsCount = [];
  for (let off = 0; off < 120; off += 3) {
    // 把密钥放在距离目标词不同偏移处，覆盖窗口左右边缘各种切点
    const before = 'q'.repeat(40 + off);
    store.removeSession('sSec');
    seedSession(store, 'sSec', [
      { seq: 1, type: 'user/message', time: 1000, text: `触发词 needleWord ${before}${secret}${'后'.repeat(30)}` },
    ]);
    const r = await search(store, { query: 'needleWord', snippetMaxRunes: 90 });
    for (const s of r.hits[0].snippets) {
      assert.ok(!s.text.includes(secret), `off=${off} 泄露完整密钥`);
      assert.ok(!/sk-[A-Za-z0-9]{10,}/.test(s.text), `off=${off} 泄露密钥长片段: ${s.text}`);
      assert.ok(s.text.includes('«已打码»'), `off=${off} 打码占位符应在正文中`);
    }
    hitsCount.push(r.hits[0].snippets.length);
  }
  assert.equal(hitsCount.length, 40);
});

test('翻页 page/limit 与 offset/nextOffset 稳定不重复；sortBy 两模式与 bm25 方向', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  const baseNow = Date.now();
  for (let i = 0; i < 12; i++) {
    // i=0 含双词最强匹配且最新，其它只含单词
    const txt = i === 0 ? 'stablePageKw extraRareKw stablePageKw extraRareKw' : `stablePageKw 第 ${i} 条普通记录`;
    seedSession(store, `sPage-${String(i).padStart(2, '0')}`, [{ seq: 1, type: 'user/message', time: baseNow - i * 60000, text: txt }], { createdAt: baseNow - i * 60000 });
  }
  await store.setMeta('totalSessions', 12);

  // relevance：i=0 关键词覆盖 2 > 1 排第一
  const rel = await search(store, { query: 'stablePageKw extraRareKw', sortBy: 'relevance', limit: 50 });
  assert.equal(rel.hits[0].sessionId, 'sPage-00');
  assert.equal(rel.sortBy, 'relevance');

  // time：纯时间倒序，最新最前
  const tm = await search(store, { query: 'stablePageKw', sortBy: 'time', limit: 50 });
  assert.equal(tm.sortBy, 'time');
  assert.equal(tm.hits[0].sessionId, 'sPage-00');
  assert.equal(tm.hits[1].sessionId, 'sPage-01');
  assert.equal(tm.hits.at(-1).sessionId, 'sPage-11');

  // 工具层 page/limit 与 offset/nextOffset
  const ctx = makeMockCtx();
  const execs = createToolExecutors({ store, ctx, searchFn: (opts) => search(store, opts) });
  const seen1 = [];
  let page = 1;
  for (;;) {
    const r = await execs.yuanji_search({ query: 'stablePageKw', limit: 4, page }, {});
    const d = JSON.parse(r.content);
    assert.equal(typeof d.fallbackUsed, 'boolean');
    assert.equal(typeof d.matchMode, 'string');
    for (const h of d.hits) seen1.push(h.sessionId);
    if (d.nextOffset == null) break;
    page++;
    assert.ok(page < 20);
  }
  assert.equal(seen1.length, 12);
  assert.equal(new Set(seen1).size, 12);

  const rPage1 = JSON.parse((await execs.yuanji_search({ query: 'stablePageKw', limit: 5, page: 2 }, {})).content);
  assert.deepEqual(rPage1.hits.map((h) => h.sessionId), seen1.slice(5, 10));

  // bm25 负分方向核验：同关键词覆盖时 bestScore 更负（更小）的会话应排前
  const gs = store.ftsGroups('"stablepagekw"');
  assert.ok(gs.length >= 1);
  for (const g of gs) assert.ok(g.best < 0, 'bm25 应为负分');
});

test('sortBy=relevance bm25 与时间衰减方向实测', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  const now = Date.now();
  // 强相关（多词标题/密集命中 bm25 更负）但稍旧（3 天前，decay≈0.64） vs 弱相关最新
  seedSession(store, 'sStrong', [{ seq: 1, type: 'user/message', time: now - 3 * 86400000, text: 'rareQuokkaWord rareQuokkaWord rareQuokkaWord rareQuokkaWord 详细说明' }], { createdAt: now - 3 * 86400000 });
  seedSession(store, 'sWeak', [{ seq: 1, type: 'user/message', time: now - 1000, text: '本段提到 rareQuokkaWord 一次然后长篇闲聊填充内容避免过短' }], { createdAt: now - 1000 });
  const gs = store.ftsGroups('"rarequokkaword"');
  const gStrong = gs.find((x) => x.session_id === 'sStrong');
  const gWeak = gs.find((x) => x.session_id === 'sWeak');
  assert.ok(gStrong.best < gWeak.best, `sStrong bm25 (${gStrong.best}) 应比 sWeak (${gWeak.best}) 更负`);

  const rel = await search(store, { query: 'rareQuokkaWord', sortBy: 'relevance', activeNow: now });
  assert.equal(rel.hits[0].sessionId, 'sStrong', 'bm25 更负（更相关）的会话应在时间衰减下仍排前');
});

test('excludeActive 默认 false 不误伤，true 时排除近期活跃与父子派生链', async (t) => {
  const dir = makeTempDir(t);
  const store = new RecallStore(path.join(dir, 'db.sqlite'));
  t.after(() => store.close());
  const now = 1800000000000;
  seedSession(store, 'sCur', [{ seq: 1, type: 'user/message', time: now, text: 'excludeDemoKw 当前会话' }], { createdAt: now - 1000, parentSession: 'sParent' });
  seedSession(store, 'sParent', [{ seq: 1, type: 'user/message', time: now - 7200000, text: 'excludeDemoKw 父会话旧内容' }], { createdAt: now - 9000000 });
  seedSession(store, 'sChild', [{ seq: 1, type: 'user/message', time: now - 7200000, text: 'excludeDemoKw 子会话旧内容' }], { createdAt: now - 8000000, parentSession: 'sCur' });
  seedSession(store, 'sGrandChild', [{ seq: 1, type: 'user/message', time: now - 7200000, text: 'excludeDemoKw 孙会话' }], { createdAt: now - 8000000, parentSession: 'sChild' });
  seedSession(store, 'sRecent', [{ seq: 1, type: 'user/message', time: now - 5 * 60000, text: 'excludeDemoKw 5分钟前刚活跃' }], { createdAt: now - 3600000 });
  seedSession(store, 'sOld', [{ seq: 1, type: 'user/message', time: now - 2 * 3600000, text: 'excludeDemoKw 两小时前旧会话' }], { createdAt: now - 3 * 3600000 });

  const def = await search(store, { query: 'excludeDemoKw', excludeSession: 'sCur', activeNow: now });
  const defIds = def.hits.map((h) => h.sessionId).sort();
  assert.deepEqual(defIds, ['sChild', 'sGrandChild', 'sOld', 'sParent', 'sRecent'].sort(), '默认只排除自身，不误伤其它活跃/派生会话');

  const ex = await search(store, { query: 'excludeDemoKw', excludeSession: 'sCur', excludeActive: true, activeWindowMinutes: 20, activeNow: now });
  assert.deepEqual(ex.hits.map((h) => h.sessionId), ['sOld'], 'excludeActive=true 排除活跃窗口与全部父子链');
});
