import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, ensureToolStub, makeTempDir, makeMockCtx, findTool } from './helpers/env.mjs';
import { buildDocs, isRecallName, SELF_TOOL_NAMES } from '../src/extract.js';

ensureToolStub();
const pluginMod = await import('../src/plugin.js');

test('身份统一：package.json / .gitignore / cordis.patch.yml / plugin name / DB 默认路径', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-yuanji');
  assert.equal(pkg.version, '0.6.0');
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-tools'], '>=0.1.5-rc.1 || >=0.2.0-rc.2');
  assert.ok(pkg.files.includes('src'));
  assert.ok(pkg.files.includes('cordis.patch.yml'));
  assert.ok(pkg.files.includes('README.md'));
  assert.ok(typeof pkg.scripts.test === 'string' && pkg.scripts.test.length > 0);

  const gi = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8').split(/\r?\n/).map((s) => s.trim());
  assert.ok(!gi.includes('test/'), '.gitignore 不得再忽略 test/');
  assert.ok(gi.includes('node_modules/'));

  const patch = fs.readFileSync(path.join(REPO_ROOT, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /- id: dsh-yuanji/);
  assert.match(patch, /name: 'dsh-yuanji'/);
  assert.ok(!patch.includes('- id: dsh-tingfeng2'));
  assert.match(patch, /enabled: true/); // 注释示例含开启配置

  assert.equal(pluginMod.name, 'yuanji');
  assert.deepEqual(pluginMod.inject, ['tools', 'sessionQuery']);
  assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'src', 'plugin.js'), 'utf8').includes("'.dsh', 'recall', 'index.sqlite'"));
});

test('apply 注册 4 个 yuanji_* 工具，文案无旧 recall_* 交叉提示且 search 区分 recall/mnemon_recall', async (t) => {
  const dir = makeTempDir(t);
  const ctx = makeMockCtx();
  const cleanup = pluginMod.apply(ctx, {
    dbPath: path.join(dir, 'index.sqlite'),
    source: { list: async () => [], read: async () => { throw new Error('unused'); } },
    autoSync: false,
  });
  const names = ctx.tools.registered.map((r) => r.name).sort();
  assert.deepEqual(names, ['yuanji_list', 'yuanji_read', 'yuanji_restore', 'yuanji_search']);

  for (const tdef of ctx.tools.registered) {
    assert.ok(!/recall_search|recall_read|recall_list|recall_restore/.test(tdef.description), `工具 ${tdef.name} 描述残留旧名`);
    assert.match(tdef.description, /原迹/);
  }
  const sDesc = findTool(ctx, 'yuanji_search').description;
  assert.match(sDesc, /yuanji_read/);
  assert.match(sDesc, /recall/);
  assert.match(sDesc, /mnemon_recall/);
  assert.match(sDesc, /历史会话/);
  assert.match(sDesc, /不是当前上下文摘要/);
  assert.equal(typeof findTool(ctx, 'yuanji_read').parameters.sessionId.description, 'string');
  assert.match(findTool(ctx, 'yuanji_read').parameters.sessionId.description, /yuanji_search/);
  assert.equal(typeof findTool(ctx, 'yuanji_restore').parameters.sessionId.description, 'string');

  for (const f of ['src/plugin.js', 'src/tools.js']) {
    const code = fs.readFileSync(path.join(REPO_ROOT, f), 'utf8');
    assert.ok(!/recall_search|recall_read|recall_list|recall_restore/.test(code), `${f} 残留旧工具名交叉文案`);
  }
  assert.deepEqual(Object.keys(ctx.tools.registered[0].output.schema.properties), ['content']);
  assert.equal(ctx.tools.registered[0].output.schema.additionalProperties, false);

  await cleanup();
  // 幂等：再调一次或 emit dispose 不报错
  await ctx.emitDispose();
});

test('防自污染精确名单：新旧 8 个名字精确屏蔽，第三方 recall_custom_other 正常索引', () => {
  assert.equal(SELF_TOOL_NAMES.size, 8);
  for (const n of ['recall_search', 'recall_read', 'recall_list', 'recall_restore', 'yuanji_search', 'yuanji_read', 'yuanji_list', 'yuanji_restore']) {
    assert.equal(isRecallName(n), true, n);
  }
  assert.equal(isRecallName('recall_custom_other'), false);
  assert.equal(isRecallName('yuanji_other'), false);

  const events = [
    { type: 'assistant/message', seq: 1, time: 1, data: { message: { content: [
      { type: 'tool-call', name: 'yuanji_search', arguments: '{"query":"secretEchoNew"}' },
      { type: 'tool-call', name: 'recall_search', arguments: '{"query":"secretEchoOld"}' },
      { type: 'tool-call', name: 'recall_custom_other', arguments: '{"query":"thirdPartyEcho"}' },
      { type: 'text', text: '正文保留' },
    ] } } },
    // 纯本族 step：result 跳过
    { type: 'tool/call', seq: 2, time: 2, data: { turn: 1, step: 1, name: 'yuanji_search', arguments: '{}' } },
    { type: 'tool/call', seq: 3, time: 3, data: { turn: 1, step: 1, name: 'recall_read', arguments: '{}' } },
    { type: 'tool/result', seq: 4, time: 4, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'ownResultShouldSkip' }] } } },
    // 混合 step（本族 + Bash）：result 不跳过
    { type: 'tool/call', seq: 5, time: 5, data: { turn: 1, step: 2, name: 'recall_list', arguments: '{}' } },
    { type: 'tool/call', seq: 6, time: 6, data: { turn: 1, step: 2, name: 'Bash', arguments: 'ls' } },
    { type: 'tool/result', seq: 7, time: 7, data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'mixedStepBashResult' }] } } },
    { type: 'tool/call', seq: 8, time: 8, data: { turn: 2, step: 1, name: 'recall_custom_other', arguments: 'thirdPartyCallArgs' } },
  ];
  const docs = buildDocs(events);
  const allText = docs.map((d) => d.text).join('\n');
  assert.ok(!allText.includes('secretEchoNew'), 'yuanji_search tool-call 块未剔除');
  assert.ok(!allText.includes('secretEchoOld'), 'recall_search tool-call 块未剔除');
  assert.ok(allText.includes('thirdPartyEcho'), '第三方 recall_custom_other 块被误杀');
  assert.ok(allText.includes('正文保留'));
  assert.ok(!allText.includes('ownResultShouldSkip'), '纯本族 step result 未跳过');
  assert.ok(allText.includes('mixedStepBashResult'), '混合 step result 被误伤');
  assert.ok(allText.includes('thirdPartyCallArgs'), '第三方工具 tool/call 被误杀');
});
