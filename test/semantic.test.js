import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RecallStore } from '../src/store.js';
import { search } from '../src/search.js';
import { requestEmbeddings, VectorSidecar, SemanticEngine, closeAllSemanticEngines } from '../src/semantic.js';
import { makeTempDir } from './helpers/env.mjs';

/** 启动本地假 HTTP embedding 服务：handler(ctx) 自定义返回 status/body/delay。 */
async function startFakeServer(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = raw; }
      const rec = { url: req.url, method: req.method, body, rawBody: raw, headers: req.headers };
      requests.push(rec);
      try {
        const out = await handler(rec, requests);
        const status = out?.status ?? 200;
        const delay = out?.delayMs ?? 0;
        const send = () => {
          if (res.destroyed) return;
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(typeof out?.body === 'string' ? out.body : JSON.stringify(out?.body ?? {}));
        };
        if (delay > 0) setTimeout(send, delay);
        else send();
      } catch (e) {
        if (!res.destroyed) { res.writeHead(500); res.end('{"error":"handler error"}'); }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await closeAllSemanticEngines();
    for (const s of server._sockets ?? []) s.destroy?.();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });
  return { url, requests, server };
}

// 可控假向量：特定标记文本映射到确定几何向量
function unitVecOf(text) {
  const s = String(text);
  if (s.includes('查询锚词') || s.includes('SEM_NEAR_ONE')) return [1, 0, 0];
  if (s.includes('SEM_NEAR_TWO')) return [0.9, 0.1, 0];
  if (s.includes('SEM_OFF')) return [0, 1, 0];
  if (s.includes('appleFruitSimilar')) return [0.99, 0.01, 0];
  // 其它文档给一个与查询正交的稳定向量，避免随机性
  return [0, 1, 0];
}

function seedSession(store, id, docs, extra = {}) {
  store.replaceSession({
    sessionId: id, cwd: extra.cwd ?? 'C:\\w', createdAt: extra.createdAt ?? 1700000000000,
    title: extra.title ?? `标题${id}`, eventCount: docs.length, fingerprint: `fp-${id}-${Math.random()}`, partial: false,
  }, docs);
}

test('默认关 / semantic:"off" / model 空：零 HTTP 调用、零 sidecar 文件、词法顺序完全不变', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'index.sqlite');
  const sidecarPath = path.join(dir, 'vectors-off.sqlite');
  const store = new RecallStore(dbPath);
  t.after(() => store.close());
  for (let i = 0; i < 4; i++) seedSession(store, `s${i}`, [{ seq: 1, type: 'user/message', time: 1000 + i, text: `查询锚词 第${i}段正文` }]);

  const { url, requests } = await startFakeServer(t, () => ({ status: 200, body: { embeddings: [[1, 0, 0]] } }));

  const origFetch = globalThis.fetch;
  let spyFetchCalls = 0;
  globalThis.fetch = (...args) => { spyFetchCalls++; return origFetch(...args); };
  t.after(() => { globalThis.fetch = origFetch; });

  const base = await search(store, { query: '查询锚词', sortBy: 'time' });
  assert.equal(base.semantic.used, false);

  // 1) enabled:false
  const rOff = await search(store, {
    query: '查询锚词', sortBy: 'time', semantic: 'auto',
    semanticConfig: { enabled: false, apiType: 'ollama', endpoint: url, model: 'm1', dbPath: sidecarPath },
  });
  assert.equal(rOff.semantic.used, false);
  assert.equal(rOff.semantic.reason, 'disabled');
  assert.deepEqual(rOff.hits, base.hits, '关闭时纯词法结果（含摘录顺序）必须与基线完全一致');
  assert.equal(spyFetchCalls, 0);
  assert.equal(requests.length, 0);
  assert.equal(fs.existsSync(sidecarPath), false, '关闭时不得创建向量 sidecar 文件');

  // 2) enabled:true 但单次 semantic:'off'
  const rParamOff = await search(store, {
    query: '查询锚词', sortBy: 'time', semantic: 'off',
    semanticConfig: { enabled: true, apiType: 'ollama', endpoint: url, model: 'm1', dbPath: sidecarPath },
  });
  assert.equal(rParamOff.semantic.used, false);
  assert.deepEqual(rParamOff.hits, base.hits);
  assert.equal(spyFetchCalls, 0);
  assert.equal(fs.existsSync(sidecarPath), false);

  // 3) enabled:true 但 model 空串（不写死模型，fail-open）
  const rNoModel = await search(store, {
    query: '查询锚词', sortBy: 'time', semantic: 'auto',
    semanticConfig: { enabled: true, apiType: 'ollama', endpoint: url, model: '', dbPath: sidecarPath },
  });
  assert.equal(rNoModel.semantic.used, false);
  assert.equal(rNoModel.semantic.reason, 'no-model');
  assert.deepEqual(rNoModel.hits, base.hits);
  assert.equal(spyFetchCalls, 0);
  assert.equal(fs.existsSync(sidecarPath), false);
});

