# 开发与测试参考（原迹 dsh-yuanji）

> 本文件收录面向贡献者与维护者的实现细节、内部字段口径、存储表结构、Worker 生命周期与变异测试纪律。
> 普通用户安装与日常使用请直接看 [README.md](../README.md)。

## 内部标识与存储约定

- 包名 / bundle id：`dsh-yuanji`；Cordis 插件内部 `name = 'yuanji'`，`inject = ['tools', 'sessionQuery']`。
- 四个工具：`yuanji_search` / `yuanji_read` / `yuanji_list` / `yuanji_restore`。
- 默认索引路径：`~/.dsh/recall/index.sqlite`（插件自建库，`application_id = 0x52434c4c`，绝不写官方 `session-index/sessions.sqlite`）。
- 工具返回信封统一为 `{ content: 字符串 }`（`output.schema` 为 `additionalProperties: false`），结构化统计放在 `content` 内的 JSON 字符串或文本中。

## 索引、同步与查询实现要点

- **中文分词与标识符**：中文连续段按双字滑窗入 FTS5；含 `.`、`_`、`-` 的文件名/标识符（如 `request-finish`、`config.js`）走精确 FTS 短语；含其他符号（如 `C++`）或单字汉字走 `instr` 原文子串兜底，其中含字母与 `+`/`#` 的词按大小写敏感匹配。`normalizeText` 还会对驼峰/字母数字边界拆分子词（如 `schema20` 可被 `schema` 命中，同时整词仍精确可查）。
- **schema 33（contentless_delete）**：`docs` 只存 `(rowid, session_id, seq, type, time, raw_text)`，不存 `token_text`；`docs_fts` 使用 `content=''`、`contentless_delete=1` 外部内容表。更新/删除先按 rowid 批量删 `docs_fts` 再删 `docs`，同一事务提交；索引 `idx_docs_session(session_id, seq)`。
- **增量同步**：`stat_key = size:mtimeMs` 快筛未变文件；仅 touch mtime 时哈希不变只更新 `stat_key`；正文增长且前 `oldEventCount` 条 `prefix_hash`（sha256）一致时只追加尾部（标题 doc 固定 `seq = -1` 单独更新）；前缀哈希变化（rewind / 重写历史）回退整会话替换。未变化源二次同步 `added=0, updated=0`。
- **SQL 下推**：候选/排除会话 id、`cwd`、日期与活跃过滤通过参数化 SQL（含 `json_each(?)`）下推执行，子串兜底扫描限制在候选 `session_id` 集合内分批处理（每批 400）。
- **Worker 与卸载**：默认 `useWorker: true` 时在单一 `worker_threads` Worker 中持有唯一 `DatabaseSync`；卸载时先停同步定时器、等待在途同步落盘（有界预算 `disposeBudgetMs` 默认 4000ms），再关 Worker 与库，保证卸载在 5 秒内自然退出、不强制 `process.exit`。

## Schema 32 → 33 迁移细节

- `SCHEMA_VERSION = 33`。用新版打开 `user_version = 32` 且 `application_id` 为 `0x52434c4c`（或 0）的本插件库时，守卫会自动 DROP 旧表并建立空 schema 33 表，随后在首次全量同步中按真实会话文件重建索引（不会保留旧索引行）。
- 若 `application_id` 非本插件值，守卫拒绝打开并抛错，不做任何写 PRAGMA，文件字节保持不变。
- 升级后首次全量重建期间，检索命中数会随索引增长从少到多，属正常现象。

## 自污染过滤与子代理门禁实现

- `src/extract.js` 的 `SELF_TOOL_NAMES` 精确集合包含 8 个名字：旧名 `recall_search`、`recall_read`、`recall_list`、`recall_restore` 与新名 `yuanji_search`、`yuanji_read`、`yuanji_list`、`yuanji_restore`；自身调用不重新入库，避免回声室和凭据片段再生；第三方工具名即使以 `recall_` 开头（如 `recall_custom_other`）也正常索引。混合工具 step 中只跳过属于这 8 名的调用，不误伤同 step 其他工具结果。
- 子代理判定统一走 `src/session-gate.js`：`s?.origin === 'subagent' || (Number(s?.delegationDepth ?? 0) || 0) > 0`。普通 fork（仅 `parentSession` 非空、`origin` 非 subagent 且 depth 为 0）不算子代理。写库 `delegation_depth` 取 `Math.max(depth, origin === 'subagent' ? 1 : 0)`；读取与还原时基于宿主 `readSession` 返回的实时 `snap.session` 判定。启动首次同步会用 `meta` 中的 `originGateBackfillV1` 标记做一次存量 `origin === 'subagent'` 记录补正（只补 `delegation_depth`，不重读正文）。

