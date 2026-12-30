// 原迹（dsh-yuanji）四个工具的纯业务逻辑与 schema 规格（不 import @deepseek-ai/dsh-tools，便于零桩单测）。
// plugin.js 只负责用宿主 defineTool 包装这里导出的规格与 execute。

import crypto from 'node:crypto';
import { extractEventText } from './extract.js';
import { isPrivateTitle, publish, redactDeep, UNTRUSTED_NOTICE } from './privacy.js';
import { normalizeForRedact } from './tokenize.js';
import { isSubagentSession } from './session-gate.js';

export const TOOL_NAMES = Object.freeze({
  search: 'yuanji_search',
  read: 'yuanji_read',
  list: 'yuanji_list',
  restore: 'yuanji_restore',
});

export const OUTPUT = Object.freeze({
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { content: { type: 'string', required: true } },
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.content ?? '') }],
});

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_SEARCH_JSON_CHARS = 24000;

function currentSessionId(exec) {
  const id = exec?.agent?.session?.header?.id;
  return typeof id === 'string' && id ? id : undefined;
}

function clampInt(v, def, max) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : def;
}

function nonNegInt(v, def, max) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), max) : def;
}

function fmtTime(ms) {
  if (!ms) return '未知时间';
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
}

function coverageNote(cov) {
  const parts = [`索引覆盖 ${cov.indexedSessions}/${cov.totalSessions} 个会话`];
  if (cov.lastSyncAt) parts.push(`最近同步 ${fmtTime(cov.lastSyncAt)}`);
  if (cov.indexedSessions < cov.totalSessions) parts.push('索引尚未建全，结果可能不完整');
  if (cov.lastSyncError) parts.push(`最近同步出错：${cov.lastSyncError}`);
  return parts.join('，');
}

