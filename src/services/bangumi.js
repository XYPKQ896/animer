import { fetchWithTimeout } from '../utils/http.js';
import { extractStudiosFromInfobox } from '../utils/subjectMeta.js';

const WEEKDAYS = [
  { id: 1, en: 'Mon', cn: '星期一', ja: '月曜日' },
  { id: 2, en: 'Tue', cn: '星期二', ja: '火曜日' },
  { id: 3, en: 'Wed', cn: '星期三', ja: '水曜日' },
  { id: 4, en: 'Thu', cn: '星期四', ja: '木曜日' },
  { id: 5, en: 'Fri', cn: '星期五', ja: '金曜日' },
  { id: 6, en: 'Sat', cn: '星期六', ja: '土曜日' },
  { id: 7, en: 'Sun', cn: '星期日', ja: '日曜日' },
];

/**
 * Curated offline fallback catalog used ONLY when Bangumi API (api.bgm.tv) is unreachable
 * (e.g., offline environments), so users can still test discovery, detail, playback, and danmaku.
 */
const OFFLINE_CATALOG = [
  {
    id: 400602,
    weekday: 5,
    name: '葬送のフリーレン',
    name_cn: '葬送的芙莉莲',
    summary:
      '打倒魔王的勇者一行人凯旋后，身为长命种精灵的魔法使芙莉莲见证了伙伴的衰老与离世。为了更了解人类，她踏上了重走昔日冒险之路的新旅程。',
    score: 8.9,
    rank: 12,
    doing_count: 18500,
    rating_total: 26400,
    total_episodes: 28,
    date: '2023-09-29',
    platform: 'TV',
    posterSlug: 'frieren',
    tags: ['奇幻', '冒险', '治愈', 'MADHOUSE', '公路片'],
    infobox: [
      { key: '导演', value: '斋藤圭一郎' },
      { key: '动画制作', value: 'MADHOUSE' },
      { key: '音乐', value: 'Evan Call' },
      { key: '原作', value: '山田钟人 / 阿部司' },
    ],
    episodes: [
      { sort: 1, name: '冒険の終わり', name_cn: '冒险的终点', airdate: '2023-09-29', duration: '24:00' },
      { sort: 2, name: '別に魔法じゃなくたって…', name_cn: '就算不是魔法也没关系…', airdate: '2023-09-29', duration: '24:00' },
      { sort: 3, name: '人を殺す魔法', name_cn: '杀人魔法', airdate: '2023-09-29', duration: '24:00' },
      { sort: 4, name: '魂の眠る地', name_cn: '灵魂长眠之地', airdate: '2023-09-29', duration: '24:00' },
      { sort: 5, name: '死者の幻影', name_cn: '死者的幻影', airdate: '2023-10-06', duration: '24:00' },
      { sort: 6, name: '村の英雄', name_cn: '村子的英雄', airdate: '2023-10-13', duration: '24:00' },
    ],
  },
  {
    id: 420628,
    weekday: 6,
    name: '薬屋のひとりごと',
    name_cn: '药屋少女的呢喃',
    summary:
      '曾在花街担任药师的少女猫猫被卖入后宫成为侍女，凭借对毒药与药草的敏锐直觉，接连破解深宫中暗流涌动的谜团与权谋事件。',
    score: 8.4,
    rank: 85,
    doing_count: 14200,
    rating_total: 19300,
    total_episodes: 24,
    date: '2023-10-22',
    platform: 'TV',
    posterSlug: 'apothecary',
    tags: ['悬疑', '推理', '古风', 'OLM', '轻小说改'],
    infobox: [
      { key: '导演', value: '长沼范裕' },
      { key: '动画制作', value: 'TOHO animation STUDIO × OLM' },
      { key: '原作', value: '日向夏' },
    ],
    episodes: [
      { sort: 1, name: '猫猫', name_cn: '猫猫', airdate: '2023-10-22', duration: '24:00' },
      { sort: 2, name: '無愛想な薬師', name_cn: '冷淡的药师', airdate: '2023-10-22', duration: '24:00' },
      { sort: 3, name: '幽霊騒動', name_cn: '幽灵骚动', airdate: '2023-10-22', duration: '24:00' },
      { sort: 4, name: '恫喝', name_cn: '恫吓', airdate: '2023-10-29', duration: '24:00' },
    ],
  },
  {
    id: 467461,
    weekday: 4,
    name: 'ダンダダン',
    name_cn: '胆大党',
    summary:
      '相信幽灵却不信外星人的辣妹绫濑桃，与相信外星人却不信幽灵的宅男高仓健，因一场赌约各自撞上了真正的怪异，卷入超高速的超自然青春大冒险。',
    score: 8.2,
    rank: 140,
    doing_count: 13800,
    rating_total: 16200,
    total_episodes: 12,
    date: '2024-10-03',
    platform: 'TV',
    posterSlug: 'dandadan',
    tags: ['科幻', '动作', '喜剧', 'Science SARU', '漫改'],
    infobox: [
      { key: '导演', value: '山代风我' },
      { key: '动画制作', value: 'Science SARU' },
      { key: '音乐', value: '牛尾宪辅' },
    ],
    episodes: [
      { sort: 1, name: 'それって恋のはじまりじゃんよ', name_cn: '那不就是恋爱的开始嘛', airdate: '2024-10-03', duration: '24:00' },
      { sort: 2, name: 'それって宇宙人じゃね', name_cn: '那不就是外星人吗', airdate: '2024-10-10', duration: '24:00' },
      { sort: 3, name: 'ババアとババアが激突じゃんか', name_cn: '婆婆和婆婆对撞起来了啊', airdate: '2024-10-17', duration: '24:00' },
      { sort: 4, name: 'ターボババアをぶっ飛ばそう', name_cn: '把高速婆婆打飞吧', airdate: '2024-10-24', duration: '24:00' },
    ],
  },
  {
    id: 328609,
    weekday: 7,
    name: 'ぼっち・ざ・ろっく！',
    name_cn: '孤独摇滚！',
    summary:
      '极度社恐的高中生后藤一里怀揣组建乐队的梦想独自苦练吉他，直到偶然被伊地知虹夏拉入“纽带乐队”，在 Livehouse 的舞台上奏响属于自己的声音。',
    score: 8.6,
    rank: 28,
    doing_count: 12600,
    rating_total: 31800,
    total_episodes: 12,
    date: '2022-10-08',
    platform: 'TV',
    posterSlug: 'bocchi',
    tags: ['音乐', '喜剧', '日常', 'CloverWorks', '乐队'],
    infobox: [
      { key: '导演', value: '斋藤圭一郎' },
      { key: '动画制作', value: 'CloverWorks' },
      { key: '原作', value: '滨路晶' },
    ],
    episodes: [
      { sort: 1, name: '転がるぼっち', name_cn: '翻转的孤独', airdate: '2022-10-08', duration: '24:00' },
      { sort: 2, name: 'また明日', name_cn: '明天见', airdate: '2022-10-15', duration: '24:00' },
      { sort: 3, name: '馳せサンズ', name_cn: '奔赴而来', airdate: '2022-10-22', duration: '24:00' },
      { sort: 4, name: 'ジャンピングガール(ズ)', name_cn: '跳跃少女(们)', airdate: '2022-10-29', duration: '24:00' },
    ],
  },
  {
    id: 395378,
    weekday: 4,
    name: 'ダンジョン飯',
    name_cn: '迷宫饭',
    summary:
      '为了营救在迷宫深处被红龙吞食的妹妹，囊中羞涩的冒险者莱欧斯决定就地取材——将迷宫中的魔物烹制成美味料理，展开一场别开生面的美食探索之旅。',
    score: 8.5,
    rank: 45,
    doing_count: 10900,
    rating_total: 15800,
    total_episodes: 24,
    date: '2024-01-04',
    platform: 'TV',
    posterSlug: 'dungeon',
    tags: ['奇幻', '美食', '冒险', 'TRIGGER', '漫改'],
    infobox: [
      { key: '导演', value: '宫岛善博' },
      { key: '动画制作', value: 'TRIGGER' },
      { key: '原作', value: '九井谅子' },
    ],
    episodes: [
      { sort: 1, name: '水炊き / タルト', name_cn: '水煮锅 / 挞', airdate: '2024-01-04', duration: '24:00' },
      { sort: 2, name: 'ローストバジリスク / オムレツ / かき揚げ', name_cn: '烤鸡蛇 / 煎蛋卷 / 什锦天妇罗', airdate: '2024-01-11', duration: '24:00' },
      { sort: 3, name: '動く鎧', name_cn: '活动铠甲', airdate: '2024-01-18', duration: '24:00' },
      { sort: 4, name: 'キャベツ煮 / オーク', name_cn: '炖卷心菜 / 兽人', airdate: '2024-01-25', duration: '24:00' },
    ],
  },
  {
    id: 431767,
    weekday: 5,
    name: 'ガールズバンドクライ',
    name_cn: 'Girls Band Cry',
    summary:
      '高中辍学独自前往东京的井芹仁菜，与在街头演奏的吉他手河原木桃香相遇。五名心怀不甘与执念的少女集结成无刺有刺乐队，向世界呐喊。',
    score: 8.3,
    rank: 96,
    doing_count: 9800,
    rating_total: 17400,
    total_episodes: 13,
    date: '2024-04-05',
    platform: 'TV',
    posterSlug: 'girlsband',
    tags: ['音乐', '原创', '3D', '东映动画', '青春'],
    infobox: [
      { key: '导演', value: '酒井和男' },
      { key: '脚本', value: '花田十辉' },
      { key: '动画制作', value: '东映动画' },
    ],
    episodes: [
      { sort: 1, name: '東京ワッショイ', name_cn: '东京喧嚣', airdate: '2024-04-05', duration: '24:00' },
      { sort: 2, name: '夜行性の生き物3匹', name_cn: '三只夜行性生物', airdate: '2024-04-12', duration: '24:00' },
      { sort: 3, name: 'ズッコケ問答', name_cn: '跑调问答', airdate: '2024-04-19', duration: '24:00' },
      { sort: 4, name: '感謝（驚）', name_cn: '感谢（惊）', airdate: '2024-04-26', duration: '24:00' },
    ],
  },
  {
    id: 373247,
    weekday: 1,
    name: '無職転生 II ～異世界行ったら本気だす～',
    name_cn: '无职转生 II',
    summary:
      '在经历惨痛的离别后，鲁迪乌斯怀揣寻找失踪母亲与疗愈内心的信念踏入北方大地与魔法大学，在新的邂逅中重拾前行勇气。',
    score: 7.9,
    rank: 290,
    doing_count: 9400,
    rating_total: 14100,
    total_episodes: 24,
    date: '2023-07-02',
    platform: 'TV',
    posterSlug: 'mushoku',
    tags: ['异世界', '奇幻', '成长', 'Studio Bind'],
    infobox: [
      { key: '动画制作', value: 'Studio Bind' },
      { key: '原作', value: '理不尽な孫の手' },
    ],
    episodes: [
      { sort: 1, name: '失意の魔術師', name_cn: '失意的魔术师', airdate: '2023-07-09', duration: '24:00' },
      { sort: 2, name: '真夜中の森', name_cn: '深夜的森林', airdate: '2023-07-16', duration: '24:00' },
      { sort: 3, name: '急接近', name_cn: '急速接近', airdate: '2023-07-23', duration: '24:00' },
    ],
  },
  {
    id: 411427,
    weekday: 2,
    name: 'SPY×FAMILY Season 2',
    name_cn: '间谍过家家 第二季',
    summary:
      '王牌间谍“黄昏”、杀手约尔与拥有读心能力的少女阿尼亚组成的临时家庭，在日常欢笑与秘密任务之间继续守护世界和平。',
    score: 7.8,
    rank: 340,
    doing_count: 8900,
    rating_total: 13200,
    total_episodes: 12,
    date: '2023-10-07',
    platform: 'TV',
    posterSlug: 'spy',
    tags: ['喜剧', '家庭', '动作', 'WIT STUDIO', 'CloverWorks'],
    infobox: [
      { key: '动画制作', value: 'WIT STUDIO × CloverWorks' },
      { key: '原作', value: '远藤达哉' },
    ],
    episodes: [
      { sort: 1, name: 'ちちとははをびこうせよ', name_cn: '跟踪爸爸和妈妈', airdate: '2023-10-07', duration: '24:00' },
      { sort: 2, name: 'ボンドの生存戦略', name_cn: '邦德的生存战略', airdate: '2023-10-14', duration: '24:00' },
      { sort: 3, name: '豪華客船編', name_cn: '豪华游轮篇', airdate: '2023-10-21', duration: '24:00' },
    ],
  },
];

