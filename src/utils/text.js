/**
 * Utilities for normalizing anime titles, extracting episode numbers,
 * and computing fuzzy match scores across Bangumi, external sources, and Dandanplay.
 */

const FULLWIDTH_OFFSET = 0xfee0;

export function toHalfWidth(str = '') {
  return String(str).replace(/[\uff01-\uff5e]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - FULLWIDTH_OFFSET)
  );
}

export function normalizeTitle(title = '') {
  return toHalfWidth(title)
    .toLowerCase()
    .replace(/【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, ' ')
    .replace(/[·•・:：\-—–_~～!！?？,，.。/／\\'"“”‘’《》「」『』]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripSeasonSuffix(title = '') {
  return normalizeTitle(title)
    .replace(/\b(season\s*\d+|s\d+|part\s*\d+|cour\s*\d+|tv|ova|oad|sp)\b/gi, '')
    .replace(/第[一二三四五六七八九十\d]+[季期部篇]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractEpisodeNumber(label = '', fallbackIndex = 1) {
  const clean = toHalfWidth(String(label || '')).trim();
  if (!clean) return fallbackIndex;

  // Match patterns like 第12集, 第01话, EP12, E01, #03, 01話
  const patterns = [
    /第\s*(\d+(?:\.\d+)?)\s*[话話集回]/i,
    /\b(?:ep|e|episode)\s*0*(\d+(?:\.\d+)?)\b/i,
    /#\s*0*(\d+(?:\.\d+)?)/,
    /^0*(\d+(?:\.\d+)?)$/,
    /\b0*(\d+(?:\.\d+)?)\s*(?:话|話|集|v\d)?\b/,
  ];

  for (const regex of patterns) {
    const m = clean.match(regex);
    if (m && m[1]) {
      const num = Number(m[1]);
      if (Number.isFinite(num) && num >= 0 && num < 5000) {
        return num;
      }
    }
  }
  return fallbackIndex;
}

export function titleSimilarity(a = '', b = '') {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    const minLen = Math.min(na.length, nb.length);
    const maxLen = Math.max(na.length, nb.length);
    return 0.72 + 0.25 * (minLen / maxLen);
  }

  // Bigram Dice coefficient works great for CJK + Latin titles
  const bigrams = (s) => {
    const compact = s.replace(/\s+/g, '');
    if (compact.length < 2) return new Set([compact]);
    const set = new Set();
    for (let i = 0; i < compact.length - 1; i++) {
      set.add(compact.slice(i, i + 2));
    }
    return set;
  };

  const setA = bigrams(na);
  const setB = bigrams(nb);
  let overlap = 0;
  for (const gram of setA) {
    if (setB.has(gram)) overlap++;
  }
  return (2 * overlap) / (setA.size + setB.size);
}

export function extractBestKeywords(anime) {
  const candidates = [];
  if (anime?.titleCn) candidates.push(anime.titleCn);
  if (anime?.title) candidates.push(anime.title);
  if (anime?.name_cn) candidates.push(anime.name_cn);
  if (anime?.name) candidates.push(anime.name);
  const unique = [];
  for (const raw of candidates) {
    const trimmed = String(raw || '').trim();
    if (trimmed && !unique.includes(trimmed)) {
      unique.push(trimmed);
    }
  }
  return unique;
}