/** 静态工具规格（description 中的交叉提示全部使用 yuanji_* 新工具名）。 */
export function buildToolSpecs() {
  return [
    {
      name: TOOL_NAMES.search,
      description:
        '原迹历史会话库检索：检索 DSH 历史会话记录（支持关键词全文与可选语义增强，命中后用 yuanji_read 读完整上下文），返回命中会话与原文片段。' +
        '注意：本工具检索的是历史会话原文库，与压缩摘要还原工具 recall、长期记忆工具 mnemon_recall 不同，不是当前上下文摘要。' +
        '已知文件名、函数名、报错文本、某个决定或专有名词时用它直接定位；多个关键词默认 AND（会话级，摘录优先挑同条全词共现），可设 op=OR；' +
        '单字中文或特殊符号自动走原文子串兜底（C++、C# 等含字母与 +/# 的词按大小写精确匹配，不会误中小写 c++ 变量）。默认按相关度排序（sortBy=relevance），可选 sortBy=time 纯时间倒序；' +
        '默认排除子代理会话与当前提问会话自身，excludeActive=true（默认 false）才额外排除近期活跃会话与父子派生会话。' +
        'content 为 JSON 字符串，含 fallbackUsed、matchMode、semantic、total、nextOffset、hits 等字段。',
      parameters: {
        query: { type: 'string', required: true, description: '关键词或短语，多个用空格分隔。' },
        op: { type: 'string', description: '多关键词组合方式：AND（默认）或 OR。' },
        limit: { type: 'integer', description: `最多返回多少个会话，默认 ${DEFAULT_LIMIT}，最大 ${MAX_LIMIT}。` },
        offset: { type: 'integer', description: '翻页偏移（从 0 开始），配合上一页返回的 nextOffset 使用；优先于 page。' },
        page: { type: 'integer', description: '可选页码（从 1 开始），未传 offset 时按 (page-1)*limit 计算偏移。' },
        cwd: { type: 'string', description: '可选：只查该工作目录的会话（小写、去尾斜杠归一）；不传则查全部工作目录。' },
        type: { type: 'string', description: '可选：按事件类型过滤摘录文档（如 user/message、assistant/message）。' },
        not: { type: 'string', description: '可选：排除含这些关键词的会话（空格分隔，命中任一即排除）。' },
        dateFrom: { type: 'string', description: '可选：会话创建时间下界（ISO 日期如 2026-12-01 或毫秒时间戳），比 sessions.created_at。' },
        dateTo: { type: 'string', description: '可选：会话创建时间上界（ISO 日期或毫秒时间戳），比 sessions.created_at。' },
        includeSubagents: { type: 'boolean', description: '是否纳入子代理会话，默认 false。' },
        sortBy: { type: 'string', description: '排序方式：relevance（默认，相关度×温和时间衰减）或 time（纯时间倒序）。' },
        excludeActive: { type: 'boolean', description: '是否额外排除近期活跃会话及当前会话的父子派生会话，默认 false（只排除当前提问会话自身）。' },
        activeWindowMinutes: { type: 'integer', description: 'excludeActive=true 时的活跃窗口分钟数，默认 20。' },
        semantic: { type: 'string', description: '语义增强单次开关：auto（默认，受插件 semantic.enabled 配置控制）或 off（单次强制纯词法）。' },
      },
    },
    {
      name: TOOL_NAMES.read,
      description:
        '原迹历史会话库原文读取：读取一个历史会话的对话原文窗口（含被压缩遮蔽的旧内容）。默认给最近 30 条；' +
        '要从更早处连续读时传 fromSeq（上次输出会给下一段起点）。includeTools=true 时连同工具调用与结果一起读。' +
        '属于原迹历史会话库工具（非上下文摘要还原）。',
      parameters: {
        sessionId: { type: 'string', required: true, description: 'yuanji_search / yuanji_list 给出的会话 id。' },
        last: { type: 'integer', description: '读最近多少条对话，默认 30，最大 200。' },
        fromSeq: { type: 'integer', description: '从该 seq（含）往后读；不传则读最近 last 条。' },
        maxChars: { type: 'integer', description: '输出字符上限，默认 8000，最大 20000。' },
        includeTools: { type: 'boolean', description: '是否包含工具调用/结果，默认 false。' },
        includeSubagents: { type: 'boolean', description: '是否允许读取子代理会话，默认 false（与 yuanji_search / yuanji_list 策略一致）。' },
      },
    },
    {
      name: TOOL_NAMES.list,
      description:
        '原迹历史会话库清单：列出历史会话（标题、时间、工作目录），默认跨全部工作目录、按创建时间倒序、不含子代理会话。' +
        '属于原迹历史会话库工具，定位到目标后可用 yuanji_read 读原文、yuanji_search 按词检索。',
      parameters: {
        cwd: { type: 'string', description: '可选：只列该工作目录的会话。' },
        limit: { type: 'integer', description: '最多列多少个，默认 20，最大 100。' },
        includeSubagents: { type: 'boolean', description: '是否纳入子代理会话，默认 false。' },
      },
    },
    {
      name: TOOL_NAMES.restore,
      description:
        '原迹历史会话库回源还原：回源还原某条被打码事件的原始文本（不从索引取，索引里只有占位符）。须显式 confirmUnmasked=true 才返回明文；' +
        '私密标题/标题读不出/未开 includeSubagents 的子代理会话/会话头或事件缺失一律失败关闭。本工具不保存任何原值映射（无台账），' +
        '还原结果仅当次返回，不写回索引。属于原迹历史会话库工具，与压缩摘要工具 recall 无关。',
      parameters: {
        sessionId: { type: 'string', required: true, description: 'yuanji_search / yuanji_list / yuanji_read 给出的会话 id。' },
        seq: { type: 'integer', required: true, description: '要还原的事件序号（seq）。' },
        confirmUnmasked: { type: 'boolean', required: true, description: '必须显式传 true 才返回明文；不传或 false 一律拒绝，不返回原文。' },
        includeSubagents: { type: 'boolean', description: '是否允许还原子代理会话，默认 false。' },
      },
    },
  ];
}

