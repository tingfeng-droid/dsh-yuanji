// 子代理会话统一判定（兼容宿主 origin: 'subagent' 但 delegationDepth: 0 的存量/边界会话）。
// 普通 fork（parentSession 非空但 origin 不是 'subagent' 且 delegationDepth=0）不算子代理。

export function isSubagentSession(s) {
  if (!s || typeof s !== 'object') return false;
  return s.origin === 'subagent' || (Number(s.delegationDepth ?? 0) || 0) > 0;
}

/** 写库 delegation_depth：origin === 'subagent' 至少记 1，保证 SQL 过滤与默认 search/list 一致排除。 */
export function effectiveDelegationDepth(header) {
  const base = Number(header?.delegationDepth ?? 0) || 0;
  return Math.max(base, header?.origin === 'subagent' ? 1 : 0);
}