## 隐私与打码实现

- 私密标题标记：`[私密]`、`[no-recall]`、`[不参与回忆]`（匹配前做全角折半角、去零宽/方向标记、连字符 U+2010/2011 折半角等归一）。
- 标题读不出、会话头或事件缺失时一律「失败关闭」按私密排除，计入 `privacy.hidden` 或 `privacy.unreadable`。
- 检索结果外层附带不可信数据声明与每次调用随机 token 边界。
- 入库与输出都做 `cleanForIndex = redactDeep(normalizeForRedact(...))`：折半角 → 去零宽 → 净化孤立代理对（替换为 U+FFFD）→ 打码为 `«已打码»`；摘录先对整篇文档打码再切窗口，切完窗口再对窗口打码一次，防止密钥横跨切窗边界泄露。

## 工具返回与摘录规则细节

- `yuanji_search` 的 `content` 可 `JSON.parse` 为对象，包含 `tool` / `query` / `notice` / `summary` / `fallbackUsed` / `matchMode`（`"AND"` / `"OR"` / `"substring"`）/ `sortBy` / `semantic` / `total` / `limit` / `offset` / `nextOffset` / `coverage` / `privacy` / `hits`（`snippets` 每条含 `hitKwCount`）。
- 内部搜索选项除工具参数 `dateFrom`/`dateTo`（比较会话 `created_at`）外，还有库内选项 `timeFrom`/`timeTo`（比较文档事件时间 `d.time`）。
- `excludeActive: false`（默认）只排除当前提问会话自身；`true` 时额外排除 `activeWindowMinutes`（默认 20）内有新文档的活跃会话，以及当前会话沿 `parent_session` 的父链与后代派生链。
- `sortBy: 'relevance'`（默认）排序键依次为：会话关键词覆盖数降序 → `bm25 × 时间衰减` 升序（bm25 为负分；时间衰减因子 `0.5 + 0.5/(1 + ageDays)` 在 0.5~1 之间）→ 最新命中时间降序 → sessionId 字典序。
- 摘录挑选：AND 查询优先取同一文档含全部关键词的候选；按「非工具正文 > 工具结果 > 其它非工具 > 其它」→ 单文档精确 `hitKwCount` → `bm25` → 时间取前 3 条；`snippetAround` 在完整原文上枚举临界点选「覆盖不同关键词最多」的最优窗口。
- `yuanji_restore` 门控顺序（全部失败关闭）：`confirmUnmasked === true` → 标题非空且无私密标记 → `readSession` 会话头存在 → `events` 为数组 →（若未开 `includeSubagents`）实时头非子代理 → 目标 `seq` 存在。索引库只存占位符、无原值映射，还原结果仅当次返回、不写回索引。

## 可选语义向量增强的实现细节

