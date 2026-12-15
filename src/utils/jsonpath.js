/**
 * Kazumi API Level 8/9 Restricted JSONPath Evaluator.
 * Supports:
 * - Root `$`
 * - Dot property traversal `$.data.videos`
 * - Array wildcard `[*]`
 * - Array index `[0]`
 * - Quoted property keys `['play-sources']` / `["play-sources"]`
 */

function parseTokens(pathExpr) {
  const expr = String(pathExpr || '').trim();
  if (!expr) return [];
  if (!expr.startsWith('$')) {
    throw new Error(`JSONPath 必须以 $ 开头: ${expr}`);
  }

  const tokens = [];
  let i = 1;
  while (i < expr.length) {
    if (expr[i] === '.') {
      i++;
      const start = i;
      while (i < expr.length && /[A-Za-z0-9_$-]/.test(expr[i])) i++;
      const key = expr.slice(start, i);
      if (!key) throw new Error(`无效的 JSONPath 字段语法: ${expr}`);
      tokens.push({ type: 'prop', key });
      continue;
    }

    if (expr[i] === '[') {
      const close = expr.indexOf(']', i + 1);
      if (close === -1) throw new Error(`未闭合的 JSONPath 方括号: ${expr}`);
      const inside = expr.slice(i + 1, close).trim();
      if (inside === '*') {
        tokens.push({ type: 'wildcard' });
      } else if (/^\d+$/.test(inside)) {
        tokens.push({ type: 'index', index: Number(inside) });
      } else if (
        (inside.startsWith("'") && inside.endsWith("'")) ||
        (inside.startsWith('"') && inside.endsWith('"'))
      ) {
        tokens.push({ type: 'prop', key: inside.slice(1, -1) });
      } else {
        throw new Error(`不受支持的 JSONPath 片段 [${inside}]`);
      }
      i = close + 1;
      continue;
    }

    throw new Error(`无法解析的 JSONPath 字符 "${expr[i]}" in ${expr}`);
  }

  return tokens;
}

export function queryJsonPathAll(data, pathExpr) {
  if (!pathExpr) return [];
  const tokens = parseTokens(pathExpr);
  let current = [data];

  for (const tok of tokens) {
    const next = [];
    for (const item of current) {
      if (item === null || item === undefined) continue;
      if (tok.type === 'prop') {
        if (typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, tok.key)) {
          next.push(item[tok.key]);
        }
      } else if (tok.type === 'index') {
        if (Array.isArray(item) && tok.index < item.length) {
          next.push(item[tok.index]);
        }
      } else if (tok.type === 'wildcard') {
        if (Array.isArray(item)) {
          next.push(...item);
        } else if (typeof item === 'object') {
          next.push(...Object.values(item));
        }
      }
    }
    current = next;
    if (current.length === 0) break;
  }

  return current;
}

export function queryJsonPathOne(data, pathExpr) {
  const hits = queryJsonPathAll(data, pathExpr);
  return hits.length > 0 ? hits[0] : undefined;
}
