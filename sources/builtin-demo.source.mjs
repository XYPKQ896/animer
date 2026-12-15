/**
 * Animer Built-in Ready-to-Use Demo Source Plugin
 *
 * Out-of-the-box test source providing:
 * - Route 1: Direct MP4 video streams (verifies Range seeking, speed, shortcuts, resume playback)
 * - Route 2: Referer-403 & no-CORS protected HLS (.m3u8) fMP4 stream (verifies local streaming proxy,
 *            header injection, and recursive master/media .m3u8 rewriting)
 */
import { DEMO_REFERER, DEMO_TOKEN } from '../src/services/demoUpstream.js';

export const manifest = {
  id: 'animer-builtin-demo',
  name: 'Animer 内置演示源',
  version: '1.0.0',
  type: 'script',
  baseUrl: 'local://animer-demo',
  priority: 99,
  enabled: true,
  builtinDemo: true,
  description: '开箱可用的本地演示源：提供直链 MP4 与模拟防盗链（Referer 403）HLS .m3u8 双线路，用于验证代理、换源、断点续播与弹幕。',
};

function buildEpisodes(origin, routeType) {
  const episodeNames = [
    '第 01 话 · 启程（测试流）',
    '第 02 话 · 相遇（测试流）',
    '第 03 话 · 轨迹（测试流）',
    '第 04 话 · 回响（测试流）',
  ];

  if (routeType === 'hls') {
    return episodeNames.map((title, idx) => ({
      number: idx + 1,
      title,
      type: 'hls',
      url: `${origin}/demo-upstream/protected-hls/master.m3u8?ep=${idx + 1}`,
    }));
  }

  return episodeNames.map((title, idx) => ({
    number: idx + 1,
    title,
    type: 'mp4',
    url: `${origin}/demo-upstream/direct/${idx % 2 === 0 ? 'ep01.mp4' : 'ep02.mp4'}?ep=${idx + 1}`,
  }));
}

export async function search(keyword, ctx) {
  const cleanTitle = String(keyword || '').trim() || 'Animer 演示番剧';
  const id = `demo:${encodeURIComponent(cleanTitle)}`;
  return [
    {
      id,
      title: cleanTitle,
      cover: '/demo-upstream/posters/frieren.svg',
      remarks: '内置测试源 · MP4 / 防盗链 HLS 双线路',
      year: '2026',
      routes: [
        {
          name: '线路一 · 直链 MP4',
          episodes: buildEpisodes(ctx.serverOrigin, 'mp4'),
        },
        {
          name: '线路二 · HLS 防盗链 (.m3u8)',
          episodes: buildEpisodes(ctx.serverOrigin, 'hls'),
        },
      ],
    },
  ];
}

export async function getDetail(sourceAnimeId, ctx) {
  const decoded = sourceAnimeId.startsWith('demo:')
    ? decodeURIComponent(sourceAnimeId.slice(5))
    : 'Animer 演示番剧';

  return {
    id: sourceAnimeId,
    title: decoded,
    cover: '/demo-upstream/posters/frieren.svg',
    routes: [
      {
        name: '线路一 · 直链 MP4',
        episodes: buildEpisodes(ctx.serverOrigin, 'mp4'),
      },
      {
        name: '线路二 · HLS 防盗链 (.m3u8)',
        episodes: buildEpisodes(ctx.serverOrigin, 'hls'),
      },
    ],
  };
}

export async function resolveStream(episodeUrl) {
  const isProtectedHls = episodeUrl.includes('/protected-hls/');
  if (isProtectedHls) {
    return {
      url: episodeUrl,
      type: 'hls',
      quality: '720P HLS · 防盗链已代理',
      note: '此上游强制校验 Referer 与 Token 且无 CORS，由 Animer 本地流媒体代理自动注入请求头并重写 .m3u8 播放列表。',
      headers: {
        Referer: DEMO_REFERER,
        'X-Demo-Token': DEMO_TOKEN,
      },
    };
  }

  return {
    url: episodeUrl,
    type: 'mp4',
    quality: '720P MP4 · 直链代理',
    note: '标准直链 MP4 测试流，支持 HTTP Range 精准拖动与外置播放器联动。',
    headers: {
      Referer: 'https://animer.local/',
    },
  };
}

export async function healthCheck(ctx) {
  const start = Date.now();
  const resp = await ctx.fetch(`${ctx.serverOrigin}/demo-upstream/protected-hls/master.m3u8`, {
    headers: {
      Referer: DEMO_REFERER,
      'X-Demo-Token': DEMO_TOKEN,
    },
  }, 3000);
  const latencyMs = Date.now() - start;
  return {
    ok: resp.ok,
    latencyMs,
    message: resp.ok ? '内置 MP4 / HLS 防盗链测试源就绪' : `HTTP ${resp.status}`,
  };
}