test('Ollama /api/embed 正常流程：sidecar 独立表结构与缓存复用、内容哈希变更重算', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'index.sqlite');
  const sidecarPath = path.join(dir, 'vec-sidecar.sqlite');
  const store = new RecallStore(dbPath);
  t.after(() => store.close());
  seedSession(store, 'sLex1', [{ seq: 1, type: 'user/message', time: 1000, text: '查询锚词 SEM_NEAR_ONE 一起出现的段落' }]);
  seedSession(store, 'sLex2', [{ seq: 1, type: 'user/message', time: 2000, text: '查询锚词 SEM_OFF 普通词法候选段落' }]);

  const { url, requests } = await startFakeServer(t, (rec) => {
    const inputs = rec.body?.input ?? [];
    return { status: 200, body: { embeddings: inputs.map(unitVecOf) } };
  });

  const semCfg = { enabled: true, apiType: 'ollama', endpoint: url, model: 'test-model-x', dbPath: sidecarPath, batchSize: 2, topK: 20, rrfK: 60 };
  const r1 = await search(store, { query: '查询锚词', semanticConfig: semCfg, limit: 10 });
  assert.equal(r1.semantic.used, true, JSON.stringify(r1.semantic));
  assert.equal(r1.semantic.model, 'test-model-x');
  assert.ok(r1.semantic.candidates >= 1);
  assert.ok(requests.length >= 1);
  assert.ok(requests.every((r) => r.url === '/api/embed' && Array.isArray(r.body.input)), 'Ollama 请求须走 /api/embed 且 input 为数组');
  assert.ok(fs.existsSync(sidecarPath));

  // 验证 sidecar 表结构 PK(session_id, seq, model) 与 (session_id, model) 索引
  const vdb = new DatabaseSync(sidecarPath, { readOnly: true });
  t.after(() => vdb.close());
  const pkCols = vdb.prepare('PRAGMA table_info(vectors)').all().filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  assert.deepEqual(pkCols, ['session_id', 'seq', 'model']);
  const idxList = vdb.prepare('PRAGMA index_list(vectors)').all();
  const hasSessionModelIdx = idxList.some((ix) => {
    const st = vdb.prepare('PRAGMA index_info(' + ix.name + ')').all();
    return st.length === 2 && st[0].name === 'session_id' && st[1].name === 'model';
  });
  assert.ok(hasSessionModelIdx, '须有 (session_id, model) 索引');
  const sampleRow = vdb.prepare('SELECT dim, length(vec) AS blen FROM vectors LIMIT 1').get();
  assert.equal(sampleRow.blen, sampleRow.dim * 4);

  // 第二次查询：词法候选文档向量走缓存不再重发 embed（仅查询本身请求，input 长度 1 且为查询文本）
  requests.length = 0;
  const r2 = await search(store, { query: '查询锚词', semanticConfig: semCfg, limit: 10 });
  assert.equal(r2.semantic.used, true);
  const docEmbedCalls = requests.filter((r) => (r.body.input ?? []).some((x) => x !== '查询锚词' && String(x).includes('正文')));
  assert.equal(docEmbedCalls.length, 0, '缓存命中后不得重复 embed 已缓存且哈希未变的文档向量');

  // 更新会话内容（指纹/hash 改变）→ 该文档 text_hash 不匹配缓存 → 重新 embed 并写回
  store.replaceSession({ sessionId: 'sLex1', cwd: 'C:\\w', createdAt: 1700000000000, title: 't', eventCount: 1 },
    [{ seq: 1, type: 'user/message', time: 1000, text: '查询锚词 SEM_NEAR_TWO 内容被改写追加新哈希标记xyz' }]);
  requests.length = 0;
  const r3 = await search(store, { query: '查询锚词', semanticConfig: semCfg, limit: 10 });
  assert.equal(r3.semantic.used, true);
  const docReEmbed = requests.some((r) => (r.body.input ?? []).some((x) => String(x).includes('新哈希标记xyz')));
  assert.ok(docReEmbed, '文档内容变化后 text_hash 不匹配应触发重算 embedding');
});

