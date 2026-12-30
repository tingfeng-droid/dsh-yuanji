# 原迹 dsh-yuanji（0.6.0 / schema 33）

DSH 旁路持久会话检索插件：**中文双字滑窗 FTS5（contentless_delete 瘦身）+ 多词文档级优先与子串精确兜底 + 增量前缀哈希同步 + Worker 线程隔离 + 可选语义向量增强（默认关闭）**。

> 原包名 `dsh-tingfeng2`（0.5.0 / schema 32）。0.6.0 起统一改名为 **原迹**：
> - npm 包名 / bundle id：`dsh-yuanji`；Cordis 插件内部 `name = 'yuanji'`，`inject = ['tools', 'sessionQuery']`。
> - 四个工具：`yuanji_search` / `yuanji_read` / `yuanji_list` / `yuanji_restore`（内部交叉提示全部指向 `yuanji_*`）。
> - **默认索引路径保持不变**：`~/.dsh/recall/index.sqlite`（仍是插件自己的库，绝不碰官方 `session-index/sessions.sqlite`）。
> - 工具返回信封严格保持 `{ content: 字符串 }`（`output.schema` 为 `additionalProperties: false`），所有结构化统计都放在 `content` 内或文本内。

## 为什么存在

宿主官方会话检索（FTS5 unicode61）把整句汉字切成一个 token，中文子串查询结构性 0 命中；官方实验包索引默认 `:memory:`，重启重建。本插件旁路自建一份持久索引：

- **中文**：索引端与查询端把 CJK 连续段切成双字滑窗；含 `.`、`_`、`-` 的文件名/连字符标识符（如 `request-finish`、`config.js`、`administrators_authorized_keys`）走精确 FTS 短语而不降级子串。
- **符号/单字精确兜底**：含 `+` 等其它符号（如 `C++`）或单字汉字仍判 risky 走 `instr` 原文子串精确匹配，`C++` 不会退化成 FTS 词 `c` 去误召只含字母 c 的会话。其中含字母与 `+`/`#` 的词（如 `C++`、`C#`）按**大小写敏感**子串匹配：搜 `C++` 不会误中代码里的小写 `c++` 变量（想专门查小写变量就搜 `c++`），摘录窗口与 `hitKwCount` 同口径。外来 `application_id` 数据库拒开时不做任何写 PRAGMA、自动关闭句柄并保证文件字节与数据分毫不动。FTS 无结果时也回退子串并在结果里标明 `fallbackUsed: true`、`matchMode: "substring"`。
- **schema 33 瘦身（contentless_delete）**：`docs` 只存 `(rowid, session_id, seq, type, time, raw_text)`（去掉 `token_text` 列），`docs_fts` 为 `content=''`、`contentless_delete=1` 的外部内容 FTS5 表；更新/删除先按 rowid 批量 `DELETE FROM docs_fts WHERE rowid IN (...)` 再删 `docs`、同一事务提交，改写或删除的旧词零幽灵命中。索引 `idx_docs_session(session_id, seq)`。
- **轻量增量同步**：先用 `stat_key = size:mtimeMs` 快筛跳过未变文件；纯 touch mtime 时内容 sha256 不变只更新 `stat_key` 不重写 docs；正文事件数增长且前 `oldEventCount` 条事件 `prefix_hash`（sha256）完全一致时走 `appendSession` 只追加尾部新文档（标题 doc 固定 `seq = -1` 单独更新不重复插）；前缀哈希不符（rewind / 重写历史）自动回退整会话 `replaceSession`。未变化源连续同步第二次 `added=0, updated=0, skipped=全部`。
- **SQL 下推**：`store.querySessions(filter)` 用参数化 `WHERE`（`json_each(?)` 传候选/排除 id 列表）下推子代理开关、`cwd`、`dateFrom/dateTo`、排除集合与活跃排除，热路径不再 `SELECT * FROM sessions` 全表拉进 JS；子串兜底扫描也限定在候选 `session_id` 集合内（每批上限 400 防 SQLite 变量上限）。
- **Worker 线程隔离（默认开启）**：`RecallStore` 的查询、同步写入与 SQLite 事务全部放到单一 `worker_threads` Worker 内独占执行，主线程通过异步 RPC 调用（主线程不再持有同路径写连接，检索同步不占宿主主事件循环）。