- 总原则：默认 `enabled: false`，不发任何 HTTP 请求、不建向量 sidecar 文件；`model` 留空时也保持纯词法（`reason: 'no-model'`）。
- `endpoint` 智能拼接：Ollama 识别已带 `/api/embed`、`/api/embeddings` 或 `/api` 结尾的地址（优先 `POST /api/embed` body `{ model, input: string[] }`；404 回退 `/api/embeddings` body `{ model, prompt }`）；OpenAI 模式若地址以 `/embeddings` 结尾直接用，以 `/v1` 结尾补 `/embeddings`，否则补 `/v1/embeddings`。
- OpenAI 返回若带 `index` 字段则严格按 `index` 归位（防乱序），否则按数组顺序；向量必须维度一致且为有限数值。
- 懒计算（`autoIndex: false` 默认）：先跑词法检索，从可见候选会话取候选 doc（每会话最多 3 条），按打码文本 sha256（`text_hash`）查 sidecar 缓存，未命中的按 `batchSize`（默认 16）批量请求向量（单次默认最多 `lazyMaxDocs = 32` 条），与词法榜用 RRF（`rrfK = 60`、`topK = 60`）融合，词法候选全部保底保留。
- 预建候选（`autoIndex: true`）：额外按 `rowid DESC` 分页拉最多 `autoIndexPoolSize`（默认 `max(topK*4, 200)`，上限 2000）条非标题文档补算向量，合并 sidecar 最近缓存；所有额外候选回查主库核对文档仍存在且 `text_hash` 一致，并再过一遍会话过滤和私密标题检查后才并入结果。
- sidecar 向量库默认路径为 `主库目录/vectors.sqlite`（`semantic.dbPath` 可覆盖），表 `vectors` 主键 `(session_id, seq, model)`，存 `text_hash, dim, vec BLOB(Float32Array), updated_at`；主库 schema 重建不删 sidecar；每 10 分钟节流做一次最多 200 行孤儿向量清理。
- 隐私与熔断：查询与文档在发向 embedding HTTP 前先做 `cleanForIndex` 打码；`apiKey` 只进 `Authorization: Bearer` 请求头、不进 body，也不出现在错误信息与日志中。任何网络/超时/HTTP 非 2xx/向量格式错误都回退纯词法结果（fail-open）并进入 `circuitCooldownMs`（默认 60000ms）熔断冷却，冷却期内 0 HTTP 请求。

---

以下测试与变异测试说明保留自 0.6.0 原始开发记录（其中涉及的「schema 32→33 迁移警告」属于老版本升级场景，新装用户无需操作）：

## 开发、测试与变异测试

环境要求：Node.js 22+（使用内置 `node:sqlite` 的 `DatabaseSync` / `backup` 与内置 `node:test`），**无新增外部运行时依赖**（唯一 peer 依赖为宿主提供的 `@deepseek-ai/dsh-tools`）。

### 运行测试

```bash
npm test
```

`package.json` 的 `scripts.test` 为：

```json
"test": "node --no-warnings --test \"test/**/*.test.js\""
```

**为什么不用 `node --no-warnings --test test/`？** 在 Windows + Node v22.23.2 实测把目录 `test/` 作为位置参数传给 `--test` 会报 `Error: Cannot find module '...\test'`（MODULE_NOT_FOUND，测试数为 1 fail）；而不带参数的 `node --test` 又会把 `test/helpers/*.js` 辅助模块也当成测试文件执行。使用 Node 内建 glob `"test/**/*.test.js"` 只匹配真正的测试文件，Windows 下稳定执行。单独跑某个测试文件可以直接 `node --no-warnings --test test/semantic.test.js`（传**具体文件路径**正常）。

测试文件覆盖：