test('Ollama 404 自动回退 /api/embeddings（body {model, prompt}）与 OpenAI 乱序 index 对齐', async (t) => {
  // 404 回退
  const f1 = await startFakeServer(t, (rec) => {
    if (rec.url.endsWith('/api/embeddings')) {
      assert.equal(typeof rec.body.prompt, 'string');
      assert.equal(rec.body.input, undefined, 'legacy 请求不得带 input 数组');
      return { status: 200, body: { embedding: unitVecOf(rec.body.prompt) } };
    }
    return { status: 404, body: { error: 'not found' } };
  });
  const { url: u1, requests: req1 } = f1;
  const rLegacy = await search(makeTmpStore(t), {
    query: '查询锚词',
    semanticConfig: { enabled: true, apiType: 'ollama', endpoint: u1, model: 'm-legacy', dbPath: path.join(makeTempDir(t), 'v.sqlite') },
  });
  assert.equal(rLegacy.semantic.used, true);
  assert.ok(req1.some((r) => r.url.endsWith('/api/embed') && r.body.input));
  assert.ok(req1.filter((r) => r.url.endsWith('/api/embeddings')).length >= 1);

  // OpenAI 乱序返回 index：直接单测 requestEmbeddings 验证严格按 index 归位
  const vectors = ['text-A-alpha', 'text-B-beta', 'text-C-gamma'].map(unitVecOf);
  // 用可区分向量测试 index 对齐（否则同向量看不出乱序）
  const distinct = [[11, 1], [22, 2], [33, 3]];
  const f2 = await startFakeServer(t, (rec) => {
    assert.match(rec.url, /\/v1\/embeddings$/);
    assert.equal(rec.headers.authorization, 'Bearer secret-key-999888');
    const n = rec.body.input.length;
    const data = [];
    // 完全乱序返回（倒序 + 旋转）
    for (let i = n - 1; i >= 0; i--) data.push({ index: i, embedding: distinct[i] });
    return { status: 200, body: { data } };
  });
  const got = await requestEmbeddings(['text-A', 'text-B', 'text-C'], {
    apiType: 'openai', endpoint: f2.url + '/v1', model: 'openai-emb-model', apiKey: 'secret-key-999888', timeoutMs: 2000,
  });
  assert.deepEqual(got.map((v) => Array.from(v)), [[11, 1], [22, 2], [33, 3]], '必须按返回 item.index 对齐而非响应数组下标');
  // 密钥只出现在 authorization 头，不在请求 body
  assert.ok(f2.requests.every((r) => !r.rawBody.includes('secret-key-999888')));

  // OpenAI 完整 search 重排也可用
  const store = new RecallStore(path.join(makeTempDir(t), 'db.sqlite'));
  t.after(() => store.close());
  seedSession(store, 'o1', [{ seq: 1, type: 'user/message', time: 1, text: '查询锚词 内容' }]);
  const rOpen = await search(store, {
    query: '查询锚词',
    semanticConfig: { enabled: true, apiType: 'openai', endpoint: f2.url, model: 'oai-1', apiKey: 'secret-key-999888', dbPath: path.join(makeTempDir(t), 'v-open.sqlite') },
  });
  assert.equal(rOpen.semantic.used, true);
});