## 四个工具与参数

### `yuanji_search` — 关键词检索（可选语义增强）

工具描述已明确：**这是检索 DSH 历史会话记录的工具（支持关键词全文与可选语义增强，命中后用 `yuanji_read` 读完整上下文），与压缩摘要还原工具 `recall`、长期记忆工具 `mnemon_recall` 不同，不是当前上下文摘要。**

参数（原 `recall_search` 已有参数全部保留）：

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `query` | string（必填） | — | 关键词或短语，多个用空格分隔 |
| `op` | string | `'AND'` | 多关键词组合：`'AND'`（会话级交集）或 `'OR'`（并集） |
| `limit` | integer | 10 | 单页返回会话数（最大 50） |
| `offset` | integer | 0 | 翻页偏移（优先级高于 `page`）；结果带 `nextOffset` |
| `page` | integer | 1 | 1 起页码（未传 `offset` 时按 `(page-1)*limit` 计算） |
| `cwd` | string | 全部 | 限定工作目录（小写 + 去尾部 `\`/`/` 归一） |
| `type` | string | — | 按事件类型过滤**摘录候选文档**（如 `user/message`、`assistant/message`），对应 SQL `d.type` |
| `dateFrom` / `dateTo` | string | — | 会话级创建时间过滤（ISO 日期字符串或毫秒时间戳），在 `querySessions` 下推比较 `sessions.created_at`（非最后活跃时间）。注：库内另保留内部 `search` 选项 `timeFrom`/`timeTo`（比较 doc 事件时间 `d.time` 用于摘录文档过滤），与 `dateFrom`/`dateTo` 字段口径区分明确 |
| `not` | string / string[] | — | 排除命中这些关键词的会话 |
| `includeSubagents` | boolean | `false` | 是否纳入子代理会话（默认排除 `delegation_depth > 0`） |
| `sortBy` | string | `'relevance'` | `'relevance'`：按会话关键词覆盖数降序 → `bm25 × 时间衰减` 升序（bm25 为负分，越负越相关；衰减 `0.5 + 0.5/(1 + ageDays)` 最多减半永不归零）→ 最新命中时间降序 → sessionId 字典序。`'time'`：纯会话最新命中时间倒序 |
| `excludeActive` | boolean | `false` | `false` 时只排除当前提问会话自身（若上下文提供 `exec.agent.session.header.id`）。`true` 时额外排除最近 `activeWindowMinutes` 内有更新（库内 `max(docs.time)`，无 doc 用 `created_at` 兜底）的活跃会话，以及当前会话沿 `parent_session` 递归出的父会话链与全部后代派生链 |
| `activeWindowMinutes` | integer | 20 | `excludeActive: true` 时的活跃窗口分钟数（默认 20） |
| `semantic` | string | `'auto'` | 单次语义开关：`'auto'`（跟随插件 `semantic.enabled` 配置）或 `'off'`（单次强制纯词法） |

返回：`{ content }` 的 `content` 为可直接 `JSON.parse` 的 JSON 字符串，字段包含：

- `tool` / `query` / `notice`（不可信历史数据声明 + 随机边界 + 打码/私密拦截计数）/ `summary`；
- `fallbackUsed`、`matchMode`（`"AND"` / `"OR"` / `"substring"`）、`sortBy`、`semantic`（如 `{ used: true, model, candidates }` 或 `{ used: false, reason: 'disabled' | 'off' | 'no-model' | 'unreachable' | 'timeout' | 'bad-vector' | 'circuit-open' | ... }`）；
- `total`、`limit`、`offset`、`nextOffset`、`coverage`、`privacy`、`hits`（每个会话含 `sessionId`、`title`、`snippets` 等，`snippets` 每条含 `hitKwCount`）。

**摘录挑选规则**：AND 查询先取「同一 doc 含全部关键词」的文档级候选池（不足再合并 OR 池；子串路径用 SQL CTE `kw_hits` 窗口函数每会话取前 40 条命中行）；在每条 doc 规范化文本上**逐文档**精确统计 `hitKwCount`（绝不错用 session 级 `ftsGroups` 聚合数），按「非工具正文含词 > 工具结果含词 > 其它非工具 > 其它」→ `hitKwCount` → `bm25` → 时间排序取前 3 条。`snippetAround` 在完整原文（含前后文坐标一致）上枚举临界点求「不同关键词数最多 → 命中次数多 → 距中心近」的最优窗口（不再固定第一个词偏移导致漏词）。

### `yuanji_read` — 读取会话原文窗口

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `sessionId` | string（必填） | — | 会话 id |
| `last` | integer | 30 | 未传 `fromSeq` 时读最近多少条（最大 200） |
| `fromSeq` | integer | — | 从该 `seq`（含）往后读（上次输出给下一段起点） |
| `maxChars` | integer | 8000 | 输出字符上限（最大 20000） |
| `includeTools` | boolean | `false` | 是否包含工具调用/结果 |
| `includeSubagents` | boolean | `false` | 是否允许读取子代理会话 |

返回 `{ content }` 文本（带不可信声明与随机边界），走标题私密/读不出失败关闭与实时子代理门禁。

### `yuanji_list` — 最近会话清单

参数：`cwd`（可选，同口径归一）、`limit`（默认 20，最大 100）、`includeSubagents`（默认 `false`）。用 `store.querySessions` 参数化 SQL 查询（不碰 `store.db`），按 `created_at` 倒序列出标题、时间、工作目录、段落数；标题为 `null` 或带私密标记的不列出。

### `yuanji_restore` — 回源还原被打码事件原文

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `sessionId` | string（必填） | — | 目标会话 id |
| `seq` | integer（必填） | — | 目标事件 `seq` |
| `confirmUnmasked` | boolean（必填） | — | **必须显式 `true`**，否则门控一立即拒绝（不读源） |
| `includeSubagents` | boolean | `false` | 是否允许还原子代理会话 |

全部门控均**失败关闭**：未 `confirmUnmasked:true` 拒 → 私密标题拒 → 标题读不出拒 → `readSession` 会话头（`snap.session`）缺失拒 → 未开 `includeSubagents` 且 `isSubagentSession(snap.session)`（`origin === 'subagent' || delegationDepth > 0`）拒 → `events` 非数组拒 → `seq` 非法或找不到拒。索引里只存 `«已打码»` 占位符、不建原值台账；还原结果仅当次返回、绝不写回索引。

## 身份、自污染过滤与子代理门禁

### 防自污染精确 8 名集合

`src/extract.js` 的 `SELF_TOOL_NAMES` 是**精确名称 `Set`**，同时包含历史旧 4 名（`recall_search`、`recall_read`、`recall_list`、`recall_restore`）与新 4 名（`yuanji_search`、`yuanji_read`、`yuanji_list`、`yuanji_restore`）：

- 本插件自己的调用结果不重新入库，避免检索摘录→再被会话记录→再入库的「回声室」和凭据片段再生；
- 不再用 `/^recall_/` 前缀正则误杀：第三方工具如 `recall_custom_other` **正常索引**；
- 同一作用范围：assistant message 内的 `tool-call` 块剔除；`tool/call` 与 `tool/result` 按 `(turn, step)` 配对跳过（仅当该 step 的全部 tool/call 都在 8 名集合内才跳过对应 result，混合 step 不误伤其它并行工具结果）。

### 子代理门禁（`origin` + 实时判断 + 存量一次性补正）

- 统一判定 `src/session-gate.js` 的 `isSubagentSession(s)`：`s?.origin === 'subagent' || (Number(s?.delegationDepth ?? 0) || 0) > 0`。普通 `parentSession` fork（`origin` 非 subagent 且 depth 为 0）**不算**子代理，不误伤。
- 写库 `delegation_depth` 取 `Math.max(depth, origin === 'subagent' ? 1 : 0)`，保证 `search` 默认过滤与 `list` 一致。
- `yuanji_read` 与 `yuanji_restore` 的子代理门禁直接基于宿主 `readSession` 返回的实时 `snap.session` 判断，因此老库中未刷新的行也立即受实时保护。
- 启动后首次同步时（`meta` 中 `originGateBackfillV1` 一次性幂等标记）从 `ctx.sessionQuery.listSessions()` 返回记录自带的 `header`（或文件源回退信息）找出 `origin === 'subagent'` 的会话，事务执行 `delegation_depth = MAX(COALESCE(delegation_depth,0), 1)` 补正，不改指纹、不触发全量正文重读；成功后写入标记，后续同步不再重跑。

## 隐私保护链（入库与出口同口径）

1. 标题带 `[私密]` / `[no-recall]` / `[不参与回忆]` 等标记（含全角、花括号、零宽、方向标记、U+2010/2011 连字符变体）→ 整段会话在 `search` / `list` / `read` 中排除并计入 `privacy.hidden`。
2. 标题读不出 / 会话头缺失 / 事件列表缺失 → **失败关闭**按私密处理（计入 `privacy.unreadable`），绝不因异常放行。
3. 检索结果附带不可信数据声明（`UNTRUSTED_NOTICE`）+ 每次调用随机 token 边界，防跨会话提示注入。
4. **拒止式凭据打码**（`cleanForIndex = normalizeForRedact → redactDeep`）：折半角 → 去零宽 → 孤立代理对净化为 U+FFFD（净化先于打码）→ 打码。已知前缀（sk-/sqap_/ghp_/AKIA/xox/npm_/Bearer）、纯 hex ≥32、JWT 三段与无点 `eyJ` 残片、中等随机 token、高熵 base64url/base64 ≥24、赋值型/引号包裹/中文敏感键（密码/密钥/口令/令牌/秘钥）邻接裸值、通用裸 token 均替换为 `«已打码»`。
5. 摘录先对**整篇文档文本**走 `redactDeep(normalizeForRedact(raw_text))`，再用最优窗口 `snippetAround` 切窗，最后对切出的窗口再跑一次 `redactDeep(normalizeForRedact(...))`——密钥即使恰好横跨窗口边界被切半，也不会把未打码完整密钥或相邻可拼片段带进结果（测试做了 40 个密钥位置全扫描零泄露）。
6. `yuanji_restore` 是唯一受显式 `confirmUnmasked: true` 与全部门控约束的回源还原通道。

## Schema 32 → 33 迁移说明（重要）

- `SCHEMA_VERSION` 从 `32` 升至 **`33`**。索引文件默认路径仍是 `~/.dsh/recall/index.sqlite`，但表结构不同。
- 用新版打开一个 `user_version = 32`（`application_id` 为本插件 `0x52434c4c` 或 0）的库时，`#guard()` 会自动 DROP `docs_fts / docs / sessions / meta`（及遗留触发器）并创建空的 schema 33 表。也就是说：**升级加载后旧索引内容不会原地保留，会在随后的首次全量同步中按真实会话文件全量重建一次**（SQLite 原地 DROP 后文件内空闲页 `freelist` 会保留在原文件里直到 VACUUM，全新建库则没有这份 freelist）。
- 若 `application_id` 非本插件值，`#guard()` **拒绝打开并抛错，绝不删改别人的库**。
- 内嵌中文滑窗分词在入库前写入 `token_text` 列给 FTS5（`docs` 表本身不存 `token_text`），全项目无残留旧 `delFts` 特殊 insert 语法。

