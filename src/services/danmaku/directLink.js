import { pickEpisodeByNumber } from './common.js';

/**
 * Resolves a pasted Bilibili / Bangumi(Animeko) / Tencent / iQIYI / Bahamut URL or ID directly to real danmaku.
 */
export function createDirectLinkLoader({ animeko, tencent, iqiyi, bahamut, bilibili }) {
  return async function loadFromBilibiliLink(input, episodeNumber = 1) {
    const raw = String(input || '').trim();
    if (!raw) throw new Error('请输入 B站 / bgm.tv / 腾讯视频 / 爱奇艺 / 巴哈姆特链接或 ID');

    // 0a. Bangumi / Animeko direct episode link: bgm.tv/ep/12345 or animeko:12345
    const bgmEpMatch =
      /(?:bgm\.tv|bangumi\.tv|chii\.in)\/ep\/(\d+)/i.exec(raw) ||
      /^animeko[:\s]+(\d+)$/i.exec(raw);
    if (bgmEpMatch) {
      const epId = Number(bgmEpMatch[1]);
      const loaded = await animeko.getCommentsByEpId(epId);
      return {
        matched: true,
        source: 'animeko',
        provider: 'animeko',
        episodeId: epId,
        bgmEpId: epId,
        animeTitle: `Animeko 弹幕 #${epId}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 0b. Bangumi / Animeko subject link: bgm.tv/subject/400602
    const bgmSubMatch = /(?:bgm\.tv|bangumi\.tv|chii\.in)\/subject\/(\d+)/i.exec(raw);
    if (bgmSubMatch) {
      const subjectId = Number(bgmSubMatch[1]);
      const season = await animeko.getAnimeEpisodes(subjectId);
      if (!season || !season.episodes.length) throw new Error('未找到该 Bangumi 条目的剧集');
      const ep = pickEpisodeByNumber(season.episodes, episodeNumber, (e) => e.title);
      const loaded = await animeko.getCommentsByEpId(ep.episodeId);
      return {
        matched: true,
        source: 'animeko',
        provider: 'animeko',
        remoteAnimeId: subjectId,
        episodeId: ep.episodeId,
        bgmEpId: ep.episodeId,
        animeTitle: season.animeTitle,
        episodeTitle: ep.episodeTitle,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 0c. Tencent Video direct links: v.qq.com/x/cover/{cid}/{vid}.html, v.qq.com/x/cover/{cid}.html, v.qq.com/x/page/{vid}.html, qq:{vid}
    const qqCoverVidMatch = /v\.qq\.com\/x\/cover\/([A-Za-z0-9]+)\/([A-Za-z0-9]+)\.html/i.exec(raw);
    if (qqCoverVidMatch) {
      const cid = qqCoverVidMatch[1];
      const vid = qqCoverVidMatch[2];
      const loaded = await tencent.getCommentsByVid(vid);
      return {
        matched: true,
        source: 'tencent',
        provider: 'tencent',
        remoteAnimeId: cid,
        vid,
        episodeId: vid,
        animeTitle: `腾讯视频 #${cid}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    const qqCoverOnlyMatch = /v\.qq\.com\/x\/cover\/([A-Za-z0-9]+)\.html/i.exec(raw);
    if (qqCoverOnlyMatch) {
      const cid = qqCoverOnlyMatch[1];
      const season = await tencent.getAnimeEpisodes(cid);
      if (!season || !season.episodes.length) throw new Error('未找到该腾讯视频专辑的剧集');
      const ep = pickEpisodeByNumber(season.episodes, episodeNumber, (e) => e.title);
      const loaded = await tencent.getCommentsByVid(ep.vid);
      return {
        matched: true,
        source: 'tencent',
        provider: 'tencent',
        remoteAnimeId: cid,
        vid: ep.vid,
        episodeId: ep.vid,
        animeTitle: season.animeTitle,
        episodeTitle: ep.episodeTitle,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    const qqVidMatch =
      /v\.qq\.com\/x\/page\/([A-Za-z0-9]+)\.html/i.exec(raw) ||
      /(?:m\.)?v\.qq\.com\/[^#\s]*[?&]vid=([A-Za-z0-9]+)/i.exec(raw) ||
      /^(?:qq|tencent)[:\s]+([A-Za-z0-9_=-]+)$/i.exec(raw);
    if (qqVidMatch) {
      const vid = qqVidMatch[1];
      const loaded = await tencent.getCommentsByVid(vid);
      return {
        matched: true,
        source: 'tencent',
        provider: 'tencent',
        vid,
        episodeId: vid,
        animeTitle: `腾讯视频 #${vid}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 0d. iQIYI direct links: iqiyi.com/v_{id}.html or iqiyi:{id}
    const iqiyiMatch =
      /iqiyi\.com\/v_([A-Za-z0-9]+)\.html/i.exec(raw) ||
      /^iqiyi[:\s]+([A-Za-z0-9_]+)$/i.exec(raw);
    if (iqiyiMatch) {
      const vid = iqiyiMatch[1];
      const loaded = await iqiyi.getCommentsByVid(vid);
      return {
        matched: true,
        source: 'iqiyi',
        provider: 'iqiyi',
        remoteAnimeId: vid,
        tvid: loaded.tvid,
        episodeId: vid,
        animeTitle: `爱奇艺 #${vid}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 0e. Bahamut Animation Crazy link: ani.gamer.com.tw/animeVideo.php?sn=... or animeRef.php?sn=... or gamer:12345
    const gamerRefMatch = /ani\.gamer\.com\.tw\/animeRef\.php\?[^#\s]*\bsn=(\d+)/i.exec(raw);
    if (gamerRefMatch) {
      const season = await bahamut.getAnimeEpisodes(Number(gamerRefMatch[1]), { isRef: true });
      if (!season || !season.episodes.length) throw new Error('未找到该巴哈姆特番剧的剧集');
      const ep = pickEpisodeByNumber(season.episodes, episodeNumber, (e) => e.title);
      const loaded = await bahamut.getCommentsBySn(ep.sn);
      return {
        matched: true,
        source: 'gamer',
        provider: 'gamer',
        remoteAnimeId: season.videoSn || season.animeId,
        cid: ep.sn,
        sn: ep.sn,
        episodeId: ep.sn,
        animeTitle: season.animeTitle,
        episodeTitle: ep.episodeTitle,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    const gamerVidMatch =
      /ani\.gamer\.com\.tw\/animeVideo\.php\?[^#\s]*\bsn=(\d+)/i.exec(raw) ||
      /^gamer[:\s]+(\d+)$/i.exec(raw) ||
      /^sn[=:\s]?(\d+)$/i.exec(raw);
    if (gamerVidMatch) {
      const videoSn = Number(gamerVidMatch[1]);
      const loaded = await bahamut.getCommentsBySn(videoSn);
      let animeTitle = `巴哈姆特动画 #${videoSn}`;
      let episodeTitle = `第 ${episodeNumber} 话`;
      let remoteAnimeId = videoSn;
      try {
        const info = await bahamut.getAnimeEpisodes(videoSn, { isRef: false });
        if (info) {
          animeTitle = info.animeTitle || animeTitle;
          remoteAnimeId = info.videoSn || info.animeId || videoSn;
          const hitEp = info.episodes.find((e) => Number(e.sn) === videoSn);
          if (hitEp) episodeTitle = hitEp.episodeTitle;
        }
      } catch {
        // comments already loaded successfully
      }
      return {
        matched: true,
        source: 'gamer',
        provider: 'gamer',
        remoteAnimeId,
        cid: videoSn,
        sn: videoSn,
        episodeId: videoSn,
        animeTitle,
        episodeTitle,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 1. Direct ep ID (e.g. bilibili.com/bangumi/play/ep123456 or ep123456)
    const epMatch = /\bep(\d+)\b/i.exec(raw);
    if (epMatch) {
      const epId = Number(epMatch[1]);
      const data = await bilibili.fetchJson(`${bilibili.biliApiBase}/pgc/view/web/season?ep_id=${epId}`);
      const res = data.result || {};
      const ep = (res.episodes || []).find((e) => Number(e.id) === epId) || res.episodes?.[0];
      if (!ep?.cid) throw new Error('未能从该 B站 ep 链接提取 cid');
      const loaded = await bilibili.getCommentsByCid(ep.cid);
      return {
        matched: true,
        source: 'bilibili',
        provider: 'bilibili',
        seasonId: Number(res.season_id || 0) || null,
        remoteAnimeId: Number(res.season_id || 0) || null,
        cid: ep.cid,
        episodeId: ep.cid,
        animeTitle: res.title || '',
        episodeTitle: ep.long_title ? `第 ${ep.title} 话 · ${ep.long_title}` : `第 ${ep.title} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 2. Direct ss ID (e.g. bilibili.com/bangumi/play/ss12345 or ss12345)
    const ssMatch = /\bss(\d+)\b/i.exec(raw);
    if (ssMatch) {
      const season = await bilibili.getAnimeEpisodes(Number(ssMatch[1]));
      if (!season || !season.episodes.length) throw new Error('未找到该 B站季度的剧集');
      const ep = pickEpisodeByNumber(season.episodes, episodeNumber, (e) => e.title);
      const loaded = await bilibili.getCommentsByCid(ep.cid);
      return {
        matched: true,
        source: 'bilibili',
        provider: 'bilibili',
        seasonId: season.seasonId,
        remoteAnimeId: season.seasonId,
        cid: ep.cid,
        episodeId: ep.cid,
        animeTitle: season.animeTitle,
        episodeTitle: ep.episodeTitle,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 3. BV video ID (e.g. BV1xx411c7mD)
    const bvMatch = /\b(BV[0-9A-Za-z]{10})\b/.exec(raw);
    if (bvMatch) {
      const bvid = bvMatch[1];
      const data = await bilibili.fetchJson(`${bilibili.biliApiBase}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
      const v = data.data || {};
      const pages = Array.isArray(v.pages) ? v.pages : [];
      const page = pages[Math.max(0, (Number(episodeNumber) || 1) - 1)] || pages[0];
      const cid = page?.cid || v.cid;
      if (!cid) throw new Error('未能从该 BV 号获取 cid');
      const loaded = await bilibili.getCommentsByCid(cid);
      return {
        matched: true,
        source: 'bilibili',
        provider: 'bilibili',
        cid,
        episodeId: cid,
        animeTitle: v.title || bvid,
        episodeTitle: page?.part || '正片',
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 4. Direct numeric cid
    if (/^\d{6,12}$/.test(raw)) {
      const loaded = await bilibili.getCommentsByCid(Number(raw));
      return {
        matched: true,
        source: 'bilibili',
        provider: 'bilibili',
        cid: Number(raw),
        episodeId: Number(raw),
        animeTitle: `B站弹幕 #${raw}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    throw new Error('未能识别链接格式（支持 B站 BV/ep/ss/cid、bgm.tv、v.qq.com、iqiyi.com 或 巴哈姆特链接）');
  };
}