function makeTmpStore(t) {
  const s = new RecallStore(path.join(makeTempDir(t), 'db.sqlite'));
  t.after(() => s.close());
  seedSession(s, 'lexA', [{ seq: 1, type: 'user/message', time: 1000, text: '查询锚词 SEM_NEAR_ONE 文本' }]);
  return s;
}

test('语义重排 RRF：字面不含查询词的语义相近文档上浮，精确词法命中不被洗掉', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'index.sqlite');
  const sidecarPath = path.join(dir, 'rrf-vectors.sqlite');
  const store = new RecallStore(dbPath);
  t.after(() => store.close());

  // sExact 唯一含 alphaExactTerm（词法 AND/关键词覆盖第一），sWeak 只含「查询锚词」单词且向量正交远离。
  const queryText = '查询锚词 alphaExactTerm';
  seedSession(store, 'sExact', [{ seq: 1, type: 'user/message', time: 1000, text: '查询锚词 alphaExactTerm 精确命中段落' }], { title: '精确' });
  for (let i = 0; i < 8; i++) {
    seedSession(store, `sWeak${i}`, [{ seq: 1, type: 'user/message', time: 2000 + i, text: `查询锚词 SEM_OFF 弱相关 ${'填'.repeat(20 + i * 5)}` }]);
  }

  // sSemOnly 全文不含查询词字面（既无「查询锚词」也无 alphaExactTerm），只靠向量语义相近
  const semOnlyText = 'appleFruitSimilar 这一篇全文只谈相近概念，完全不写字面检索词';
  seedSession(store, 'sSemOnly', [{ seq: 1, type: 'user/message', time: 1500, text: semOnlyText }], { title: '纯语义相近' });
  assert.ok(!semOnlyText.includes('查询锚词') && !semOnlyText.includes('alphaExactTerm'));

  const embedFn = (text) => {
    const s = String(text);
    if (s === queryText) return [1, 0, 0];           // 查询向量 [1,0,0]
    if (s.includes('alphaExactTerm')) return [0.95, 0.05, 0]; // sExact 语义也接近（cosine≈0.9986）
    if (s.includes('appleFruitSimilar')) return [1, 0, 0];    // sSemOnly 语义最接近（cosine=1.0）
    return [0, 1, 0];                                          // 弱词法候选向量与查询正交（cosine=0）
  };

  const f = await startFakeServer(t, (rec) => {
    const inputs = rec.body.input ?? [];
    return { status: 200, body: { embeddings: inputs.map(embedFn) } };
  });
  // autoIndex:true 开启从主库有界池预建/补建侧车向量，使未命中词法的 sSemOnly 也能入语义候选榜
  const semCfg = {
    enabled: true, apiType: 'ollama', endpoint: f.url, model: 'rrf-model',
    dbPath: sidecarPath, topK: 2, rrfK: 60, autoIndex: true, autoIndexPoolSize: 50,
  };

  const r = await search(store, { query: queryText, semanticConfig: semCfg, limit: 10 });
  assert.equal(r.semantic.used, true, JSON.stringify(r.semantic));
  const ids = r.hits.map((h) => h.sessionId);
  assert.equal(ids[0], 'sExact', `精确词法+语义双榜 Top 命中不应被洗掉，实际顺序: ${ids.join(',')}`);
  assert.ok(ids.includes('sSemOnly'), `字面不含查询词的语义相近会话应进入结果，实际: ${ids.join(',')}`);
  const posSemOnly = ids.indexOf('sSemOnly');
  const firstWeakPos = ids.findIndex((x) => x.startsWith('sWeak'));
  assert.ok(firstWeakPos === -1 || posSemOnly < firstWeakPos, `语义相近 sSemOnly 应上浮到弱词法候选之前，顺序: ${ids.join(',')}`);
  assert.equal(posSemOnly, 1, `数学上 sSemOnly RRF=1/61 应仅次于双榜命中的 sExact(1/61+1/62)，实际顺序: ${ids.join(',')}`);
  // sSemOnly 的摘录来自其语义文档本身（非空）
  const hSem = r.hits.find((h) => h.sessionId === 'sSemOnly');
  assert.ok(hSem.snippets.length >= 1 && hSem.snippets[0].text.length > 0);
  assert.ok(hSem.snippets[0].text.includes('相近概念'));
});