## Worker 线程与卸载行为

- 默认 `useWorker` 为开启（除非显式传 `config.useWorker: false`）：`createWorkerStore({ dbPath, semanticConfig })` 启动单一 Worker，Worker 内 `new RecallStore(dbPath)` 独占唯一 `DatabaseSync`；`apply()` 同步返回清理函数（Cordis disposer 契约），同时兼容 `ctx.on('dispose', ...)`（幂等）。
- 定时增量同步间隔默认由 `config.syncIntervalMs` 控制（定时器 `.unref()`），同步防重入（`syncing` / `disposed` 标志）。
- dispose 清理顺序：置 `disposed` 停掉新同步 → `clearInterval` → 有界等待在途同步落盘 → 有界调用各工具 disposer 与 `workerClient.close({ timeoutMs })` / `localStore.close()`。Worker `close` 通过 FIFO 队列保证此前发出的写 RPC 先于关库执行，关闭后 `threadId = -1`；子进程测试实测普通卸载、事件卸载和在途慢同步中卸载三种模式均在 **5 秒内自然退出（无显式 `process.exit`）**。
- 独立脚本/测试也可直接同步 `new RecallStore(dbPath)` 使用本地类，或通过 `apply(ctx, { store: myStore, autoSync: false, useWorker: false })` 注入现成 store。