/**
 * 创建四个工具 execute 函数。
 * deps: { store, ctx, searchFn(opts), isDisposed() }
 */
export function createToolExecutors(deps) {
  const { store, ctx, searchFn, isDisposed = () => false } = deps;

  async function searchExec(args, exec) {
    if (isDisposed()) return { content: '插件正在卸载，请稍后再试。' };
    const query = typeof args?.query === 'string' ? args.query.trim() : '';
    if (!query) return { content: '请提供要检索的关键词：query 不能为空或只有空白。' };
    const limit = clampInt(args.limit, DEFAULT_LIMIT, MAX_LIMIT);
    const offset = args.offset != null && Number.isFinite(Number(args.offset))
      ? nonNegInt(args.offset, 0, 100000)
      : (args.page != null ? (clampInt(args.page, 1, 100001) - 1) * limit : 0);
    const sortBy = args.sortBy === 'time' ? 'time' : 'relevance';
    try {
      const res = await searchFn({
        query,
        cwd: typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined,
        limit,
        offset,
        op: args.op === 'OR' ? 'OR' : 'AND',
        includeSubagents: args.includeSubagents === true,
        sortBy,
        excludeActive: args.excludeActive === true,
        activeWindowMinutes: clampInt(args.activeWindowMinutes, 20, 10080),
        semantic: args.semantic === 'off' ? 'off' : 'auto',
        types: typeof args.type === 'string' && args.type ? [args.type] : undefined,
        not: typeof args.not === 'string' && args.not ? args.not : undefined,
        dateFrom: args.dateFrom,
        dateTo: args.dateTo,
        excludeSession: currentSessionId(exec),
      });
      const p = res.privacy ?? { redacted: 0, hidden: 0, unreadable: 0 };
      const notes = [UNTRUSTED_NOTICE, `随机边界：${crypto.randomBytes(8).toString('hex')}`];
      if (p.redacted > 0) notes.push(`其中 ${p.redacted} 处疑似凭据已打码。`);
      if (p.hidden > 0) notes.push(`另有 ${p.hidden} 个会话带私密标记已整段排除。`);
      if (p.unreadable > 0) notes.push(`另有 ${p.unreadable} 个会话标题读不出已按私密跳过。`);
      const payload = {
        tool: TOOL_NAMES.search,
        query,
        notice: notes.join('\n'),
        summary: res.hits.length
          ? `命中「${query}」的会话 ${res.total} 个${res.fallbackUsed ? '（全文未中，已用原文子串兜底）' : ''}，matchMode=${res.matchMode}`
          : `没有命中「${query}」的历史会话，可换更短关键词、op=OR 或用 yuanji_list 查看清单`,
        fallbackUsed: res.fallbackUsed,
        matchMode: res.matchMode,
        sortBy: res.sortBy,
        semantic: res.semantic,
        total: res.total,
        limit,
        offset,
        nextOffset: res.nextOffset,
        coverage: res.coverage,
        hits: res.hits,
      };
      let content = JSON.stringify(payload);
      // 超长时从尾部会话或片段收束，保持 content 始终是合法 JSON 字符串
      while (content.length > MAX_SEARCH_JSON_CHARS && payload.hits.length > 0) {
        const last = payload.hits[payload.hits.length - 1];
        if (last.snippets.length > 1) last.snippets.pop();
        else payload.hits.pop();
        payload.outputTruncated = true;
        content = JSON.stringify(payload);
      }
      return { content };
    } catch {
      return { content: '索引暂不可用（可能正在卸载或重建），请稍后再试。' };
    }
  }

  async function readExec(args) {
    if (isDisposed()) return { content: '插件正在卸载，请稍后再试。' };
    const sessionId = typeof args?.sessionId === 'string' ? args.sessionId.trim() : '';
    if (!sessionId) return { content: '请提供 sessionId。' };
    let title = null;
    try {
      const r = await ctx.sessionQuery.readTitleSnapshots([sessionId]);
      if (r?.[0]?.status === 'fulfilled') title = r[0].value?.title?.title ?? '';
    } catch { /* null */ }
    if (title === null) return { content: '该会话标题读不出来，无法判定私密标记，已按私密处理拒绝读取。' };
    if (isPrivateTitle(title)) return { content: '该会话带私密标记，已整段排除，不可读取。' }

    let snap;
    try {
      snap = await ctx.sessionQuery.readSession(sessionId);
    } catch (e) {
      return { content: `读取会话失败：${String(e?.message ?? e).slice(0, 200)}` };
    }
    if (!snap || !snap.session) {
      return { content: '读取会话失败：会话头缺失，无法判定子代理属性，已按失败关闭拒绝。' };
    }
    if (args.includeSubagents !== true && isSubagentSession(snap.session)) {
      return { content: '该会话是子代理会话，默认不读取；如确需读取传 includeSubagents=true。' };
    }
    if (!Array.isArray(snap.events)) {
      return { content: '读取会话失败：事件列表缺失或格式异常，已按失败关闭拒绝。' };
    }
    try {
      const includeTools = args.includeTools === true;
      const maxChars = clampInt(args.maxChars, 8000, 20000);
      const items = [];
      for (const ev of snap.events) {
        const t = ev.type;
        const isMsg = t === 'user/message' || t === 'assistant/message';
        const isTool = t === 'tool/call' || t === 'tool/result';
        if (!isMsg && !(includeTools && isTool)) continue;
        const text = extractEventText(ev);
        if (!text) continue;
        const who = t === 'user/message' ? '用户' : t === 'assistant/message' ? '助手' : t === 'tool/call' ? '工具调用' : '工具结果';
        items.push({ seq: ev.seq ?? 0, text: `${who}：${text}` });
      }
      const fromSeq = Number.isFinite(Number(args.fromSeq)) ? Number(args.fromSeq) : null;
      const chosen = fromSeq != null ? items.filter((i) => i.seq >= fromSeq) : items.slice(-clampInt(args.last, 30, 200));
      let redacted = 0;
      const lines = [];
      let used = 0;
      let nextFrom = null;
      for (const i of chosen) {
        const r = redactDeep(normalizeForRedact(i.text));
        redacted += r.count;
        if (used + r.text.length > maxChars) { nextFrom = i.seq; break; }
        lines.push(`[seq ${i.seq}] ${r.text}`);
        used += r.text.length;
      }
      const head = `会话「${title || '(无标题)'}」[${sessionId}]，共 ${items.length} 条可读对话。`;
      const tail = nextFrom != null ? `\n…（超长截断，下一段传 fromSeq=${nextFrom}）` : '';
      return { content: publish(`${head}\n\n${lines.join('\n\n')}${tail}`, { redacted }) };
    } catch {
      return { content: '读取会话暂不可用（可能正在卸载或数据异常），请稍后再试。' };
    }
  }

  async function restoreExec(args) {
    if (isDisposed()) return { content: '插件正在卸载，请稍后再试。' };
    const sessionId = typeof args?.sessionId === 'string' ? args.sessionId.trim() : '';
    if (!sessionId) return { content: '请提供 sessionId。' };
    const seq = Number(args.seq);
    if (!Number.isFinite(seq)) return { content: '请提供有效的 seq。' };
    if (args.confirmUnmasked !== true) {
      return { content: '未显式授权（confirmUnmasked 必须为 true），已拒绝返回明文。确认该会话不含私密内容后再重试。' };
    }
    let title = null;
    try {
      const r = await ctx.sessionQuery.readTitleSnapshots([sessionId]);
      if (r?.[0]?.status === 'fulfilled') title = r[0].value?.title?.title ?? '';
    } catch { /* null */ }
    if (title === null) return { content: '该会话标题读不出来，无法判定私密标记，已按私密处理拒绝还原。' };
    if (isPrivateTitle(title)) return { content: '该会话带私密标记，已整段排除，不可还原。' };

    let snap;
    try {
      snap = await ctx.sessionQuery.readSession(sessionId);
    } catch (e) {
      return { content: `读取会话失败：${String(e?.message ?? e).slice(0, 200)}` };
    }
    if (!snap || !snap.session) {
      return { content: '读取会话失败：会话头缺失，无法判定子代理属性，已按失败关闭拒绝。' };
    }
    if (args.includeSubagents !== true && isSubagentSession(snap.session)) {
      return { content: '该会话是子代理会话，默认不还原；如确需还原须显式传 includeSubagents=true 且 confirmUnmasked=true。' };
    }
    if (!Array.isArray(snap.events)) {
      return { content: '读取会话失败：事件列表缺失或格式异常，已按失败关闭拒绝。' };
    }
    const ev = snap.events.find((e) => (e.seq ?? 0) === seq);
    if (!ev) return { content: `未找到 seq=${seq} 的事件（可能已被压缩或不在当前会话内）。` };
    const text = extractEventText(ev);
    if (!text) return { content: `seq=${seq} 无可还原的文本内容。` };
    const MAX_RESTORE_CHARS = 20000;
    const body = text.length > MAX_RESTORE_CHARS ? text.slice(0, MAX_RESTORE_CHARS) + '\n…（超长截断）' : text;
    return { content: publish(`会话「${title || '(无标题)'}」[${sessionId}] seq=${seq}（${ev.type}）回源原文：\n\n${body}`) };
  }

  async function listExec(args) {
    if (isDisposed()) return { content: '插件正在卸载，请稍后再试。' };
    const limit = clampInt(args?.limit, 20, 100);
    const cwd = typeof args?.cwd === 'string' && args.cwd ? args.cwd.replace(/[\\/]+$/u, '').toLowerCase() : null;
    try {
      const rows = await store.querySessions({ includeSubagents: args.includeSubagents === true, cwd });
      rows.sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0) || String(a.session_id).localeCompare(String(b.session_id)));
      const lines = [];
      let hidden = 0, unread = 0;
      for (const r of rows) {
        if (lines.length >= limit) break;
        if (args.includeSubagents !== true && (r.delegation_depth ?? 0) > 0) continue;
        if (cwd && String(r.cwd ?? '').replace(/[\\/]+$/u, '').toLowerCase() !== cwd) continue;
        if (r.title == null) { unread++; continue; }
        if (isPrivateTitle(r.title)) { hidden++; continue; }
        lines.push(`- ${fmtTime(r.created_at)} · ${r.title || '(无标题)'} · [${r.session_id}] · ${r.cwd} · ${r.doc_count} 段`);
      }
      const body = lines.length ? lines.join('\n') : '没有符合条件的会话。';
      const counts = await store.counts();
      const total = Number((await store.getMeta('totalSessions')) ?? 0);
      const cov = {
        indexedSessions: counts.sessions,
        totalSessions: total,
        lastSyncAt: Number((await store.getMeta('lastSyncAt')) ?? 0),
        lastSyncError: (await store.getMeta('lastSyncError')) || '',
      };
      return { content: publish(`${body}\n\n${coverageNote(cov)}`, { hidden, unreadable: unread }) };
    } catch {
      return { content: '索引暂不可用（可能正在卸载或重建），请稍后再试。' };
    }
  }

  return {
    [TOOL_NAMES.search]: searchExec,
    [TOOL_NAMES.read]: readExec,
    [TOOL_NAMES.list]: listExec,
    [TOOL_NAMES.restore]: restoreExec,
  };
}