test('语义 fail-open：HTTP 500（含回显 apiKey）/超时/连不上/坏向量不抛错回退词法，密钥零泄露，熔断二次不重复打 HTTP', async (t) => {
  const apiKeySecret = 'sk-' + 'FakeProviderKey1234567890abcdefSECRET';

  // 场景 A：HTTP 500 且响应体恶意回显 apiKey → 返回 reason 绝不带出响应体
  const f500 = await startFakeServer(t, () => ({ status: 500, body: `server error key=${apiKeySecret}` }));
  const storeA = makeTmpStore(t);
  const semA = { enabled: true, apiType: 'openai', endpoint: f500.url, model: 'm500', apiKey: apiKeySecret, timeoutMs: 1000, circuitCooldownMs: 60000, dbPath: path.join(makeTempDir(t), 'a.sqlite') };
  const baseA = await search(storeA, { query: '查询锚词' });
  const a1 = await search(storeA, { query: '查询锚词', semanticConfig: semA });
  assert.equal(a1.semantic.used, false);
  assert.ok(typeof a1.semantic.reason === 'string' && a1.semantic.reason.length > 0);
  assert.deepEqual(a1.hits, baseA.hits, 'HTTP 500 必须原样回退纯词法结果');
  assert.ok(!JSON.stringify(a1.semantic).includes(apiKeySecret), 'semantic 状态对象泄露了 apiKey');
  assert.ok(!JSON.stringify(a1).includes(apiKeySecret), '整体搜索结果中不得出现 apiKey');
  const reqsAfterFirst = f500.requests.length;
  assert.ok(reqsAfterFirst >= 1);
  const a2 = await search(storeA, { query: '查询锚词', semanticConfig: semA });
  assert.equal(a2.semantic.used, false);
  assert.equal(a2.semantic.reason, 'circuit-open');
  assert.equal(f500.requests.length, reqsAfterFirst, '熔断冷却期内第二次查询不得再次打 HTTP');

  // 场景 B：超时（timeoutMs 短，服务端慢响应）
  const fSlow = await startFakeServer(t, () => ({ status: 200, delayMs: 600, body: { embeddings: [[1, 0, 0]] } }));
  const semB = { enabled: true, apiType: 'ollama', endpoint: fSlow.url, model: 'mSlow', timeoutMs: 120, circuitCooldownMs: 60000, dbPath: path.join(makeTempDir(t), 'b.sqlite') };
  const b1 = await search(storeA, { query: '查询锚词', semanticConfig: semB });
  assert.equal(b1.semantic.used, false);
  assert.equal(b1.semantic.reason, 'timeout');
  const slowCount = fSlow.requests.length;
  const b2 = await search(storeA, { query: '查询锚词', semanticConfig: semB });
  assert.equal(b2.semantic.used, false);
  assert.equal(b2.semantic.reason, 'circuit-open');
  assert.equal(fSlow.requests.length, slowCount);

  // 场景 C：连不上（关闭端口后的 ECONNREFUSED）
  const tmpServer = http.createServer();
  await new Promise((r) => tmpServer.listen(0, '127.0.0.1', r));
  const deadPort = tmpServer.address().port;
  await new Promise((r) => tmpServer.close(r));
  const semC = { enabled: true, apiType: 'ollama', endpoint: `http://127.0.0.1:${deadPort}`, model: 'mDead', timeoutMs: 1000, dbPath: path.join(makeTempDir(t), 'c.sqlite') };
  const c1 = await search(storeA, { query: '查询锚词', semanticConfig: semC });
  assert.equal(c1.semantic.used, false);
  assert.equal(c1.semantic.reason, 'unreachable');
  assert.equal(c1.hits.length, baseA.hits.length);

  // 场景 D：坏向量（NaN/非数组/数量不匹配）
  const fBad = await startFakeServer(t, () => ({ status: 200, body: { embeddings: [['not-a-number', 0.1]] } }));
  const semD = { enabled: true, apiType: 'ollama', endpoint: fBad.url, model: 'mBad', timeoutMs: 1000, dbPath: path.join(makeTempDir(t), 'd.sqlite') };
  const d1 = await search(storeA, { query: '查询锚词', semanticConfig: semD });
  assert.equal(d1.semantic.used, false);
  assert.equal(d1.semantic.reason, 'bad-vector');

  // 场景 E：侧车 BLOB 损坏（字节长度与 dim 不符）→ 视作缓存未命中重新 embed，不崩溃
  const goodSidecar = path.join(makeTempDir(t), 'corrupt-vec.sqlite');
  const side = new VectorSidecar(goodSidecar);
  side.upsertMany([{ session_id: 'lexA', seq: 1, text_hash: 'deadbeef', vec: new Float32Array([1, 2, 3]) }], 'mCorrupt');
  side.db.prepare("UPDATE vectors SET vec = X'001122', dim = 999").run();
  const gotCorrupt = side.getMany([{ session_id: 'lexA', seq: 1, text_hash: 'deadbeef' }], 'mCorrupt');
  assert.equal(gotCorrupt.size, 0, '损坏 BLOB 不应作为有效向量返回');
  side.close();
});