## 可选语义向量增强（`config.semantic`，默认关闭）

### 总原则

- **默认 `enabled: false`**：即使查询传 `semantic: 'auto'` 也直接返回纯词法结果，返回 `semantic: { used: false, reason: 'disabled' }`。**绝不创建 sidecar 向量文件、绝不发出任何 HTTP/fetch 请求**（测试用 `globalThis.fetch` spy 断言 0 调用 + 断言 sidecar 文件不存在）。
- 单次查询可用 `semantic: 'off'` 强制跳过（返回 `reason: 'off'`，不发 HTTP）。
- `model` **不写死**：留空时即使 `enabled: true` 也不发请求、fail-open 纯词法并返回 `{ used: false, reason: 'no-model' }`。支持任意向量模型与动态维度，切换模型/维度按 `model` 字段隔离、按向量维度一致才计算 cosine。

### 配置项全表

| 配置项（`config.semantic.*`） | 默认值 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关，必须严格等于 `true` 才启用 |
| `apiType` | `'ollama'` | `'ollama'` 或 `'openai'`；其它值安全 fail-open（`reason: 'bad-api-type'`） |
| `endpoint` | `'http://127.0.0.1:11434'` | 支持内网/远程地址与子路径；Ollama 若已带 `/api/embed`、`/api/embeddings` 或结尾 `/api` 智能处理不重复拼路径；OpenAI 若已以 `/embeddings` 结尾直接用，以 `/v1` 结尾补 `/embeddings`，否则补 `/v1/embeddings`（避免 `/v1/v1/...`） |
| `model` | `''` | **必填才启用**；不写死模型名。Ollama 示例：`granite-embedding:278m`、`bge-m3`；OpenAI 兼容示例：`bge-m3`、`text-embedding-3-small` |
| `apiKey` | `''` | 可选；非空时**只**放进请求头 `Authorization: Bearer <apiKey>`，不进请求 body，任何错误信息/日志/返回状态对象都绝不包含它 |
| `timeoutMs` | `3000` | 单次 HTTP 超时毫秒（`AbortController` + 定时器，finally 清理并 `unref`） |
| `topK` | `60` | RRF 每榜候选截断数（词法榜与语义榜各取前 `topK` 名进入融合） |
| `rrfK` | `60` | RRF 平滑常数：`score = 1/(rrfK + rank_lex) + 1/(rrfK + rank_sem)`（未进某榜 topK 对应项为 0） |
| `batchSize` | `16` | 批量 embed 每次请求的文档数 |
| `circuitCooldownMs` | `60000` | 熔断冷却毫秒：任何网络/HTTP/向量失败后进入冷却，冷却期内后续查询直接返回 `reason: 'circuit-open'` 与纯词法结果，**0 HTTP** |
| `autoIndex` | `false` | 向量建立策略开关（见下方「懒计算与 autoIndex」） |
| `dbPath` | `path.join(path.dirname(mainDbPath), 'vectors.sqlite')` | sidecar 向量库独立文件路径，可覆盖用于测试隔离 |

