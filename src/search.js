// 两段式检索（原迹 dsh-yuanji）：FTS 中文双字滑窗 + 文档级全词优先摘录 + 子串兜底 kwHits 重排。
// 排序契约：bm25 为负分、越小越相关；sortBy='relevance'（默认）结合会话关键词覆盖 + bm25*时间衰减 + 稳定平局键；
// sortBy='time' 为纯时间倒序。隐私：私密/null 标题失败关闭，摘录切片前后均走 normalizeForRedact + redactDeep。

import { buildMatch, keywordsOf, isRisky, isCaseSensitiveSubTerm, foldWidth, stripZeroWidth, sanitizeSurrogates, normalizeForRedact } from './tokenize.js';
import { privacyFilter, redactDeep } from './privacy.js';
import { getSharedSemanticEngine } from './semantic.js';

const DEFAULT_MAX_RUNES = 120;

function asciiOrFullLower(text) {
  const s = String(text);
  const low = s.toLowerCase();
  // toLowerCase 在极少数字符（如 U+0130）会改变字符串长度；一旦变长退回纯 ASCII 小写保证坐标 1:1。
  return low.length === s.length ? low : s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function alignWindowBounds(text, start, end) {
  let s = Math.max(0, Math.min(text.length, start));
  let e = Math.max(s, Math.min(text.length, end));
  if (s > 0 && s < text.length) {
    const c = text.charCodeAt(s);
    if (c >= 0xdc00 && c <= 0xdfff) s++;
  }
  if (e > 0 && e < text.length) {
    const c = text.charCodeAt(e - 1);
    if (c >= 0xd800 && c <= 0xdbff) e--;
  }
  return [s, e];
}

function formatWindow(text, start, end) {
  const [s, e] = alignWindowBounds(text, start, end);
  return `${s > 0 ? '…' : ''}${text.slice(s, e)}${e < text.length ? '…' : ''}`;
}

/**
 * 最优摘录窗口：收集所有 terms 命中位置，枚举候选窗口，按
 * 「窗口内不同关键词数最多 → 命中次数最多 → 命中簇离窗口中心越近 → 文本位置靠前」择优。
 * 位置计算与切片均在同一个 String(rawText) 上完成（不改零宽、不删字符，无坐标偏移）。
 * @param {string} rawText
 * @param {string|string[]} keywordOrTerms
 * @param {number|{maxRunes:number}} [maxRunesOrOpts] 窗口最大字符长度，默认 120
 */
export function snippetAround(rawText, keywordOrTerms, maxRunesOrOpts = DEFAULT_MAX_RUNES) {
  const text = String(rawText ?? '');
  const rawTerms = Array.isArray(keywordOrTerms) ? keywordOrTerms : [keywordOrTerms];
  const terms = rawTerms.map((t) => foldWidth(String(t ?? ''))).filter((t) => t.length > 0);
  let maxRunes = DEFAULT_MAX_RUNES;
  if (typeof maxRunesOrOpts === 'number' && Number.isFinite(maxRunesOrOpts)) maxRunes = Math.floor(maxRunesOrOpts);
  else if (maxRunesOrOpts && typeof maxRunesOrOpts === 'object' && Number.isFinite(Number(maxRunesOrOpts.maxRunes))) {
    maxRunes = Math.floor(Number(maxRunesOrOpts.maxRunes));
  }
  maxRunes = Math.max(1, Math.min(100000, maxRunes));

  if (!terms.length || !text) return formatWindow(text, 0, Math.min(text.length, maxRunes));

  const hay = asciiOrFullLower(text);
  const hayCs = foldWidth(text); // foldWidth 仅做 1:1 字符替换，长度与坐标与 text 完全一致
  const matchesByTerm = terms.map((t) => {
    const cs = isCaseSensitiveSubTerm(t);
    const hayUse = cs ? hayCs : hay;
    const nt = cs ? t : asciiOrFullLower(t);
    const positions = [];
    let from = 0;
    while (from < hayUse.length && positions.length < 2000) {
      const idx = hayUse.indexOf(nt, from);
      if (idx < 0) break;
      positions.push(idx);
      from = idx + Math.max(1, nt.length);
    }
    return positions;
  });

  const allAnchors = [];
  matchesByTerm.forEach((list, ti) => {
    for (const pos of list) allAnchors.push({ ti, pos, len: terms[ti].length });
  });
  if (!allAnchors.length) return formatWindow(text, 0, Math.min(text.length, maxRunes));

  // 精确候选起点性质：完全包含型窗口 `[s, s+L]` 内关键词集合只在 s 经过某命中起点 pos
  // 或某命中终点-mRunes (kwEnd - L) 时变化；枚举这两类临界点（去重、钳制）即不漏最优窗口。
  const maxStart = Math.max(0, text.length - maxRunes);
  const startSet = new Set([0, maxStart]);
  for (const m of allAnchors) {
    startSet.add(Math.max(0, Math.min(maxStart, m.pos)));
    startSet.add(Math.max(0, Math.min(maxStart, m.pos + m.len - maxRunes)));
  }

  let best = null;
  for (const start of startSet) {
    const end = Math.min(text.length, start + maxRunes);
    const seenTerms = new Set();
    let hitCount = 0;
    let distSum = 0;
    const center = (start + end) / 2;
    for (let ti = 0; ti < matchesByTerm.length; ti++) {
      for (const pos of matchesByTerm[ti]) {
        const kwEnd = pos + terms[ti].length;
        // 完整落入窗口才算命中（避免把只切到两字母的半截关键词算作已覆盖）
        if (pos >= start && kwEnd <= end) {
          if (!seenTerms.has(ti)) {
            seenTerms.add(ti);
            distSum += Math.abs((pos + kwEnd) / 2 - center);
          }
          hitCount++;
        }
      }
    }
    const key = [seenTerms.size, hitCount, -distSum, -start];
    if (!best || cmpKeyDesc(key, best.key) > 0) best = { start, end, key };
  }
  return formatWindow(text, best.start, best.end);
}

// key 为「越大越好」的数值数组（已把越小越好的维度取负）
function cmpKeyDesc(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

function foldForKw(text) {
  return stripZeroWidth(foldWidth(sanitizeSurrogates(String(text))));
}

function intersect(sets) {
  if (!sets.length) return new Set();
  let acc = sets[0];
  for (let i = 1; i < sets.length; i++) {
    const next = new Set();
    for (const id of acc) if (sets[i].has(id)) next.add(id);
    acc = next;
  }
  return acc;
}

/**
 * 异步检索（对同步 RecallStore 与 Worker RPC store 均适用：内部所有 store 调用一律 await）。
 */
export async function search(store, opts = {}) {
  const {
    query = '', limit = 10, offset = 0, op = 'AND', includeSubagents = false,
    cwd, excludeSession, types, type, timeFrom, timeTo, not,
    dateFrom, dateTo, sortBy = 'relevance', excludeActive = false,
    activeWindowMinutes = 20, activeNow, activeMtimes, snippetMaxRunes,
  } = opts;
  const kws = keywordsOf(query);
  const risky = isRisky(query);
  const operator = op === 'OR' ? 'OR' : 'AND';
  const sortMode = sortBy === 'time' ? 'time' : 'relevance';
  const nowMs = Number.isFinite(Number(activeNow)) ? Number(activeNow) : Date.now();
  const coverage = {
    indexedSessions: store.counts ? (await store.counts()).sessions : 0,
    totalSessions: Number((await store.getMeta('totalSessions')) ?? 0),
    lastSyncAt: Number((await store.getMeta('lastSyncAt')) ?? 0),
    lastSyncError: (await store.getMeta('lastSyncError')) || '',
  };
  const semanticCfg = opts.semanticConfig ?? {};
  const defaultSemanticStatus = {
    used: false,
    reason: semanticCfg.enabled !== true ? 'disabled' : (opts.semantic === 'off' ? 'off' : 'unavailable'),
  };
  const base = {
    hits: [], total: 0, fallbackUsed: risky, matchMode: risky ? 'substring' : (operator === 'AND' ? 'AND' : 'OR'),
    sortBy: sortMode, semantic: defaultSemanticStatus, nextOffset: null, coverage,
    privacy: { redacted: 0, hidden: 0, unreadable: 0, hiddenIds: [], unreadableIds: [] },
  };
  if (!kws.length) return base;

  const excludeList = [];
  if (typeof excludeSession === 'string' && excludeSession) excludeList.push(excludeSession);
  else if (Array.isArray(excludeSession)) for (const id of excludeSession) if (id) excludeList.push(String(id));
  if (Array.isArray(opts.excludeSessionIds)) for (const id of opts.excludeSessionIds) if (id != null) excludeList.push(String(id));

  // not：会话级排除词（命中任一 not 词即排除该会话）
  const notKws = typeof not === 'string' && not.trim() ? keywordsOf(not) : [];
  if (notKws.length) {
    const notIds = new Set();
    for (const nk of notKws) {
      const m = buildMatch(nk, 'AND');
      const ids = m ? await store.ftsSessions(m) : [];
      for (const id of ids) notIds.add(id);
      if (!m || ids.length === 0 || isRisky(nk)) {
        for (const id of await store.substringSessions(nk)) notIds.add(id);
      }
    }
    excludeList.push(...notIds);
  }

  const groups = new Map();
  const passBasicMap = (sid) => true; // 会话过滤统一由 querySessions SQL 下推（候选 IDs 再交集）
  const addRow = (sid, score, time, kwHits) => {
    const g = groups.get(sid) ?? { bestScore: Infinity, latestTime: 0, matchCount: 0, sessionKwHits: 0 };
    if (Number.isFinite(score)) g.bestScore = Math.min(g.bestScore, score);
    g.latestTime = Math.max(g.latestTime, time ?? 0);
    g.matchCount++;
    if (kwHits != null) g.sessionKwHits = Math.max(g.sessionKwHits, kwHits);
    groups.set(sid, g);
  };
  const addRows = (rows, kwSets) => {
    for (const r of rows) {
      const kh = kwSets ? kwSets.reduce((acc, s) => acc + (s.has(r.session_id) ? 1 : 0), 0) : undefined;
      addRow(r.session_id, r.score, r.time, kh);
    }
  };

  let fallbackUsed = risky;
  let matchMode = risky ? 'substring' : (operator === 'OR' ? 'OR' : 'AND');

  if (risky) {
    const kwSets = await Promise.all(kws.map(async (kw) => new Set(await store.substringSessions(kw))));
    if (kws.length === 1) {
      for (const g of await store.substringGroups(kws[0])) {
        groups.set(g.session_id, { bestScore: Infinity, latestTime: g.latest ?? 0, matchCount: g.cnt ?? 1, sessionKwHits: 1 });
      }
    } else if (operator === 'AND') {
      const inter = intersect(kwSets);
      addRows(await store.substringAllMulti(kws, 'OR', inter.size ? [...inter] : []), kwSets);
      // 上面 substringAllMulti 只按 OR 召回子集；严格限定为会话级 AND 交集
      for (const sid of [...groups.keys()]) if (!inter.has(sid)) groups.delete(sid);
    } else {
      addRows(await store.substringAllMulti(kws, 'OR'), kwSets);
    }
  } else if (kws.length === 1) {
    const match = buildMatch(kws[0], 'AND');
    const g = match ? await store.ftsGroups(match) : [];
    if (g.length === 0) {
      fallbackUsed = true;
      matchMode = 'substring';
      for (const row of await store.substringGroups(kws[0])) {
        groups.set(row.session_id, { bestScore: Infinity, latestTime: row.latest ?? 0, matchCount: row.cnt ?? 1, sessionKwHits: 1 });
      }
    } else {
      for (const row of g) {
        groups.set(row.session_id, { bestScore: row.best, latestTime: row.latest ?? 0, matchCount: row.cnt ?? 1, sessionKwHits: 1 });
      }
    }
  } else if (operator === 'OR') {
    const kwSets = await Promise.all(kws.map(async (kw) => {
      const m = buildMatch(kw, 'AND');
      return new Set(m ? await store.ftsSessions(m) : []);
    }));
    const match = buildMatch(query, 'OR');
    const g = match ? await store.ftsGroups(match) : [];
    if (g.length === 0) {
      fallbackUsed = true;
      matchMode = 'substring';
      const subSets = await Promise.all(kws.map(async (kw) => new Set(await store.substringSessions(kw))));
      for (const row of await store.substringAllMulti(kws, 'OR')) {
        if (!groups.has(row.session_id)) groups.set(row.session_id, { bestScore: Infinity, latestTime: 0, matchCount: 0, sessionKwHits: 0 });
        const cur = groups.get(row.session_id);
        cur.matchCount++;
        cur.latestTime = Math.max(cur.latestTime, row.time ?? 0);
        cur.sessionKwHits = subSets.reduce((acc, s) => acc + (s.has(row.session_id) ? 1 : 0), 0);
      }
    } else {
      for (const row of g) {
        const kh = kwSets.reduce((acc, s) => acc + (s.has(row.session_id) ? 1 : 0), 0);
        groups.set(row.session_id, { bestScore: row.best, latestTime: row.latest ?? 0, matchCount: row.cnt ?? 1, sessionKwHits: kh });
      }
    }
  } else {
    const kwSets = await Promise.all(kws.map(async (kw) => {
      const m = buildMatch(kw, 'AND');
      return new Set(m ? await store.ftsSessions(m) : []);
    }));
    const inter = intersect(kwSets);
    if (inter.size === 0) {
      fallbackUsed = true;
      matchMode = 'substring';
      const subSets = await Promise.all(kws.map(async (kw) => new Set(await store.substringSessions(kw))));
      const sInter = intersect(subSets);
      const orRows = sInter.size ? await store.substringAllMulti(kws, 'OR', [...sInter]) : [];
      for (const r of orRows) {
        if (!sInter.has(r.session_id)) continue;
        const cur = groups.get(r.session_id) ?? { bestScore: Infinity, latestTime: 0, matchCount: 0, sessionKwHits: kws.length };
        cur.matchCount++;
        cur.latestTime = Math.max(cur.latestTime, r.time ?? 0);
        cur.sessionKwHits = subSets.reduce((acc, s) => acc + (s.has(r.session_id) ? 1 : 0), 0);
        groups.set(r.session_id, cur);
      }
    } else {
      const match = buildMatch(query, 'OR');
      const rows = match ? await store.ftsAll(match) : [];
      for (const r of rows) {
        if (!inter.has(r.session_id)) continue;
        addRow(r.session_id, r.score, r.time, kws.length);
      }
      // 若部分会话仅有极冷门路径未进 ftsAll，也确保交集会话不丢（保底 g 字段）
      for (const sid of inter) {
        if (!groups.has(sid)) groups.set(sid, { bestScore: 0, latestTime: 0, matchCount: 1, sessionKwHits: kws.length });
      }
    }
  }

  let candidateIds = [...groups.keys()];

  // 活跃排除的额外 mtime 来源（可选 activeMtimes 映射 session_id -> mtimeMs）
  let exList = excludeList;
  let activeWindowMin = Number.isFinite(Number(activeWindowMinutes)) && Number(activeWindowMinutes) > 0 ? Number(activeWindowMinutes) : 20;
  const activeSinceMs = nowMs - activeWindowMin * 60000;
  if (excludeActive === true && activeMtimes && typeof activeMtimes === 'object') {
    exList = [...exList];
    for (const [sid, mt] of Object.entries(activeMtimes)) if (Number(mt) >= activeSinceMs) exList.push(sid);
  }

  const sessionRows = await store.querySessions({
    includeSubagents: includeSubagents === true,
    cwd,
    excludeSessionIds: exList,
    dateFrom,
    dateTo,
    sessionIds: candidateIds,
    excludeActive: excludeActive === true,
    activeWindowMinutes: activeWindowMin,
    activeSinceMs,
    activeRootId: opts.activeRootSessionId ?? (typeof excludeSession === 'string' ? excludeSession : Array.isArray(excludeSession) ? excludeSession[0] : undefined),
  });
  const sessionMap = new Map(sessionRows.map((s) => [s.session_id, s]));
  for (const sid of [...groups.keys()]) if (!sessionMap.has(sid)) groups.delete(sid);

  const ranked = [...groups.entries()].sort((a, b) => {
    if (sortMode === 'time') {
      return (b[1].latestTime - a[1].latestTime) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    }
    // relevance：关键词覆盖优先 → 衰减后 bm25（负分，越小越相关）→ 最新命中时间 → sessionId 字典序
    if (b[1].sessionKwHits !== a[1].sessionKwHits) return b[1].sessionKwHits - a[1].sessionKwHits;
    const ageA = Math.max(0, (nowMs - (a[1].latestTime || 0)) / 86400000);
    const ageB = Math.max(0, (nowMs - (b[1].latestTime || 0)) / 86400000);
    const decayA = 0.5 + 0.5 / (1 + ageA);
    const decayB = 0.5 + 0.5 / (1 + ageB);
    const rawA = Number.isFinite(a[1].bestScore) && a[1].bestScore !== 0 ? a[1].bestScore : -0.0001 * Math.log1p(a[1].matchCount || 0);
    const rawB = Number.isFinite(b[1].bestScore) && b[1].bestScore !== 0 ? b[1].bestScore : -0.0001 * Math.log1p(b[1].matchCount || 0);
    const effA = rawA * decayA;
    const effB = rawB * decayB;
    if (effA !== effB) return effA < effB ? -1 : 1;
    return (b[1].latestTime - a[1].latestTime) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  });

  const unreadableSet = new Set(opts.unreadable ?? []);
  for (const [sid] of ranked) if (sessionMap.get(sid)?.title == null) unreadableSet.add(sid);
  const entries = ranked.map(([sid, g]) => ({
    sessionId: sid,
    title: sessionMap.get(sid)?.title ?? null,
    g,
    session: sessionMap.get(sid),
    semanticOnly: false,
  }));
  let { visible, hidden, unreadable, hiddenIds, unreadableIds } = privacyFilter(entries, unreadableSet);

  let semanticStatus = defaultSemanticStatus;
  if (semanticCfg.enabled === true && opts.semantic !== 'off') {
    const engine = opts.semanticEngine ?? getSharedSemanticEngine({
      mainDbPath: store.dbPath ?? (semanticCfg.dbPath ? `${semanticCfg.dbPath}.main` : undefined),
      config: semanticCfg,
    });
    if (engine && typeof engine.rerank === 'function') {
      const fused = await engine.rerank({
        query, kws, visible, store, limit, offset, semanticParam: opts.semantic,
        querySessionsFn: (f) => store.querySessions(f),
        sessionFilter: {
          includeSubagents: includeSubagents === true,
          cwd, dateFrom, dateTo,
          excludeSessionIds: exList,
          excludeActive: excludeActive === true,
          activeWindowMinutes: activeWindowMin,
          activeSinceMs,
          activeRootId: opts.activeRootSessionId ?? (typeof excludeSession === 'string' ? excludeSession : undefined),
        },
      });
      visible = fused.visible;
      semanticStatus = fused.semantic;
    }
  }

  const total = visible.length;
  const page = visible.slice(offset, offset + limit);
  const nextOffset = offset + limit < total ? offset + limit : null;

  const filter = { types: types ?? (typeof type === 'string' && type ? [type] : undefined), timeFrom, timeTo };
  const useSub = risky || fallbackUsed;
  const pageIds = page.map((e) => e.sessionId);
  const docsBySession = new Map();
  const pushDoc = (d) => {
    const arr = docsBySession.get(d.session_id) ?? [];
    if (!arr.some((x) => x.seq === d.seq)) arr.push(d);
    docsBySession.set(d.session_id, arr);
  };

  if (pageIds.length) {
    if (useSub) {
      const subRows = await store.substringSessionDocsBatch(kws, pageIds, 40, filter);
      for (const d of subRows) pushDoc(d);
    } else {
      // 文档级全词优先池（防止同会话只有单词高 bm25 的文档挤掉全词共现文档）+ OR 扩展池
      const andMatch = buildMatch(query, 'AND');
      const orMatch = buildMatch(query, 'OR');
      const allDocs = andMatch ? await store.ftsSessionDocsBatch(andMatch, pageIds, 12, filter) : [];
      const anyDocs = orMatch ? await store.ftsSessionDocsBatch(orMatch, pageIds, 24, filter) : [];
      for (const d of allDocs) pushDoc(d);
      for (const d of anyDocs) pushDoc(d);
    }
  }

  const kwMatchers = kws.map((k) => {
    const folded = foldForKw(k);
    const cs = isCaseSensitiveSubTerm(folded);
    return { needle: cs ? folded : folded.toLowerCase(), cs };
  }).filter((m) => m.needle);
  const maxRunes = Number.isFinite(Number(snippetMaxRunes)) ? Number(snippetMaxRunes) : DEFAULT_MAX_RUNES;
  const hits = [];
  let redacted = 0;
  for (const item of page) {
    const sid = item.sessionId;
    const sess = sessionMap.get(sid) ?? item.session ?? {};
    const baseDocs = docsBySession.get(sid) ?? [];
    const mergedDocs = [...baseDocs];
    for (const sd of item._semanticDocs ?? []) {
      if (!mergedDocs.some((x) => x.seq === sd.seq)) mergedDocs.push({ ...sd, raw_text: sd.raw_text ?? sd.text ?? '', session_id: sid, score: 0 });
    }
    const docSource = (item.semanticOnly && item._semanticDocs?.length)
      ? item._semanticDocs.map((sd) => ({ ...sd, raw_text: sd.raw_text ?? sd.text ?? '', score: 0 }))
      : mergedDocs;
    const rawDocs = docSource.map((d) => {
      const rawFolded = foldForKw(d.raw_text);
      const lowerRaw = rawFolded.toLowerCase();
      let kh = 0;
      for (const m of kwMatchers) if ((m.cs ? rawFolded : lowerRaw).includes(m.needle)) kh++;
      const hitCountOk = kh > 0 ? 1 : 0;
      const isNonTool = d.type !== 'tool/result' ? 1 : 0;
      // 非工具且含目标词 → 3；工具结果但含目标词 → 2；其它非工具 → 1；其它 → 0
      const roleTier = hitCountOk === 0 ? (isNonTool ? 1 : 0) : (isNonTool ? 3 : 2);
      const score = Number.isFinite(d.score) ? d.score : 0;
      return { ...d, _kh: kh, _tier: roleTier, _score: score };
    });
    rawDocs.sort((a, b) =>
      (b._tier - a._tier) || (b._kh - a._kh) || (a._score - b._score)
      || ((b.time ?? 0) - (a.time ?? 0)) || ((a.seq ?? 0) - (b.seq ?? 0)),
    );
    const chosen = rawDocs.slice(0, 3);
    const snippets = [];
    for (const d of chosen) {
      // 先对整段原文打码再切窗口，杜绝密钥在窗口边缘被切成半截泄露；切后再过一次出口打码链兜底。
      const pre = redactDeep(normalizeForRedact(d.raw_text));
      const win = snippetAround(pre.text, kws, maxRunes);
      const post = redactDeep(normalizeForRedact(win));
      redacted += pre.count + post.count;
      snippets.push({ seq: d.seq, type: d.type, time: d.time, text: post.text, hitKwCount: d._kh });
    }
    hits.push({
      sessionId: sid,
      title: sess.title ?? item.title ?? null,
      cwd: sess.cwd ?? '',
      createdAt: sess.created_at ?? 0,
      isSubagent: (sess.delegation_depth ?? 0) > 0,
      partial: !!sess.partial,
      matchCount: item.g?.matchCount ?? 0,
      latestTime: item.g?.latestTime ?? 0,
      snippets,
      ...(item.semanticOnly ? { semanticOnly: true } : {}),
    });
  }
  return {
    hits, total, fallbackUsed, matchMode, sortBy: sortMode, semantic: semanticStatus,
    nextOffset, coverage,
    privacy: { redacted, hidden, unreadable, hiddenIds, unreadableIds },
  };
}