test('查询与文档中的凭据在发往 embedding HTTP 前与写 sidecar 前均已打码', async (t) => {
  const secret = 'sk-' + 'QuerySecretA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5';
  const store = makeTmpStore(t);
  // 文档里也放同一个密钥，确保文档懒 embed 前也打码
  store.replaceSession({ sessionId: 'lexA', cwd: '/w', createdAt: 1, title: 't', eventCount: 1 },
    [{ seq: 1, type: 'user/message', time: 1, text: `查询锚词 SEM_NEAR_ONE 文档内凭据 ${secret} 不能出网` }]);

  const f = await startFakeServer(t, (rec) => {
    const inputs = rec.body.input ?? [];
    return { status: 200, body: { embeddings: inputs.map(unitVecOf) } };
  });
  const sidecarPath = path.join(makeTempDir(t), 'privacy-sidecar.sqlite');
  const r = await search(store, {
    query: `查询锚词 ${secret}`,
    semanticConfig: { enabled: true, apiType: 'ollama', endpoint: f.url, model: 'mPriv', apiKey: 'provider-key-never-body', dbPath: sidecarPath, lazyMaxDocs: 10 },
  });
  assert.ok(f.requests.length >= 1, '语义开启应确实向假服务发出 HTTP 请求');
  for (const req of f.requests) {
    assert.ok(!req.rawBody.includes(secret), `HTTP 请求体泄露完整密钥: ${req.rawBody}`);
    assert.ok(!req.rawBody.includes(secret.slice(3, 30)), 'HTTP 请求体泄露未打码密钥片段');
    assert.ok(!req.rawBody.includes('provider-key-never-body'), 'apiKey 不得放进请求 body');
    assert.equal(req.headers.authorization, 'Bearer provider-key-never-body');
  }
  assert.ok(!JSON.stringify(r.semantic).includes(secret));
  // 侧车文件原始字节中也不得包含未打码密钥
  const sideBytes = fs.readFileSync(sidecarPath);
  assert.equal(sideBytes.includes(Buffer.from(secret, 'utf8')), false, 'sidecar 文件中不得包含明文密钥');
});