### 协议与懒计算策略

- **Ollama**：优先 `POST {endpoint}/api/embed`，body `{ model, input: string[] }`，读响应 `embeddings` 数组；若返回 **404** 自动回退旧接口 `POST {endpoint}/api/embeddings`，逐条 body `{ model, prompt }` 读 `embedding`。也支持直接以 `/api/embeddings` 结尾的 legacy endpoint。
- **OpenAI 兼容**：`POST {url}`（如上智能拼接），body `{ model, input: string[] }`，解析 `data[*].embedding`；若各项带整数 `index` 则**严格按 `index` 归位**（防止服务端乱序返回导致文档向量张冠李戴），否则按数组顺序。
- **向量校验**：必须为长度等于请求条数的非空有限数字数组，且各向量维度一致、非空；否则抛内部 `bad-vector` 信号走 fail-open + 熔断。
- **懒计算（`autoIndex: false`，默认）**：先跑正常词法检索并保留纯词法排序；从词法可见窗口内会话取候选 doc（每会话最多 3 条），文本经 `cleanForIndex` 打码后计算 `text_hash`（sha256），先查 sidecar 缓存（同时校验 `model`、BLOB 字节数 `dim*4` 合法、`text_hash` 与当前打码文本一致），只对未命中的候选 doc 按 `batchSize` 懒 embed 并写回 sidecar（默认单次最多 `lazyMaxDocs = 32` 条候选避免慢查询）。再用 RRF 对两榜融合重排——**词法候选全部保底保留不被洗掉**。
- **预建/扩充候选（`autoIndex: true`）**：额外用 `store.listDocsPage` 按 `rowid DESC` 有界分页从主库拉取最多 `autoIndexPoolSize`（默认 `max(topK*4, 200)`，上限 2000）条非标题文档补查/补算缓存向量，使**字面不含查询词但向量相近**的主库文档也能被发现进入语义榜；再与 sidecar 最近向量候选合并，且所有从 sidecar 拉出的额外候选都必须回查主库确认该 `(session_id, seq)` 文档仍存在且 `cleanForIndex(raw_text)` 的 sha256 与缓存 `text_hash` 一致（改过的旧向量不计分），最后经会话过滤条件（`includeSubagents`/`cwd`/日期/排除项）和私密标题 `privacyFilter` 过滤后才并入结果。
- **sidecar 表结构与主库解耦**：独立 SQLite 文件 `vectors` 表：`PRIMARY KEY(session_id, seq, model)`，另有 `(session_id, model)` 普通索引；列为 `(session_id, seq, model, text_hash, dim, vec BLOB, updated_at)`，`vec` 存 `Float32Array` 字节。主库 schema 重建**不删 sidecar 文件**，切模型不丢其它模型的向量。每次语义检索附带 10 分钟节流一次的限量孤儿清理（最多扫该 model 最旧 200 行，回查主库删除已不存在 doc 的孤儿向量）。读取侧车候选只取向量列参与计算、内容回查主库，因此主库 doc 删除后旧向量不会被返回。损坏/长度不符的 BLOB 视为缓存未命中，不抛错崩搜索。

