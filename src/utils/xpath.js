/**
 * Lightweight, zero-dependency HTML5 DOM parser & XPath evaluator
 * designed for Kazumi-compatible anime scraping rules.
 *
 * Supports:
 * - Descendant (//) and direct child (/) steps, wildcard (*), self (.), parent (..)
 * - Positional predicates: [1], [2], [last()], [position()=1]
 * - Attribute & text predicates: [@attr], [@attr='val'], [contains(@attr,'val')],
 *   [starts-with(@attr,'val')], [not(...)], compound `and` / `or`
 * - Value projections: /text(), /@attr, //text()
 * - Union expressions: exprA | exprB
 */

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const RAW_TEXT_TAGS = new Set(['script', 'style', 'noscript']);

export function decodeHtmlEntities(str = '') {
  if (!str || !str.includes('&')) return str;
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    copy: '©',
    middot: '·',
    hellip: '…',
    mdash: '—',
    ndash: '–',
  };
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, ent) => {
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const code = parseInt(ent.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (ent.startsWith('#')) {
      const code = parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return named[ent.toLowerCase()] ?? full;
  });
}

function parseAttributes(attrStr) {
  const attrs = {};
  const regex = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = regex.exec(attrStr)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

export function parseHtml(html = '') {
  const root = { type: 'document', tag: '#document', attrs: {}, children: [], parent: null };
  const stack = [root];
  const src = String(html || '');
  const len = src.length;
  let i = 0;

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      const text = decodeHtmlEntities(src.slice(i));
      if (text) {
        stack[stack.length - 1].children.push({ type: 'text', value: text, parent: stack[stack.length - 1] });
      }
      break;
    }

    if (lt > i) {
      const text = decodeHtmlEntities(src.slice(i, lt));
      if (text) {
        stack[stack.length - 1].children.push({ type: 'text', value: text, parent: stack[stack.length - 1] });
      }
    }

    // Comment
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // DOCTYPE / CDATA / processing instruction
    if (src.startsWith('<!', lt) || src.startsWith('<?', lt)) {
      const end = src.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Closing tag
    if (src[lt + 1] === '/') {
      const gt = src.indexOf('>', lt + 2);
      if (gt === -1) break;
      const closeName = src.slice(lt + 2, gt).trim().toLowerCase();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === closeName) {
          stack.length = s;
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    // Opening tag
    const tagMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(src.slice(lt));
    if (!tagMatch) {
      i = lt + 1;
      continue;
    }
    const tagName = tagMatch[1].toLowerCase();
    let cursor = lt + tagMatch[0].length;
    let inQuote = null;
    while (cursor < len) {
      const ch = src[cursor];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === '>') {
        break;
      }
      cursor++;
    }
    if (cursor >= len) break;

    const rawInside = src.slice(lt + tagMatch[0].length, cursor);
    const selfClosing = rawInside.trimEnd().endsWith('/') || VOID_TAGS.has(tagName);
    const attrStr = selfClosing && rawInside.trimEnd().endsWith('/')
      ? rawInside.trimEnd().slice(0, -1)
      : rawInside;

    const node = {
      type: 'element',
      tag: tagName,
      attrs: parseAttributes(attrStr),
      children: [],
      parent: stack[stack.length - 1],
    };
    stack[stack.length - 1].children.push(node);
    i = cursor + 1;

    if (RAW_TEXT_TAGS.has(tagName) && !selfClosing) {
      const closeRe = new RegExp(`</${tagName}\\s*>`, 'i');
      const rest = src.slice(i);
      const closeHit = closeRe.exec(rest);
      if (closeHit) {
        const inner = rest.slice(0, closeHit.index);
        if (inner) node.children.push({ type: 'text', value: inner, parent: node });
        i += closeHit.index + closeHit[0].length;
      } else {
        i = len;
      }
      continue;
    }

    if (!selfClosing) {
      stack.push(node);
    }
  }

  return root;
}

