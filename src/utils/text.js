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

const CN_SEASON_NUMS = {
  一: 1, 壹: 1,
  二: 2, 贰: 2, 两: 2, 兩: 2,
  三: 3, 叁: 3,
  四: 4, 肆: 4,
  五: 5, 伍: 5,
  六: 6, 陆: 6,
  七: 7, 柒: 7,
  八: 8, 捌: 8,
  九: 9, 玖: 9,
  十: 10, 拾: 10,
};

const ROMAN_SEASON_NUMS = {
  II: 2, Ⅱ: 2,
  III: 3, Ⅲ: 3,
  IV: 4, Ⅳ: 4,
  V: 5, Ⅴ: 5,
};

function parseChineseOrArabicSeason(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d{1,2}$/.test(s)) {
    const n = Number(s);
    return n >= 1 && n <= 20 ? n : null;
  }
  if (CN_SEASON_NUMS[s] !== undefined) return CN_SEASON_NUMS[s];
  if (s.length === 2 && s[0] === '十' && CN_SEASON_NUMS[s[1]]) {
    return 10 + CN_SEASON_NUMS[s[1]];
  }
  return null;
}

export function extractSeasonNumber(title = '') {
  const clean = toHalfWidth(String(title || '')).trim();
  if (!clean) return null;

  // 1. Chinese season indicator: 第二季 / 第2期 / 第叁部
  const cnMatch = /第\s*([一二三四五六七八九十壹贰叁肆伍陆柒捌玖拾两兩\d]{1,2})\s*[季期部]/i.exec(clean);
  if (cnMatch) {
    const n = parseChineseOrArabicSeason(cnMatch[1]);
    if (n) return n;
  }

  // 2. English Season N / SN (e.g. Season 2, S2, 冰之城墙S2)
  const enMatch = /(?:^|[\s\-:：_/\u4e00-\u9fff\u3040-\u30ff])(?:season\s*0*(\d{1,2})|s0*([1-9]\d?))\b/i.exec(clean);
  if (enMatch) {
    const n = Number(enMatch[1] || enMatch[2]);
    if (Number.isFinite(n) && n >= 1 && n <= 20) return n;
  }

  // 3. Roman numerals II / III / IV / V
  const romanMatch = /(?:^|[\s\-:：])(III|II|IV|V|Ⅲ|Ⅱ|Ⅳ|Ⅴ)(?:$|[\s\-:：～~（(【[])/.exec(clean);
  if (romanMatch && ROMAN_SEASON_NUMS[romanMatch[1]]) {
    return ROMAN_SEASON_NUMS[romanMatch[1]];
  }

  // 4. Trailing standalone season digit (e.g. 冰之城墙 2 / 大理寺日志3), guarding against years and short prefixes
  const noBrackets = clean.replace(/【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, '').trim();
  const tailNumMatch = /^(.+?[\u4e00-\u9fff\u3040-\u30ffA-Za-z])\s*([2-9])$/.exec(noBrackets);
  if (tailNumMatch) {
    const prefixCompact = tailNumMatch[1].replace(/\s+/g, '');
    if (prefixCompact.length >= 2 && !/\d$/.test(prefixCompact)) {
      return Number(tailNumMatch[2]);
    }
  }

  return null;
}

export function extractAliasesFromInfobox(infobox = []) {
  if (!Array.isArray(infobox)) return [];
  const out = [];
  const seen = new Set();
  for (const row of infobox) {
    const key = String(row?.key || '').trim();
    if (!key) continue;
    if (!/(别名|中文名|^alias$)/i.test(key)) continue;
    const rawVal = String(row?.value || '');
    const parts = rawVal.split(/[\/、|,，\n]+/);
    for (const part of parts) {
      const cleaned = part.trim();
      if (cleaned.length < 2 || cleaned.length > 36) continue;
      const norm = normalizeTitle(cleaned);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      out.push(cleaned);
      if (out.length >= 6) return out;
    }
  }
  return out;
}

function stripSeasonDisplay(raw = '') {
  const s = toHalfWidth(String(raw || '')).trim();
  if (!s) return '';
  return s
    .replace(/第\s*[一二三四五六七八九十壹贰叁肆伍陆柒捌玖拾两兩\d]{1,2}\s*[季期部篇]/g, ' ')
    .replace(/\b(?:season\s*\d{1,2}|s\d{1,2}|part\s*\d{1,2}|cour\s*\d{1,2})\b/gi, ' ')
    .replace(/(?:^|[\s\-:：])(?:III|II|IV|V|Ⅲ|Ⅱ|Ⅳ|Ⅴ)(?=$|[\s\-:：～~（(【[])/g, ' ')
    .replace(/([\u4e00-\u9fff\u3040-\u30ffA-Za-z])\s*[2-9]$/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripSubtitleDisplay(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  const parts = s.split(/(?:：|:|！|!|～|~|\s+[-—–]\s+)/);
  if (parts.length <= 1) return '';
  const head = parts[0].trim();
  if (head.length >= 2 && head.length < s.length) return head;
  return '';
}

export function buildSearchKeywords({ titleCn = '', title = '', aliases = [], customKeyword = '' } = {}) {
  const rawList = [];
  const push = (v) => {
    const t = String(v || '').trim();
    if (t) rawList.push(t);
  };

  const custom = String(customKeyword || '').trim();
  if (custom) {
    push(custom);
    push(stripSeasonDisplay(custom));
    const sub = stripSubtitleDisplay(custom);
    if (sub) {
      push(sub);
      push(stripSeasonDisplay(sub));
    }
  } else {
    const cn = String(titleCn || '').trim();
    const orig = String(title || '').trim();
    if (cn) {
      push(cn);
      push(stripSeasonDisplay(cn));
      const cnSub = stripSubtitleDisplay(cn);
      if (cnSub) {
        push(cnSub);
        push(stripSeasonDisplay(cnSub));
      }
    }
    if (Array.isArray(aliases)) {
      let addedAlias = 0;
      for (const a of aliases) {
        const clean = String(a || '').trim();
        if (clean.length >= 2 && clean.length <= 20) {
          push(clean);
          addedAlias++;
          if (addedAlias >= 2) break;
        }
      }
    }
    if (orig) {
      push(orig);
      push(stripSeasonDisplay(orig));
      const origSub = stripSubtitleDisplay(orig);
      if (origSub) push(origSub);
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const item of rawList) {
    const norm = normalizeTitle(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    deduped.push(item);
  }

  const filtered = deduped.length > 1 ? deduped.filter((x) => x.replace(/\s+/g, '').length >= 2) : deduped;
  return (filtered.length > 0 ? filtered : deduped).slice(0, 5);
}

const SPECIAL_FORMAT_RE = /(剧场版|劇場版|电影版|電影版|\bmovie\b|\bova\b|\boad\b|特别篇|特別篇|总集篇|總集篇|\bsp\b|\bpv\b|预告|預告)/i;

export function scoreCandidateMatch(
  candidateTitle = '',
  { targetTitles = [], targetSeason = null, targetYear = '', candidateYear = '' } = {}
) {
  const cand = String(candidateTitle || '').trim();
  const targets = (Array.isArray(targetTitles) ? targetTitles : [])
    .map((t) => String(t || '').trim())
    .filter(Boolean);
  if (!cand || targets.length === 0) return 0;

  let rawSim = 0;
  let coreSim = 0;
  const candCore = stripSeasonDisplay(cand) || stripSeasonSuffix(cand);

  for (const t of targets) {
    const rs = titleSimilarity(t, cand);
    if (rs > rawSim) rawSim = rs;
    const tCore = stripSeasonDisplay(t) || stripSeasonSuffix(t);
    const cs = titleSimilarity(tCore, candCore);
    if (cs > coreSim) coreSim = cs;
  }

  const candSeason = extractSeasonNumber(cand);
  let score = rawSim;

  if (targetSeason !== null && candSeason !== null) {
    if (targetSeason === candSeason) {
      score = Math.min(1, Math.max(rawSim, coreSim * 0.96) + 0.08);
    } else {
      score = Math.max(0.05, Math.min(rawSim, coreSim) - 0.24);
    }
  } else if (targetSeason !== null && candSeason === null) {
    score = Math.max(0.05, Math.max(rawSim, coreSim * 0.92) - 0.08);
  } else if (targetSeason === null && candSeason !== null && candSeason >= 2) {
    score = Math.max(0.05, score - 0.20);
  }

  const candIsSpecial = SPECIAL_FORMAT_RE.test(cand);
  const targetIsSpecial = targets.some((t) => SPECIAL_FORMAT_RE.test(t));
  if (candIsSpecial !== targetIsSpecial) {
    score = Math.max(0.05, score - 0.12);
  }

  const ty = /\b((?:19|20)\d{2})\b/.exec(String(targetYear || ''))?.[1] || '';
  const cy = /\b((?:19|20)\d{2})\b/.exec(String(candidateYear || ''))?.[1] || '';
  if (ty && cy && ty === cy) {
    score = Math.min(1, score + 0.04);
  }

  return Number(Math.max(0, Math.min(1, score)).toFixed(3));
}