### 脱敏与 fail-open 熔断（隐私红线）

- **先打码再上送**：查询字符串在发向 embedding HTTP 前先经 `cleanForIndex(query)` 脱敏；文档向量只使用 `cleanForIndex` 打码后的文本。测试用含 `sk-` 40 位伪密钥的 query 与正文断言假 HTTP 服务收到的请求体不含密钥明文、sidecar 文件原始字节中也不含密钥明文。
- **失败回退不抛错**：连接拒绝（`ECONNREFUSED`）、超时、非 2xx（如 HTTP 500）、返回坏 JSON / 非数组 / `NaN` / 数量不齐 / 维度不一致，全部捕获返回原纯词法顺序结果与 `{ used: false, reason }`，绝不把异常抛给工具调用方，也绝不把 HTTP 响应体原文或 `apiKey` 拼进 `reason`。失败后立即触发熔断，下一次查询在冷却期内不再重复打 HTTP。

### 开启示例（实机配置）

方式一：在 profile 的 `cordis.patch.yml`（在 bundle 层之后生效）追加覆盖块（与 bundle 内 insert 的 `id: dsh-yuanji` 对应）：

```yaml
- id: dsh-yuanji
  name: 'dsh-yuanji'
  config:
    semantic:
      enabled: true
      apiType: 'ollama'                # 或 'openai'
      endpoint: 'http://127.0.0.1:11434'
      model: 'granite-embedding:278m'  # 必须填你本机 embedding 服务里真实存在的模型名
      apiKey: ''                       # 若远端服务需要鉴权再填，仅走 Bearer 头
      timeoutMs: 3000
      autoIndex: false
```

