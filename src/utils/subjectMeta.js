/**
 * Shared pure helpers for extracting and normalizing persistent anime subject metadata
 * (genre tags and animation studios) decoupled from volatile API cache rows.
 */

export const GENERIC_NOISE_TAGS = new Set([
  'TV',
  'OVA',
  'OAD',
  'WEB',
  '剧场版',
  '动画',
  '日本',
  '日本动画',
  '动漫',
  '番剧',
  '漫改',
  '漫画改',
  '轻小说改',
  '轻改',
  '游戏改',
  '小说改',
  '原创',
  '原创动画',
  '续作',
  '未确定',
  '新番',
  '国漫',
  '国产',
  '中国',
  '欧美',
]);

/**
 * Filters generic format/year/country tags out of Bangumi tag lists so real genres shine.
 */
export function filterMeaningfulTags(tags = []) {
  if (!Array.isArray(tags)) return [];
  const rawClean = [];
  const seen = new Set();
  for (const item of tags) {
    const t = typeof item === 'string' ? item.trim() : String(item?.name || '').trim();
    if (!t || t.length > 18) continue;
    const low = t.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    rawClean.push(t);
  }

  const filtered = rawClean.filter((t) => {
    if (GENERIC_NOISE_TAGS.has(t)) return false;
    if (/^(19|20)\d{2}(年(\d{1,2}月)?)?$/.test(t)) return false;
    if (/^\d{1,2}月$/.test(t)) return false;
    return true;
  });

  return filtered.length > 0 ? filtered : rawClean;
}

/**
 * Extracts animation studio names from Bangumi infobox rows.
 */
export function extractStudiosFromInfobox(infobox = []) {
  if (!Array.isArray(infobox)) return [];
  const out = [];
  const seen = new Set();
  for (const row of infobox) {
    const key = String(row?.key || '').trim();
    if (!/^(动画制作|制作公司|制作)$/.test(key)) continue;
    const parts = String(row?.value || '')
      .replace(/\([^)]*\)|（[^）]*）/g, '')
      .split(/[、/×,，&\n]+/);
    for (const p of parts) {
      const clean = p.trim();
      if (clean.length < 2 || clean.length > 32) continue;
      const low = clean.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(clean);
    }
  }
  return out;
}

function dedupeCleanStrings(list, maxLen = 16, maxStrLen = 36) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const val = typeof item === 'string' ? item.trim() : String(item?.name || item || '').trim();
    if (!val || val.length > maxStrLen) continue;
    const low = val.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(val);
    if (out.length >= maxLen) break;
  }
  return out;
}

/**
 * Normalizes a subject metadata payload for persistent storage in subject_meta.
 */
export function normalizeSubjectMetaRecord(input = {}) {
  const animeId = String(input.anime_id ?? input.id ?? '').trim();
  const rawTags = Array.isArray(input.tags) ? input.tags : [];
  const rawStudios = Array.isArray(input.studios)
    ? input.studios
    : Array.isArray(input.infobox)
      ? extractStudiosFromInfobox(input.infobox)
      : [];

  return {
    anime_id: animeId,
    title: String(input.title || '').trim(),
    title_cn: String(input.title_cn ?? input.titleCn ?? '').trim(),
    cover: String(input.cover || '').trim(),
    score: Number(input.score || 0),
    total_eps: Number(input.total_eps ?? input.totalEpisodes ?? 0),
    air_date: String(input.air_date ?? input.airDate ?? '').trim(),
    tags: dedupeCleanStrings(rawTags, 16, 24),
    studios: dedupeCleanStrings(rawStudios, 8, 36),
    updated_at: Number(input.updated_at) > 0 ? Number(input.updated_at) : Date.now(),
  };
}
