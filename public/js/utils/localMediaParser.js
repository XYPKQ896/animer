const SUPPORTED_VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|m4v)$/i;

const RELEASE_NOISE_RE =
  /\b(2160p|1080p|720p|480p|4k|uhd|bdrip|webrip|web-dl|webdl|bluray|bd|remux|x264|x265|hevc|av1|h\.?264|h\.?265|10bit|8bit|flac|aac|opus|ac3|chs|cht|jpn|eng|gb|big5|ass|srt|mp4|mkv|v2|v3)\b/gi;

export function isSupportedLocalVideoFile(fileName) {
  return SUPPORTED_VIDEO_EXT_RE.test(String(fileName || '').trim());
}

/**
 * Extracts a clean anime title, episode number, and optional season number
 * from common fansub / BDrip local filenames like:
 * - "[ANi] 葬送的芙莉莲 - 12 [1080P][Baha][WEB-DL].mp4"
 * - "【澄空学园】进击的巨人 S04E08 (HEVC 10bit).mkv"
 * - "Frieren.S01E03.1080p.WEB-DL.mp4"
 */
export function parseAnimeFilename(fileName) {
  const rawName = String(fileName || '').trim();
  const baseName = rawName.replace(/^.*[\\/]/, '').replace(SUPPORTED_VIDEO_EXT_RE, '');

  let working = baseName.replace(/[_]+/g, ' ').replace(/\./g, ' ');
  let seasonNumber = null;
  let episodeNumber = null;

  // 1. S01E05 / S2E12 pattern
  const seMatch = /\bS(\d{1,2})\s*E(\d{1,4})(?:v\d)?\b/i.exec(working);
  if (seMatch) {
    seasonNumber = Number(seMatch[1]);
    episodeNumber = Number(seMatch[2]);
    working = working.slice(0, seMatch.index) + ' ' + working.slice(seMatch.index + seMatch[0].length);
  }

  // 2. Strip leading fansub group tags like [ANi], 【澄空学园】, [Lilith-Raws]
  working = working.replace(/^(?:\s*(?:\[[^\]]+\]|【[^】]+】|\([^)]+\)))+\s*/, '');

  // 3. Episode patterns: 第12话 / 第12集 / EP12 / E12 / - 12 / [12]
  if (episodeNumber === null) {
    const cnEp = /第\s*(\d{1,4})\s*[话話集回]/i.exec(working);
    if (cnEp) {
      episodeNumber = Number(cnEp[1]);
      working = working.slice(0, cnEp.index);
    }
  }

  if (episodeNumber === null) {
    const epTag = /\b(?:EP|E)\s*(\d{1,4})(?:v\d)?\b/i.exec(working);
    if (epTag) {
      episodeNumber = Number(epTag[1]);
      working = working.slice(0, epTag.index);
    }
  }

  if (episodeNumber === null) {
    const bracketEp = /[\[\(【]\s*(\d{1,4})(?:v\d)?\s*[\]\)】]/.exec(working);
    if (bracketEp && Number(bracketEp[1]) > 0 && Number(bracketEp[1]) < 2000) {
      episodeNumber = Number(bracketEp[1]);
      working = working.slice(0, bracketEp.index);
    }
  }

  if (episodeNumber === null) {
    const dashEp = /\s[-–—]\s*(\d{1,4})(?:v\d)?(?=\s|$|[\[\(【])/.exec(working);
    if (dashEp) {
      episodeNumber = Number(dashEp[1]);
      working = working.slice(0, dashEp.index);
    }
  }

  if (episodeNumber === null) {
    const trailingEp = /\s(\d{1,3})(?:v\d)?(?=\s*(?:[\[\(【]|$))/.exec(working);
    if (trailingEp && Number(trailingEp[1]) > 0 && Number(trailingEp[1]) < 1900) {
      episodeNumber = Number(trailingEp[1]);
      working = working.slice(0, trailingEp.index);
    }
  }

  // Strip remaining bracketed metadata blocks & release noise
  working = working
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)/g, ' ')
    .replace(RELEASE_NOISE_RE, ' ')
    .replace(/[-–—|·]+$/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return {
    rawName,
    title: working || baseName.trim() || '本地视频',
    episodeNumber: episodeNumber !== null && Number.isFinite(episodeNumber) ? episodeNumber : 1,
    seasonNumber,
  };
}