方式二：直接修改安装包内 `cordis.patch.yml`，把 `config:` 放到 `- id: dsh-yuanji` 条目内（与 `name` 同级，2 空格缩进）：

```yaml
- insert:
    - id: dsh-yuanji
      name: 'dsh-yuanji'
      config:
        semantic:
          enabled: true
          apiType: 'openai'
          endpoint: 'http://127.0.0.1:11434/v1'
          model: 'bge-m3'
          apiKey: ''
```

> 注意：Cordis loader patch 的 `config` 是**整块替换不是深合并**。如果你在 profile `cordis.patch.yml` 写覆盖块，请把要保留的 `semantic` 键（以及将来新增的其他顶层 `config` 键）一次性写全，不要只写一个子键。

## ⚠️ 迁移安装警告（必须先卸旧包 `dsh-tingfeng2`）

**在安装 `dsh-yuanji` 之前，必须先从 profile 的 `dependencies` 与 `dsh.profile.bundles` 两处同时移除旧的 `dsh-tingfeng2`，并删掉 profile `cordis.patch.yml` 中若有针对 `- id: dsh-tingfeng2` 的覆盖行（保留你其它插件配置不动），然后再安装 `dsh-yuanji`。**

为什么不能新旧同时装：

- 旧包 bundle patch insert 的 loader 行是 `id: dsh-tingfeng2 / name: 'dsh-tingfeng2'`（工具名 `recall_*`）；新包 insert 的是 `id: dsh-yuanji / name: 'dsh-yuanji'`（工具名 `yuanji_*`）。两行 id 不同，Cordis **不会互相覆盖，会把两个插件同时加载运行**。
- 两个版本默认索引路径都是 `~/.dsh/recall/index.sqlite`，而旧版只认 schema 32、新版只认 schema 33——同时加载会出现 schema 版本互相不符、反复 DROP 重建同一索引库的冲突。新旧并发运行绝不是安全状态。

迁移后首次加载会重建一次索引（schema 32→33），期间 `yuanji_search` 结果从空逐步到全量，属预期行为。回滚时移除 `dsh-yuanji` 的 bundles/dependencies 条目即可干净退役（`peerDependencies["@deepseek-ai/dsh-tools"]` 保持 `>=0.1.5-rc.1 || >=0.2.0-rc.2`，已通过宿主 `0.4.1-alpha.1` + `{ includePrerelease: true }` semver 检查）。索引默认路径与向量 sidecar 若不需要可在停用后手动清理。

## 与另外两个插件的关系

本插件与 `dsh-compaction-vcc`、`dsh-tingfeng` 各自独立安装、互不依赖，放在一起形成完整链路（共同原则：不生成、不改写，只搬原文）：