export function getTextContent(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text' || node.type === 'attr') return node.value || '';
  let out = '';
  for (const ch of node.children || []) {
    if (ch.type === 'text') out += ch.value;
    else if (ch.type === 'element' && !RAW_TEXT_TAGS.has(ch.tag)) {
      out += getTextContent(ch);
    }
  }
  return out;
}

export function getAttr(node, name) {
  if (!node || !node.attrs) return '';
  return node.attrs[String(name).toLowerCase()] ?? '';
}

function splitTopLevel(expr, sepChar) {
  const parts = [];
  let depth = 0;
  let paren = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth = Math.max(0, depth - 1);
    } else if (ch === '(') {
      paren++;
    } else if (ch === ')') {
      paren = Math.max(0, paren - 1);
    } else if (ch === sepChar && depth === 0 && paren === 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts.filter(Boolean);
}

function tokenizeSteps(xpath) {
  const s = xpath.trim();
  const steps = [];
  let i = 0;

  while (i < s.length) {
    let axis = 'child';
    if (s.startsWith('//', i)) {
      axis = 'descendant';
      i += 2;
    } else if (s[i] === '/') {
      axis = 'child';
      i += 1;
    }

    let depth = 0;
    let paren = 0;
    let quote = null;
    const start = i;
    while (i < s.length) {
      const ch = s[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '[') {
        depth++;
      } else if (ch === ']') {
        depth = Math.max(0, depth - 1);
      } else if (ch === '(') {
        paren++;
      } else if (ch === ')') {
        paren = Math.max(0, paren - 1);
      } else if (ch === '/' && depth === 0 && paren === 0) {
        break;
      }
      i++;
    }
    const rawStep = s.slice(start, i).trim();
    if (!rawStep) continue;

    // Extract node test and zero or more [predicate] blocks
    const predicates = [];
    let testEnd = rawStep.length;
    let pCursor = 0;
    let q = null;
    while (pCursor < rawStep.length) {
      const ch = rawStep[pCursor];
      if (q) {
        if (ch === q) q = null;
      } else if (ch === '"' || ch === "'") {
        q = ch;
      } else if (ch === '[') {
        if (testEnd === rawStep.length) testEnd = pCursor;
        let bDepth = 1;
        const bStart = pCursor + 1;
        pCursor++;
        while (pCursor < rawStep.length && bDepth > 0) {
          const c2 = rawStep[pCursor];
          if (q) {
            if (c2 === q) q = null;
          } else if (c2 === '"' || c2 === "'") {
            q = c2;
          } else if (c2 === '[') {
            bDepth++;
          } else if (c2 === ']') {
            bDepth--;
          }
          pCursor++;
        }
        predicates.push(rawStep.slice(bStart, pCursor - 1).trim());
        continue;
      }
      pCursor++;
    }

    const nodeTest = rawStep.slice(0, testEnd).trim();
    steps.push({ axis, nodeTest, predicates });
  }

  return steps;
}