export function upgradeBangumiCoverUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (s.startsWith('/demo-upstream/')) return s;
  // Normalize http -> https and upgrade legacy Bangumi thumbnails (e.g. /pic/cover/c/... which is only 150px!)
  // or /r/100|/r/200|/r/400 to Bangumi's crisp 800px Retina HD resize tier (/r/800/pic/cover/l/...)
  const httpsUrl = s.replace(/^http:\/\/(lain\.bgm\.tv\/)/i, 'https://$1');
  const bgmMatch = /^(https:\/\/lain\.bgm\.tv)(?:\/r\/\d+)?\/pic\/cover\/[lcmsg]\/(.+)$/i.exec(httpsUrl);
  if (bgmMatch) {
    return `${bgmMatch[1]}/r/800/pic/cover/l/${bgmMatch[2]}`;
  }
  return httpsUrl;
}

function normalizeCoverUrl(images = {}) {
  const raw = images?.large || images?.medium || images?.common || images?.grid || images?.small || '';
  if (!raw) return '';
  if (raw.startsWith('/demo-upstream/')) return raw;
  const upgraded = upgradeBangumiCoverUrl(raw);
  return `/api/proxy/image?url=${encodeURIComponent(upgraded)}`;
}

function normalizeSubjectCard(raw) {
  const coverUrl = raw.posterSlug ? `/demo-upstream/posters/${raw.posterSlug}.svg` : normalizeCoverUrl(raw.images);
  const col = raw.collection && typeof raw.collection === 'object' ? raw.collection : null;
  const doingCount = Number(col?.doing ?? raw.doing_count ?? 0);
  const collectionTotal = col
    ? Number(col.wish || 0) +
      Number(col.collect || 0) +
      Number(col.doing || 0) +
      Number(col.on_hold || 0) +
      Number(col.dropped || 0)
    : Number(raw.collection_total ?? doingCount);
  const ratingTotal = Number(raw.rating?.total ?? raw.rating_total ?? 0);

  return {
    id: String(raw.id),
    title: raw.name || '',
    titleCn: raw.name_cn || raw.name || '',
    cover: coverUrl,
    coverLarge: coverUrl,
    rawCover: upgradeBangumiCoverUrl(raw.images?.large || raw.images?.medium || raw.images?.common || ''),
    score: Number(raw.rating?.score ?? raw.score ?? 0),
    rank: raw.rating?.rank ?? raw.rank ?? null,
    ratingTotal,
    doingCount,
    collectionTotal,
    airDate: raw.air_date || raw.date || '',
    totalEpisodes: Number(raw.total_episodes || raw.eps || raw.eps_count || 0),
    summary: raw.summary || '',
    platform: raw.platform || 'TV',
    tags: Array.isArray(raw.tags)
      ? raw.tags.slice(0, 8).map((t) => (typeof t === 'string' ? t : t.name)).filter(Boolean)
      : [],
  };
}