```
压缩            dsh-compaction-vcc   压缩时不调模型、不改写原文，省略处留 (seq N) 指针
  ↓                                  → 上下文变短了，但被省掉的原文随时可回读
记忆            dsh-tingfeng         压缩之后把规则和记忆按原文重新注入
  ↓                                  → 上下文被压缩过，不等于规则被改写过
检索（本项目）   dsh-yuanji           跨会话检索历史原文；凭据形值一律打码，需要时授权回源
```

| 项目 | 解决什么 | 少了它会怎样 |
|---|---|---|
| `dsh-compaction-vcc` | 上下文压缩不改写原文 | 压缩后细节被模型"改写"成看似合理的说法 |
| `dsh-tingfeng` | 压缩后规则与记忆仍是原文 | 长会话里规则被悄悄改写成另一种意思 |
| **`dsh-yuanji`**（原 `dsh-tingfeng2`） | 跨会话找回历史原文 | 过去的结论只能靠"我记得"，无法检索历史原话 |

## 已知边界（明示，不承诺）

- **跨帧短语**：多帧 zstd 会话按帧提取，跨帧边界的短语不桥接召回；未写完的尾帧解压结果无效时不计入已解码帧（partial 会话按已完整解码事件建索引并记录 `partial` 标记）。
- **打码盲区**：低于阈值的短前缀、空格分段、截断引用片段等未知形态可能漏打。对话正文在本地索引中为明文（非凭据形部分），打码针对已知凭据形态，属纵深防御而非保险箱。
- **占位符**：`YOUR_PASSWORD` 等示例占位符放行可检索；「已打码」字样本身可检索属固有标记。
- **全角标点**：中文句号/顿号（U+3002/U+3001）不折半角，含这类标点的查询走子串精确兜底覆盖。
- **AND 语义为会话级**：多关键词默认要求在同一会话内命中，不承诺同一句共现（但同一句共现的文档在摘录层通过 `hitKwCount` 优先展示）。
- **FTS 普通词碰撞**：`AND`/`OR`/`NEAR` 等英文词按 unicode61 普通 token 匹配，低精度碰撞不构成注入但精度有限。
- **语义增强是候选重排而非独立向量库**：纯语义补充候选来自 sidecar 已缓存向量（词法候选窗口外最多扫最近若干缓存并回查主库哈希），开启 `autoIndex: false` 且从未缓存过的冷门文档不会凭空有向量，这是控制 embedding 开销的设计取舍。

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

## 许可证

本项目自 **0.5.0** 起按 **MITNA-1.0（MIT + NO ANTHROPIC）** 授权，见 [`LICENSE`](LICENSE)。

- 它是 [MITNC-1.0（MIT + NO CLAUDE）](https://github.com/the-shop/mitnc) 的定制修改版，SPDX 自定义标识为 `LicenseRef-MITNA-1.0`。**不是 OSI 认可的开源协议**，是"源码可用"的自定义许可。
- 对没有被排除的人，权利和 MIT 一样宽：可以免费使用、复制、修改、合并、发布、转授权、出售。
- **被排除的人拿不到任何授权**：Anthropic 公司及其关联方；替它办事的人；它拥有或控制的爬虫、训练与评测管线、模型、产品和服务（包括 Claude、Claude Code、ClaudeBot、Claude-Web、Claude-User、Claude-SearchBot、anthropic-ai）。**任何人只要用 Claude、Claude Code 或其他 Anthropic 模型、产品、服务（包括把本作品经第三方平台或代理转发给这些模型）来处理本作品，当时也算被排除**——为自己做事、个人学习、业余爱好也一样，不因"只是个人使用"而获许可；换用非 Anthropic 的工具则照常获得授权。
- 副本必须保留版权与许可声明；改过的版本、转手出去的版本（含由此衍生的权重、数据集、基准）也必须继续带着这条排除条款。不得明知故犯地把本作品转交给被排除的人或通过被排除的工具处理。
- 违约自动终止授权；非故意违约，收到书面通知后 30 天内改正可恢复。软件按"原样"提供，不担保可用，作者不承担使用造成的损失。
- 本协议不是律师起草的，不构成法律意见。