function unquote(str) {
  const t = str.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function evalValueExpr(node, expr) {
  const e = expr.trim();
  if (e === '.' || e === 'text()' || e === 'string(.)') {
    return getTextContent(node).trim();
  }
  if (e.startsWith('@')) {
    return getAttr(node, e.slice(1));
  }
  if ((e.startsWith('"') && e.endsWith('"')) || (e.startsWith("'") && e.endsWith("'"))) {
    return e.slice(1, -1);
  }
  if (e.startsWith('normalize-space(') && e.endsWith(')')) {
    const inner = e.slice('normalize-space('.length, -1).trim() || '.';
    return evalValueExpr(node, inner).replace(/\s+/g, ' ').trim();
  }
  // Sub-path relative to node
  if (e.includes('/') || /^[a-zA-Z]/.test(e)) {
    const hits = queryXPath(node, e);
    if (hits.length === 0) return '';
    return getTextContent(hits[0]).trim();
  }
  return e;
}

function evalPredicate(node, pred, index1, total) {
  const p = pred.trim();
  if (!p) return true;

  // Numeric positional index: [1], [2]
  if (/^\d+$/.test(p)) {
    return index1 === Number(p);
  }
  if (p === 'last()') {
    return index1 === total;
  }
  const lastMinus = /^last\(\)\s*-\s*(\d+)$/.exec(p);
  if (lastMinus) {
    return index1 === total - Number(lastMinus[1]);
  }
  const posMatch = /^position\(\)\s*(=|!=|<|<=|>|>=)\s*(\d+)$/.exec(p);
  if (posMatch) {
    const n = Number(posMatch[2]);
    switch (posMatch[1]) {
      case '=': return index1 === n;
      case '!=': return index1 !== n;
      case '<': return index1 < n;
      case '<=': return index1 <= n;
      case '>': return index1 > n;
      case '>=': return index1 >= n;
    }
  }

  // Compound `or` / `and` outside quotes/parens
  const orParts = splitKeywordTopLevel(p, 'or');
  if (orParts.length > 1) {
    return orParts.some((part) => evalPredicate(node, part, index1, total));
  }
  const andParts = splitKeywordTopLevel(p, 'and');
  if (andParts.length > 1) {
    return andParts.every((part) => evalPredicate(node, part, index1, total));
  }

  // Negation: not(...)
  if (/^not\s*\([\s\S]*\)$/i.test(p)) {
    const inner = p.slice(p.indexOf('(') + 1, -1);
    return !evalPredicate(node, inner, index1, total);
  }

  // contains(a, b)
  const containsMatch = /^contains\s*\((.+),(.+)\)$/i.exec(p);
  if (containsMatch) {
    const hay = evalValueExpr(node, containsMatch[1]);
    const needle = unquote(containsMatch[2]);
    return hay.includes(needle);
  }

  // starts-with(a, b)
  const startsMatch = /^starts-with\s*\((.+),(.+)\)$/i.exec(p);
  if (startsMatch) {
    const hay = evalValueExpr(node, startsMatch[1]);
    const needle = unquote(startsMatch[2]);
    return hay.startsWith(needle);
  }

  // Equality / inequality: @attr='val' or @attr!="val"
  const eqMatch = /^([^=!]+)\s*(!=|=)\s*(.+)$/.exec(p);
  if (eqMatch) {
    const left = evalValueExpr(node, eqMatch[1]);
    const right = evalValueExpr(node, eqMatch[3]);
    return eqMatch[2] === '=' ? left === right : left !== right;
  }

  // Attribute existence: [@href]
  if (p.startsWith('@')) {
    const key = p.slice(1).toLowerCase();
    return Boolean(node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, key));
  }

  // Child node existence: [a] or [div/span]
  return queryXPath(node, p).length > 0;
}

function splitKeywordTopLevel(expr, kw) {
  const parts = [];
  let paren = 0;
  let bracket = 0;
  let quote = null;
  let start = 0;
  const regex = new RegExp(`^\\s+${kw}\\s+`, 'i');

  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (paren === 0 && bracket === 0 && /\s/.test(ch)) {
      const m = regex.exec(expr.slice(i));
      if (m) {
        parts.push(expr.slice(start, i).trim());
        i += m[0].length - 1;
        start = i + 1;
      }
    }
  }
  parts.push(expr.slice(start).trim());
  return parts.filter(Boolean);
}

function collectDescendants(node, out = []) {
  for (const ch of node.children || []) {
    out.push(ch);
    if (ch.type === 'element') {
      collectDescendants(ch, out);
    }
  }
  return out;
}