export function computeCurrentAnimeSeason(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const year = d.getFullYear();
  const month = d.getMonth() + 1; // 1..12
  if (month <= 3) {
    return {
      year,
      season: 'winter',
      label: `${year} 年 1 月冬番`,
      airDate: [`>=${year - 1}-12-20`, `<${year}-04-01`],
    };
  }
  if (month <= 6) {
    return {
      year,
      season: 'spring',
      label: `${year} 年 4 月春番`,
      airDate: [`>=${year}-03-20`, `<${year}-07-01`],
    };
  }
  if (month <= 9) {
    return {
      year,
      season: 'summer',
      label: `${year} 年 7 月夏番`,
      airDate: [`>=${year}-06-20`, `<${year}-10-01`],
    };
  }
  return {
    year,
    season: 'fall',
    label: `${year} 年 10 月秋番`,
    airDate: [`>=${year}-09-20`, `<${year + 1}-01-01`],
  };
}

export function buildDiscoverRequest({
  preset = 'season',
  sort = '',
  year = '',
  season = '',
  tag = '',
  now = new Date(),
} = {}) {
  const validPresets = new Set(['season', 'top', 'hot', 'movie', 'custom']);
  const effectivePreset = validPresets.has(String(preset || '').toLowerCase())
    ? String(preset).toLowerCase()
    : 'season';

  const validSorts = new Set(['heat', 'rank', 'score']);
  const defaultSort = effectivePreset === 'top' || effectivePreset === 'movie' ? 'rank' : 'heat';
  const effectiveSort = validSorts.has(String(sort || '').toLowerCase())
    ? String(sort).toLowerCase()
    : defaultSort;

  const cleanYear = String(year || '').trim();
  const cleanSeason = String(season || '').trim().toLowerCase();
  const cleanTag = String(tag || '').trim();
  const currentSeason = computeCurrentAnimeSeason(now);

  const filter = { type: [2] };
  let airDate = [];
  let seasonLabel = currentSeason.label;

  if (/^\d{4}$/.test(cleanYear)) {
    const y = Number(cleanYear);
    if (cleanSeason === 'winter') {
      airDate = [`>=${y}-01-01`, `<${y}-04-01`];
      seasonLabel = `${y} 年 1 月冬番`;
    } else if (cleanSeason === 'spring') {
      airDate = [`>=${y}-04-01`, `<${y}-07-01`];
      seasonLabel = `${y} 年 4 月春番`;
    } else if (cleanSeason === 'summer') {
      airDate = [`>=${y}-07-01`, `<${y}-10-01`];
      seasonLabel = `${y} 年 7 月夏番`;
    } else if (cleanSeason === 'fall') {
      airDate = [`>=${y}-10-01`, `<${y + 1}-01-01`];
      seasonLabel = `${y} 年 10 月秋番`;
    } else {
      airDate = [`>=${y}-01-01`, `<${y + 1}-01-01`];
      seasonLabel = `${y} 年番剧`;
    }
  } else if (cleanYear === '2010s') {
    airDate = ['>=2010-01-01', '<2020-01-01'];
    seasonLabel = '2010 年代番剧';
  } else if (cleanYear === 'classic') {
    airDate = ['<2010-01-01'];
    seasonLabel = '2010 以前经典';
  } else if (effectivePreset === 'season') {
    airDate = currentSeason.airDate;
    seasonLabel = currentSeason.label;
  } else if (effectivePreset === 'top') {
    seasonLabel = '历代高分榜';
  } else if (effectivePreset === 'hot') {
    seasonLabel = '全站人气榜';
  } else if (effectivePreset === 'movie') {
    seasonLabel = '剧场版精选';
  } else {
    seasonLabel = '番剧发现';
  }

  if (airDate.length > 0) {
    filter.air_date = airDate;
  }

  const tags = [];
  if (effectivePreset === 'movie') tags.push('剧场版');
  if (cleanTag && !tags.includes(cleanTag)) tags.push(cleanTag);
  if (tags.length > 0) {
    filter.tag = tags;
  }

  if (effectiveSort === 'rank' && effectivePreset !== 'season') {
    filter.rank = ['>=1'];
  }

  return {
    preset: effectivePreset,
    sort: effectiveSort,
    seasonLabel,
    body: {
      keyword: '',
      sort: effectiveSort,
      filter,
    },
  };
}