test('自定义 model/endpoint/apiKey 原样透传、模型维度切换隔离跳过与孤儿向量限量清理', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'dim.sqlite');
  const sidecarPath = path.join(dir, 'dim-vectors.sqlite');
  const store = new RecallStore(dbPath);
  t.after(() => store.close());
  seedSession(store, 'sDim', [{ seq: 1, type: 'user/message', time: 1000, text: '查询锚词 维度测试段落' }]);

  // 1) 自定义 model='my-custom-model-v2' + 自定义 Ollama 子路径端点 + 自定义 apiKey
  const fO = await startFakeServer(t, (rec) => {
    const inputs = rec.body.input ?? [];
    return { status: 200, body: { embeddings: inputs.map((s) => String(s).includes('查询锚词') && s.length < 10 ? [1, 0] : [1, 0]) } };
  });
  const cfgO = {
    enabled: true, apiType: 'ollama', endpoint: fO.url + '/custom-ns/api', model: 'my-custom-model-v2',
    apiKey: 'custom-key-abc', dbPath: sidecarPath, topK: 10,
  };
  const rO = await search(store, { query: '查询锚词', semanticConfig: cfgO });
  assert.equal(rO.semantic.used, true);
  assert.equal(rO.semantic.model, 'my-custom-model-v2');
  assert.ok(fO.requests.length >= 1);
  assert.ok(fO.requests.every((r) => r.url === '/custom-ns/api/embed' && r.body.model === 'my-custom-model-v2' && r.headers.authorization === 'Bearer custom-key-abc'));

  // 2) 同一侧车切到 4 维 OpenAI 模型：旧 model 的 2 维向量不会被跨模型误用；往新 model 塞入错误维度 3 维向量也安全跳过
  const vdb = new VectorSidecar(sidecarPath);
  // 往新 model 写一条 3 维脏向量（模拟外部污染/异常），读取时与查询 4 维不一致应跳过
  vdb.upsertMany([{ session_id: 'sDim', seq: 1, text_hash: 'wrong-dim', vec: new Float32Array([1, 2, 3]) }], 'my-4dim-model');
  // 往新 model 塞入一条孤儿行（主库不存在的 session_id），验证限量孤儿清理会删掉它
  vdb.upsertMany([{ session_id: 'ghost-nonexistent-session', seq: 99, text_hash: 'orphanhash', vec: new Float32Array([1, 0, 0, 0]) }], 'my-4dim-model');
  vdb.close();

  const f4 = await startFakeServer(t, (rec) => {
    const inputs = rec.body.input ?? [];
    const data = inputs.map((t, i) => ({ index: i, embedding: String(t).includes('查询锚词') ? [1, 0, 0, 0] : [0.9, 0.1, 0, 0] }));
    return { status: 200, body: { data } };
  });
  const engine = new SemanticEngine({
    mainDbPath: dbPath,
    config: { enabled: true, apiType: 'openai', endpoint: f4.url + '/v1', model: 'my-4dim-model', apiKey: 'k4', dbPath: sidecarPath },
  });
  t.after(() => engine.close());
  const baseVisible = await store.querySessions({ includeSubagents: true });
  const r4 = await search(store, {
    query: '查询锚词',
    semanticEngine: engine,
    semanticConfig: engine.config,
  });
  assert.equal(r4.semantic.used, true);
  assert.equal(r4.semantic.model, 'my-4dim-model');
  assert.ok(r4.hits.some((h) => h.sessionId === 'sDim'));
  // 主库升 schema / 语义切换不得删掉向量 sidecar 文件，model='my-custom-model-v2' 的 2 维缓存仍在
  const vdbAfter = new VectorSidecar(sidecarPath);
  const oldStillThere = vdbAfter.oldestKeysForModel('my-custom-model-v2', 10);
  const orphanGone = vdbAfter.oldestKeysForModel('my-4dim-model', 100).every((r) => r.session_id !== 'ghost-nonexistent-session');
  vdbAfter.close();
  assert.ok(oldStillThere.length >= 1, '切换模型不得删除其它模型的向量缓存');
  assert.ok(orphanGone, '主库已不存在的孤儿向量行应被限量清理删除');

  // 3) 显式检查 cross-dim 不计算 cosine：qVec 4 维、侧车 3 维脏数据不会导致 NaN 或抛错
  const direct = await engine.rerank({
    query: '查询锚词', kws: ['查询锚词'], visible: baseVisible.slice(0, 1), store, limit: 10, offset: 0,
    semanticParam: 'auto', querySessionsFn: (f) => store.querySessions(f), sessionFilter: { includeSubagents: true },
  });
  assert.ok(typeof direct.semantic.used === 'boolean');
});