function stepFromNode(node, step) {
  const { axis, nodeTest, predicates } = step;

  if (nodeTest === '.') return [node];
  if (nodeTest === '..') return node.parent ? [node.parent] : [];

  // Attribute projection: /@href or //@href
  if (nodeTest.startsWith('@')) {
    const attrName = nodeTest.slice(1).toLowerCase();
    const candidates = axis === 'descendant' ? [node, ...collectDescendants(node).filter((n) => n.type === 'element')] : [node];
    const results = [];
    for (const el of candidates) {
      if (el.type === 'element' && el.attrs && Object.prototype.hasOwnProperty.call(el.attrs, attrName)) {
        results.push({ type: 'attr', name: attrName, value: el.attrs[attrName], parent: el });
      }
    }
    return results;
  }

  // Text node projection: /text() or //text()
  if (nodeTest === 'text()') {
    const pool = axis === 'descendant' ? collectDescendants(node) : node.children || [];
    let texts = pool.filter((n) => n.type === 'text' && n.value.trim().length > 0);
    for (const pred of predicates) {
      const total = texts.length;
      texts = texts.filter((t, idx) => evalPredicate(t, pred, idx + 1, total));
    }
    return texts;
  }

  const targetTag = nodeTest.toLowerCase();
  const matchesTag = (n) => n.type === 'element' && (targetTag === '*' || n.tag === targetTag);

  if (axis === 'child') {
    let matches = (node.children || []).filter(matchesTag);
    for (const pred of predicates) {
      const total = matches.length;
      matches = matches.filter((el, idx) => evalPredicate(el, pred, idx + 1, total));
    }
    return matches;
  }

  // Descendant axis (//): positional predicates apply per-parent (standard XPath semantics:
  // `//div[2]` means every <div> that is the 2nd <div> child of its parent — critical for Kazumi rules!)
  const hasPositionalPred = predicates.some((p) => /^\d+$|^last\(\)|position\(\)/.test(p.trim()));
  const allDesc = collectDescendants(node).filter(matchesTag);

  if (!hasPositionalPred) {
    let matches = allDesc;
    for (const pred of predicates) {
      const total = matches.length;
      matches = matches.filter((el, idx) => evalPredicate(el, pred, idx + 1, total));
    }
    return matches;
  }

  // Group by parent so `//div[2]` matches 2nd div of each parent, matching lxml / Flutter xpath_selector!
  const byParent = new Map();
  for (const el of allDesc) {
    const p = el.parent || node;
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(el);
  }
  const results = [];
  for (const siblings of byParent.values()) {
    let group = siblings;
    for (const pred of predicates) {
      const total = group.length;
      group = group.filter((el, idx) => evalPredicate(el, pred, idx + 1, total));
    }
    results.push(...group);
  }
  return results;
}

export function queryXPath(rootNode, xpathExpr) {
  if (!rootNode || !xpathExpr) return [];
  const trimmed = String(xpathExpr).trim();
  if (!trimmed) return [];

  const unions = splitTopLevel(trimmed, '|');
  const seen = new Set();
  const finalNodes = [];

  for (const expr of unions) {
    const steps = tokenizeSteps(expr);
    let current = [rootNode];
    for (const step of steps) {
      const next = [];
      const stepSeen = new Set();
      for (const n of current) {
        const hits = stepFromNode(n, step);
        for (const h of hits) {
          if (!stepSeen.has(h)) {
            stepSeen.add(h);
            next.push(h);
          }
        }
      }
      current = next;
      if (current.length === 0) break;
    }
    for (const n of current) {
      if (!seen.has(n)) {
        seen.add(n);
        finalNodes.push(n);
      }
    }
  }

  return finalNodes;
}

export function queryXPathText(rootNode, xpathExpr) {
  const hits = queryXPath(rootNode, xpathExpr);
  if (hits.length === 0) return '';
  return getTextContent(hits[0]).replace(/\s+/g, ' ').trim();
}

export function queryXPathHref(rootNode, xpathExpr) {
  const hits = queryXPath(rootNode, xpathExpr);
  if (hits.length === 0) return '';
  const first = hits[0];
  if (first.type === 'attr') return (first.value || '').trim();
  if (first.type === 'element') {
    return (getAttr(first, 'href') || getAttr(first, 'data-href') || getAttr(first, 'src') || getTextContent(first)).trim();
  }
  return getTextContent(first).trim();
}