function flattenInfobox(infobox = []) {
  if (!Array.isArray(infobox)) return [];
  return infobox.slice(0, 12).map((item) => {
    let val = '';
    if (typeof item.value === 'string') {
      val = item.value;
    } else if (Array.isArray(item.value)) {
      val = item.value.map((v) => v?.v || v).filter(Boolean).join(' / ');
    }
    return { key: item.key || '', value: val };
  }).filter((x) => x.key && x.value);
}

export function createBangumiService(config, store) {
  const inflight = new Map();
  const STALE_GRACE_MS = 24 * 60 * 60 * 1000; // serve stale up to 24h while revalidating in background

  function dedupe(key, fn) {
    if (inflight.has(key)) return inflight.get(key);
    const p = Promise.resolve()
      .then(fn)
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, p);
    return p;
  }

  function getHeaders() {
    const settings = store.getSettings();
    const token = settings.bangumiToken || config.envBangumiToken;
    const headers = {
      'User-Agent': config.bangumiUserAgent,
      Accept: 'application/json',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  function buildOfflineCalendar() {
    const days = WEEKDAYS.map((wd) => ({
      weekday: wd,
      items: OFFLINE_CATALOG.filter((item) => item.weekday === wd.id).map(normalizeSubjectCard),
    }));
    // Populate Wednesday (id 3) so no weekday looks empty in offline demo mode
    const wed = days.find((d) => d.weekday.id === 3);
    if (wed && wed.items.length === 0) {
      wed.items = [OFFLINE_CATALOG[0], OFFLINE_CATALOG[4]].map(normalizeSubjectCard);
    }
    return {
      source: 'offline-demo',
      offline: true,
      days,
    };
  }

  async function fetchFreshCalendar(cacheKey) {
    const resp = await fetchWithTimeout(`${config.bangumiBaseUrl}/calendar`, {
      headers: getHeaders(),
    }, 9000);
    if (!resp.ok) throw new Error(`Bangumi HTTP ${resp.status}`);
    const rawDays = await resp.json();
    const days = (Array.isArray(rawDays) ? rawDays : []).map((day) => ({
      weekday: day.weekday,
      items: (day.items || []).map(normalizeSubjectCard),
    }));
    const result = { source: 'bangumi', offline: false, days };
    store.setCache(cacheKey, result, 2 * 60 * 60 * 1000);
    return result;
  }

  async function getCalendar(forceRefresh = false) {
    const cacheKey = 'bgm:calendar:v3';
    if (!forceRefresh) {
      const entry = typeof store.getCacheEntry === 'function'
        ? store.getCacheEntry(cacheKey, { allowExpired: true })
        : (() => {
            const p = store.getCache(cacheKey);
            return p ? { payload: p, expired: false, updatedAt: Date.now() } : null;
          })();
      if (entry && !entry.expired) return entry.payload;
      if (entry && entry.expired && Date.now() - Number(entry.updatedAt || 0) <= STALE_GRACE_MS) {
        dedupe(cacheKey, () => fetchFreshCalendar(cacheKey)).catch(() => {});
        return entry.payload;
      }
    }

    try {
      return await dedupe(cacheKey, () => fetchFreshCalendar(cacheKey));
    } catch (err) {
      return {
        ...buildOfflineCalendar(),
        error: err.message,
      };
    }
  }

  async function searchSubjects(keyword, { sort = 'match', limit = 24, offset = 0 } = {}) {
    const q = String(keyword || '').trim();
    if (!q) return { source: 'bangumi', offline: false, total: 0, items: [] };

    const cacheKey = `bgm:search:v2:${sort}:${limit}:${offset}:${q.toLowerCase()}`;
    const cached = store.getCache(cacheKey);
    if (cached) return cached;

    try {
      return await dedupe(cacheKey, async () => {
        const resp = await fetchWithTimeout(
          `${config.bangumiBaseUrl}/v0/search/subjects?limit=${limit}&offset=${offset}`,
          {
            method: 'POST',
            headers: {
              ...getHeaders(),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              keyword: q,
              sort,
              filter: { type: [2] },
            }),
          },
          10000
        );

        if (!resp.ok) {
          // Fallback to legacy search endpoint
          const legacyResp = await fetchWithTimeout(
            `${config.bangumiBaseUrl}/search/subject/${encodeURIComponent(q)}?type=2&responseGroup=large&max_results=${limit}&start=${offset}`,
            { headers: getHeaders() },
            10000
          );
          if (!legacyResp.ok) throw new Error(`Bangumi search HTTP ${resp.status}`);
          const legacyData = /** @type {any} */ (await legacyResp.json());
          const items = (legacyData.list || []).map(normalizeSubjectCard);
          const result = { source: 'bangumi', offline: false, total: legacyData.results || items.length, items };
          store.setCache(cacheKey, result, 15 * 60 * 1000);
          return result;
        }

        const data = /** @type {any} */ (await resp.json());
        const items = (data.data || []).map(normalizeSubjectCard);
        const result = { source: 'bangumi', offline: false, total: data.total || items.length, items };
        store.setCache(cacheKey, result, 15 * 60 * 1000);
        return result;
      });
    } catch (err) {
      const lower = q.toLowerCase();
      const matched = OFFLINE_CATALOG.filter(
        (item) =>
          item.name.toLowerCase().includes(lower) ||
          item.name_cn.toLowerCase().includes(lower) ||
          item.tags.some((t) => t.toLowerCase().includes(lower))
      );
      return {
        source: 'offline-demo',
        offline: true,
        error: err.message,
        total: matched.length,
        items: matched.map(normalizeSubjectCard),
      };
    }
  }

  function persistSubjectMeta(detail) {
    if (!detail || !detail.id || typeof store.upsertSubjectMeta !== 'function') return;
    try {
      store.upsertSubjectMeta({
        anime_id: detail.id,
        title: detail.title || '',
        title_cn: detail.titleCn || detail.title || '',
        cover: detail.cover || '',
        score: Number(detail.score || 0),
        total_eps: Number(detail.totalEpisodes || 0),
        air_date: detail.airDate || '',
        tags: Array.isArray(detail.tags) ? detail.tags : [],
        studios: extractStudiosFromInfobox(detail.infobox || []),
      });
    } catch {
      // ignore non-fatal metadata persistence errors
    }
  }

  async function fetchFreshSubjectDetail(id, cacheKey) {
    const [subResp, epResp] = await Promise.all([
      fetchWithTimeout(`${config.bangumiBaseUrl}/v0/subjects/${encodeURIComponent(id)}`, {
        headers: getHeaders(),
      }, 10000),
      fetchWithTimeout(
        `${config.bangumiBaseUrl}/v0/episodes?subject_id=${encodeURIComponent(id)}&limit=100&offset=0`,
        { headers: getHeaders() },
        10000
      ),
    ]);

    if (!subResp.ok) throw new Error(`Bangumi subject HTTP ${subResp.status}`);
    const rawSub = /** @type {any} */ (await subResp.json());
    const rawEps = /** @type {any} */ (epResp.ok ? await epResp.json() : { data: [] });

    const base = normalizeSubjectCard(rawSub);
    const episodes = (rawEps.data || []).map((ep) => ({
      id: ep.id,
      sort: Number(ep.sort || ep.ep || 0),
      ep: ep.ep ?? ep.sort,
      type: ep.type ?? 0, // 0 = Main, 1 = SP, 2 = OP, 3 = ED
      name: ep.name || '',
      nameCn: ep.name_cn || '',
      airdate: ep.airdate || '',
      duration: ep.duration || '',
      desc: ep.desc || '',
    }));

    const detail = {
      ...base,
      source: 'bangumi',
      offline: false,
      bgmUrl: `https://bgm.tv/subject/${id}`,
      infobox: flattenInfobox(rawSub.infobox),
      episodes,
    };
    store.setCache(cacheKey, detail, 3 * 60 * 60 * 1000);
    persistSubjectMeta(detail);
    return detail;
  }

  async function getSubjectDetail(subjectId) {
    const id = String(subjectId).trim();
    const cacheKey = `bgm:subject:v2:${id}`;
    const entry = typeof store.getCacheEntry === 'function'
      ? store.getCacheEntry(cacheKey, { allowExpired: true })
      : (() => {
          const p = store.getCache(cacheKey);
          return p ? { payload: p, expired: false, updatedAt: Date.now() } : null;
        })();
    if (entry && !entry.expired) {
      if (typeof store.getSubjectMeta === 'function' && !store.getSubjectMeta(id)) {
        persistSubjectMeta(entry.payload);
      }
      return entry.payload;
    }
    if (entry && entry.expired && Date.now() - Number(entry.updatedAt || 0) <= STALE_GRACE_MS) {
      if (typeof store.getSubjectMeta === 'function' && !store.getSubjectMeta(id)) {
        persistSubjectMeta(entry.payload);
      }
      dedupe(cacheKey, () => fetchFreshSubjectDetail(id, cacheKey)).catch(() => {});
      return entry.payload;
    }

    try {
      return await dedupe(cacheKey, () => fetchFreshSubjectDetail(id, cacheKey));
    } catch (err) {
      const local = OFFLINE_CATALOG.find((x) => String(x.id) === id);
      if (local) {
        const offlineDetail = {
          ...normalizeSubjectCard(local),
          source: 'offline-demo',
          offline: true,
          error: err.message,
          bgmUrl: `https://bgm.tv/subject/${id}`,
          infobox: local.infobox,
          episodes: local.episodes.map((ep, idx) => ({
            id: local.id * 100 + idx + 1,
            sort: ep.sort,
            ep: ep.sort,
            type: 0,
            name: ep.name,
            nameCn: ep.name_cn,
            airdate: ep.airdate,
            duration: ep.duration,
            desc: '',
          })),
        };
        persistSubjectMeta(offlineDetail);
        return offlineDetail;
      }
      throw new Error(`无法获取番剧详情 (${err.message})`);
    }
  }

  async function testConnection() {
    const start = Date.now();
    try {
      const resp = await fetchWithTimeout(`${config.bangumiBaseUrl}/calendar`, {
        method: 'GET',
        headers: getHeaders(),
      }, 6000);
      return {
        ok: resp.ok,
        status: resp.status,
        latencyMs: Date.now() - start,
        message: resp.ok ? 'Bangumi API 连接正常' : `HTTP ${resp.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        latencyMs: Date.now() - start,
        message: err.message,
      };
    }
  }

  async function fetchFreshDiscover(reqSpec, limit, offset, cacheKey) {
    const resp = await fetchWithTimeout(
      `${config.bangumiBaseUrl}/v0/search/subjects?limit=${limit}&offset=${offset}`,
      {
        method: 'POST',
        headers: {
          ...getHeaders(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(reqSpec.body),
      },
      10000
    );
    if (!resp.ok) throw new Error(`Bangumi discover HTTP ${resp.status}`);
    const data = /** @type {any} */ (await resp.json());
    const items = (data.data || []).map(normalizeSubjectCard);
    const result = {
      source: 'bangumi',
      offline: false,
      preset: reqSpec.preset,
      sort: reqSpec.sort,
      seasonLabel: reqSpec.seasonLabel,
      total: Number(data.total || items.length),
      offset,
      limit,
      items,
    };
    store.setCache(cacheKey, result, 30 * 60 * 1000);
    return result;
  }

  async function discoverSubjects({
    preset = 'season',
    sort = '',
    year = '',
    season = '',
    tag = '',
    limit = 24,
    offset = 0,
  } = {}) {
    const reqSpec = buildDiscoverRequest({ preset, sort, year, season, tag });
    const safeLimit = Math.min(50, Math.max(1, Number(limit || 24)));
    const safeOffset = Math.max(0, Number(offset || 0));
    const cacheKey = `bgm:discover:v1:${reqSpec.preset}:${reqSpec.sort}:${String(year || '')}:${String(season || '')}:${String(tag || '')}:${safeLimit}:${safeOffset}`;

    const entry = typeof store.getCacheEntry === 'function'
      ? store.getCacheEntry(cacheKey, { allowExpired: true })
      : (() => {
          const p = store.getCache(cacheKey);
          return p ? { payload: p, expired: false, updatedAt: Date.now() } : null;
        })();
    if (entry && !entry.expired) return entry.payload;
    if (entry && entry.expired && Date.now() - Number(entry.updatedAt || 0) <= STALE_GRACE_MS) {
      dedupe(cacheKey, () => fetchFreshDiscover(reqSpec, safeLimit, safeOffset, cacheKey)).catch(() => {});
      return entry.payload;
    }

    try {
      return await dedupe(cacheKey, () => fetchFreshDiscover(reqSpec, safeLimit, safeOffset, cacheKey));
    } catch (err) {
      const cleanYear = String(year || '').trim();
      const cleanTag = String(tag || '').trim();
      let pool = [...OFFLINE_CATALOG];
      if (/^\d{4}$/.test(cleanYear)) {
        pool = pool.filter((x) => String(x.date || '').startsWith(cleanYear));
      } else if (cleanYear === '2010s') {
        pool = pool.filter((x) => {
          const y = Number(String(x.date || '').slice(0, 4));
          return y >= 2010 && y < 2020;
        });
      } else if (cleanYear === 'classic') {
        pool = pool.filter((x) => Number(String(x.date || '').slice(0, 4)) < 2010);
      }
      if (cleanTag) {
        pool = pool.filter((x) => (x.tags || []).some((t) => t.includes(cleanTag)));
      }
      if (pool.length === 0 && reqSpec.preset === 'season') {
        pool = [...OFFLINE_CATALOG];
      }
      if (reqSpec.sort === 'rank') {
        pool.sort((a, b) => (a.rank || 99999) - (b.rank || 99999));
      } else if (reqSpec.sort === 'score') {
        pool.sort((a, b) => (b.score || 0) - (a.score || 0));
      } else {
        pool.sort((a, b) => (b.doing_count || 0) - (a.doing_count || 0));
      }
      const sliced = pool.slice(safeOffset, safeOffset + safeLimit).map(normalizeSubjectCard);
      return {
        source: 'offline-demo',
        offline: true,
        error: err.message,
        preset: reqSpec.preset,
        sort: reqSpec.sort,
        seasonLabel: reqSpec.seasonLabel,
        total: pool.length,
        offset: safeOffset,
        limit: safeLimit,
        items: sliced,
      };
    }
  }

  return {
    getCalendar,
    searchSubjects,
    discoverSubjects,
    getSubjectDetail,
    testConnection,
  };
}