- `test/identity.test.js`：包名/版本/patch/内部 `name`/4 工具注册/交叉提示无残留 `recall_*`、8 名精确自污染过滤（含 `recall_custom_other` 第三方不误伤）、`isRisky` 收窄（`. _ -` 放行、`C++` 不误召）。
- `test/retrieval.test.js`：FTS 标识符短语命中、`C++` 精确子串、子串兜底多词重排、`snippetAround` 多词最优窗口与代理对安全、文档级全词优先与角色优先、40 密钥全位置窗口截切打码零泄露、`page`/`limit`/`sortBy` 稳定排序、`excludeActive` 默认关与开启行为。
- `test/gate.test.js`：`origin:'subagent'` + `depth:0` 门禁矩阵（search/list 默认排除、`yuanji_read` 拦截、未开 `includeSubagents` 的 `yuanji_restore` 在 `confirmUnmasked:true` 下仍拒绝、开启后走通其余门控）、普通 fork 不误伤、私密/null 标题失败关闭、`originGateBackfillV1` 幂等补正。
- `test/store33.test.js`：schema 33 结构（contentless_delete、`docs` 无 `token_text`、无触发器）、replace/append/remove 后 FTS 直查与 rowid 集合一致零幽灵残留、32→33 自动重建与 foreign `application_id` 拒绝不毁库。
- `test/sync-incremental.test.js`：stat 免哈希快筛与纯 touch mtime 只改 stat_key、追加只插新 seq（旧 doc rowid 不变）与标题单独更新、rewind 改前文触发 replace 旧词连 FTS 都清零、partial 尾帧处理、二次 sync 全 skipped 幂等、仅给 fingerprint 的旧替身兼容。
- `test/sql-pushdown.test.js`：200 组伪随机过滤条件 SQL 下推 vs JS 全表参考实现差分完全一致；热路径 `prepare` spy 断言无 `SELECT * FROM sessions` 且有 WHERE / `json_each` 下推。
- `test/worker-lifecycle.test.js` + `test/helpers/worker-child.mjs`：Worker 独占 DB（主线程无 `store.db`）、close 后 `threadId === -1`、dispose 后目录可删、普通 dispose / `ctx.emitDispose` / 在途慢同步中 dispose 三种子进程场景均 ≤5s 自然退出（exit 0）。
- `test/semantic.test.js`：默认关 / `semantic:'off'` / 空 `model` 时 `globalThis.fetch` 0 调用与 0 sidecar 文件且纯词法结果完全一致；Ollama `/api/embed` 与 404 回退 `/api/embeddings`（`{model, prompt}`）；OpenAI 乱序 `index` 归位；sidecar 表结构、PK 与索引、缓存复用与 `text_hash` 变更重算、主库隔离；RRF 语义相近上浮与精确词法 Top1 保住；HTTP 500（含回显 apiKey 防泄露）/超时/连不上/坏向量 fail-open 与熔断二次 0 HTTP；sidecar 损坏 BLOB 容错；查询与文档出网打码与 sidecar 不落明文密钥；自定义 `model`/子路径 `endpoint`/`apiKey` 透传、跨模型/跨维度隔离与孤儿向量限量清理。

**关于 `@deepseek-ai/dsh-tools` 测试桩**：仓库不把 `node_modules` 提交进 git。测试辅助 `test/helpers/env.mjs` 的 `ensureToolStub()` 会在**仓库内被 `.gitignore` 忽略的 `node_modules/@deepseek-ai/dsh-tools/`** 下写最小桩（`package.json` `type: module` + `export const defineTool = (o) => ({ ...o, __testDefineTool: true });`），前提是系统里解析不到真实包（绝不覆盖真实安装包）。`test/worker-lifecycle.test.js` 的子进程直接 import `src/plugin.js` 依赖该目录桩存在；如果你在干净的新 clone / detached worktree 里要直接跑子进程测试而不先经其它测试，先执行一次：

```bash
node -e "import('./test/helpers/env.mjs').then(m => m.ensureToolStub())"
```

或手动在 `node_modules/@deepseek-ai/dsh-tools/` 写入上述最小桩。核心工具逻辑在 `src/tools.js`（不 import `dsh-tools`），纯逻辑测试无需桩。

### 变异测试（红队自验）

开发过程中对 10 项关键变异在隔离的 detached git worktree 内执行了「复制 `.bak` → 修改 → 跑对应测试文件 → `finally` 用 `.bak` 字节还原 → 删除 `.bak` → 校验 SHA256 与改前完全一致 → 全量测试复跑全绿」流程，10 项全部精准变红（全部被杀）：

- 原 3 项等价变异：`isRisky` 改回放行全部非词、去掉文档级全词/多词命中重排、`snippetAround` 退回固定 60 字符偏移；
- 新增关键变异：去掉 `origin === 'subagent'` 判断、删掉 `docs_fts` 删除清理、增量 append 不校验 `prefixHash`、语义绕过 `enabled:false` 默认开启、删掉语义 fail-open catch 抛异常、跳过 query 打码；
- Worker 扩展变异：dispose 时不向 Worker 发送 close 也不 terminate。

后续复核/维护如需独立复跑变异，建议同样在临时 worktree 或完整目录副本中按上述 `.bak` + SHA256 还原纪律执行，绝不在主工作区用 `git checkout --` 覆盖未提交改动。本仓库不再引用旧版已不存在的 `test/closure.js`、`test/truth.js`、`test/build.js` 等脚本。
