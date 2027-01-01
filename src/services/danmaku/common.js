import { extractEpisodeNumber } from '../../utils/text.js';

export function intColorToHex(num) {
  const n = Number(num);
  if (!Number.isFinite(n) || n < 0) return '#ffffff';
  return `#${(n & 0xffffff).toString(16).padStart(6, '0')}`;
}

/**
 * Converts a signed 32-bit ARGB integer (used by Animeko, e.g. -1 = white, -65536 = red)
 * into a lowercase #rrggbb hex color string.
 */
export function argbIntToHex(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '#ffffff';
  return `#${((Math.trunc(n) >>> 0) & 0xffffff).toString(16).padStart(6, '0')}`;
}

export function normalizeHexColor(raw, fallback = '#ffffff') {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'number') return argbIntToHex(raw);
  const s = String(raw).trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^[0-9a-f]{6}$/i.test(s)) return `#${s.toLowerCase()}`;
  if (/^#[0-9a-f]{8}$/i.test(s)) return `#${s.slice(3).toLowerCase()}`;
  if (/^0x[0-9a-f]+$/i.test(s)) return argbIntToHex(parseInt(s, 16));
  if (/^-?\d+$/.test(s)) return argbIntToHex(Number(s));
  return fallback;
}

export function decodeXmlEntities(str = '') {
  return String(str || '').replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (full, ent) => {
    const low = ent.toLowerCase();
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'amp') return '&';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    return full;
  });
}

export function stripHtmlTags(str = '') {
  return String(str || '').replace(/<[^>]+>/g, '').trim();
}

export async function mapWithConcurrency(items = [], concurrency = 6, workerFn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, list.length));
  const results = new Array(list.length);
  let cursor = 0;
  async function runWorker() {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await workerFn(list[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export function mapDanmakuMode(modeCode) {
  const code = Number(modeCode);
  if (code === 4) return 'bottom';
  if (code === 5) return 'top';
  return 'scroll';
}

export function readPbVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length && shift <= 63n) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos };
    }
    shift += 7n;
  }
  return { value: result, next: buf.length };
}

export function skipPbField(buf, pos, wireType) {
  if (wireType === 0) {
    return readPbVarint(buf, pos).next;
  }
  if (wireType === 1) {
    return Math.min(buf.length, pos + 8);
  }
  if (wireType === 2) {
    const len = readPbVarint(buf, pos);
    return Math.min(buf.length, len.next + Number(len.value));
  }
  if (wireType === 5) {
    return Math.min(buf.length, pos + 4);
  }
  return buf.length;
}

/**
 * Classifies aggregated comment userId tags into source platforms:
 * "[BiliBili]123" -> 'bilibili', "[Animeko]1" -> 'animeko',
 * "[QQ]99" / "[Tencent]" -> 'tencent', "[iQIYI]" / "[爱奇艺]" -> 'iqiyi',
 * "[Gamer]abc" -> 'gamer', plain / "[DanDanPlay]" -> 'dandan', others ("[AcFun]", "[5dm]") -> 'other'.
 */
export function detectOriginPlatform(userId = '') {
  const raw = String(userId || '').trim();
  if (/^\[bili/i.test(raw)) return 'bilibili';
  if (/^\[animeko\]/i.test(raw)) return 'animeko';
  if (/^\[(qq|tencent|腾讯)\]/i.test(raw)) return 'tencent';
  if (/^\[(iqiyi|爱奇艺)\]/i.test(raw)) return 'iqiyi';
  if (/^\[gamer\]/i.test(raw) || /^\[bahamut\]/i.test(raw)) return 'gamer';
  if (!raw || /^\d+$/.test(raw) || /^\[dandan/i.test(raw)) return 'dandan';
  if (/^\[[^\]]+\]/.test(raw)) return 'other';
  return 'dandan';
}

/**
 * Kazumi / pakku-style duplicate danmaku merger:
 * collapses normalized duplicate texts appearing within windowSec into a single comment with count >= 2.
 */
export function mergeDuplicateDanmaku(comments = [], windowSec = 15) {
  if (!Array.isArray(comments) || comments.length <= 1) return comments || [];
  const win = Math.max(1, Number(windowSec) || 15);
  const sorted = [...comments].sort((a, b) => a.time - b.time);
  const lastByKey = new Map();
  const out = [];

  for (const c of sorted) {
    const normKey = String(c.text || '')
      .toLowerCase()
      .replace(/[\s!！?？~～.。,，、·]+/g, '')
      .replace(/(.)\1{2,}/g, '$1$1');
    if (!normKey) continue;
    const prev = lastByKey.get(normKey);
    if (prev && c.time - prev.time <= win) {
      prev.count = (prev.count || 1) + 1;
    } else {
      const cloned = { ...c, count: c.count || 1 };
      lastByKey.set(normKey, cloned);
      out.push(cloned);
    }
  }
  return out;
}

/**
 * O(N) ReDoS guard for user-entered danmaku shield regexes:
 * rejects empty / overly long patterns, backreferences, excessive quantifiers,
 * and nested quantifiers on parenthesized groups (e.g. `(a+)+`, `(\w*)*`, `(.+){2,}`).
 */
export function isSafeShieldRegex(pattern = '') {
  const src = String(pattern || '');
  if (!src || src.length > 128) return false;
  if (/\\[1-9]/.test(src)) return false;

  let inCharClass = false;
  const groupHasQuantifier = [];
  let totalQuantifiers = 0;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      groupHasQuantifier.push(false);
      continue;
    }
    if (ch === ')') {
      const innerHadQuant = groupHasQuantifier.pop() || false;
      const next = src[i + 1];
      const groupQuantified = next === '+' || next === '*' || next === '{';
      if (innerHadQuant && groupQuantified) return false;
      if ((innerHadQuant || groupQuantified) && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '{') {
      totalQuantifiers++;
      if (totalQuantifiers > 10) return false;
      if (groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
    }
  }
  return true;
}

/**
 * Compiles keyword / /regex/ shield rules and filters comments by originPlatform + shield list.
 */
export function filterDanmakuComments(
  comments = [],
  {
    sourceBilibili = true,
    sourceAnimeko = true,
    sourceTencent = true,
    sourceIqiyi = true,
    sourceGamer = true,
    sourceDandan = true,
    sourceOther = true,
    shieldRules = [],
  } = {}
) {
  const matchers = [];
  for (const raw of shieldRules || []) {
    const rule = String(raw || '').trim();
    if (!rule) continue;
    if (rule.length >= 2 && rule.startsWith('/') && rule.lastIndexOf('/') > 0) {
      const lastSlash = rule.lastIndexOf('/');
      const pattern = rule.slice(1, lastSlash);
      const flags = rule.slice(lastSlash + 1).replace(/[^gimsuy]/g, '') || 'i';
      if (isSafeShieldRegex(pattern)) {
        try {
          const re = new RegExp(pattern, flags);
          matchers.push((text) => re.test(text));
          continue;
        } catch {
          // invalid regex falls back to literal substring match
        }
      }
    }
    const lower = rule.toLowerCase();
    matchers.push((text) => text.toLowerCase().includes(lower));
  }

  let shieldedCount = 0;
  let sourceHiddenCount = 0;
  const kept = [];

  for (const c of comments || []) {
    const plat =
      c.originPlatform ||
      (['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer'].includes(c.source)
        ? c.source
        : c.source === 'dandanplay'
          ? 'dandan'
          : 'other');
    if (
      (plat === 'bilibili' && !sourceBilibili) ||
      (plat === 'animeko' && !sourceAnimeko) ||
      (plat === 'tencent' && !sourceTencent) ||
      (plat === 'iqiyi' && !sourceIqiyi) ||
      (plat === 'gamer' && !sourceGamer) ||
      (plat === 'dandan' && !sourceDandan) ||
      (plat === 'other' && !sourceOther)
    ) {
      sourceHiddenCount++;
      continue;
    }
    const txt = String(c.text || '');
    if (matchers.length > 0 && matchers.some((fn) => fn(txt))) {
      shieldedCount++;
      continue;
    }
    kept.push(c);
  }

  return { comments: kept, shieldedCount, sourceHiddenCount };
}

// Space-separated Simplified->Traditional character pairs for common anime titles (Bahamut search)
const ANIME_S2T_ENTRIES = (
  '莲蓮 灭滅 进進 击擊 战戰 龙龍 剑劍 转轉 异異 恋戀 樱櫻 蓝藍 档檔 圣聖 骑騎 猎獵 银銀 术術 师師 团團 ' +
  '药藥 馆館 语語 录錄 记記 传傳 说說 梦夢 响響 声聲 绘繪 线線 终終 极極 绝絕 对對 无無 双雙 铁鐵 钢鋼 ' +
  '炼煉 侦偵 间間 谍諜 过過 学學 园園 爱愛 独獨 苍蒼 红紅 绿綠 辉輝 闪閃 铃鈴 兰蘭 剧劇 场場 编編 续續 ' +
  '话話 纪紀 国國 动動 画畫 风風 云雲 电電 车車 门門 马馬 鸟鳥 鱼魚 凤鳳 恶惡 灵靈 机機 枪槍 炮砲 舰艦 ' +
  '队隊 军軍 长長 将將 帅帥 后後 宫宮 边邊 东東 亚亞 欧歐 陆陸 岛島 湾灣 雾霧 鸣鳴 杀殺 复復 归歸 来來 ' +
  '见見 闻聞 听聽 视視 觉覺 时時 历歷 书書 页頁 张張 纸紙 笔筆 图圖 鉴鑑 宝寶 库庫 屿嶼 际際 飞飛 织織 ' +
  '装裝 饰飾 发髮 丝絲 泪淚 脸臉 颊頰 齿齒 脚腳 昼晝 晓曉 岁歲 华華 节節 庆慶 礼禮 仪儀 谣謠 调調 乐樂 ' +
  '词詞 灯燈 冻凍 温溫 热熱 欢歡 伤傷 恼惱 叹嘆 约約 羁羈 绊絆 缘緣 运運 轮輪 回迴 恒恆 间間 迹跡 现現 ' +
  '实實 虚虛 构構 谎謊 伪偽 镜鏡 谜謎 题題 证證 据據 审審 罚罰 赎贖 护護 卫衛 执執 仆僕 从從 贵貴 领領 ' +
  '庄莊 镇鎮 桥橋 楼樓 阁閣 树樹 峡峽 遗遺 废廢 堂堂 会會 医醫 课課 竞競 赛賽 军軍 胜勝 败敗 挑挑 决決 ' +
  '斗鬥 负負 脉脈 骼骼 体體 识識 忆憶 苏蘇 旅旅 险險 寻尋 藏藏 财財 币幣 钻鑽 项項 链鏈 权權 铠鎧 头頭 ' +
  '气氣 咏詠 唤喚 兽獸 精精 类類 僵僵 尸屍 佣傭 驯馴 剂劑 艺藝 演演 导導 戏戲 警警 辈輩 染染 侣侶 亲親 ' +
  '敌敵 爷爺 阁閣 狮獅 鹰鷹 鹤鶴 鸦鴉 鸽鴿 蝴蝴 蜂蜂 龟龜 虾蝦 鲸鯨 鲨鯊 鹅鵝 职職 义義 摇搖 滚滾 锯鋸 ' +
  '关關 于于 变變 莱萊 这這 开開 贼賊 监監 狱獄 胆膽 党黨 饭飯 拓拓 叹嘆 让讓 为為 仅僅 众眾 优優 伤傷 ' +
  '伪偽 传傳 伦倫 侠俠 侦偵 侧側 侨僑 俩倆 倾傾 假假 偿償 储儲 儿兒 党黨 兴興 养養 内內 册冊 决決 况況 ' +
  '净淨 冻凍 凉涼 凛凜 几幾 凤鳳 凭憑 击擊 划劃 刘劉 则則 刚剛 创創 删刪 别別 利利 刮刮 制製 刷刷 刺刺 ' +
  '刻刻 剂劑 剑劍 剧劇 劝勸 办辦 务務 动動 励勵 劲勁 劳勞 势勢 勋勳 匀勻 化化 医醫 华華 协協 单單 卖賣 ' +
  '卤鹵 卫衛 却卻 卷捲 厂廠 厅廳 历歷 厉厲 压壓 厌厭 厕廁 厢廂 厦廈 厨廚 县縣 参參 变變 叙敘 叠疊 只隻 ' +
  '叶葉 号號 叹嘆 叽嘰 吓嚇 吕呂 吗嗎 吨噸 听聽 启啟 吴吳 呐吶 员員 呜嗚 咏詠 咙嚨 哑啞 哔嗶 哟喲 唤喚 ' +
  '啸嘯 喷噴 喻喻 嘘噓 嘱囑 器器 噪噪 严嚴 围圍 园園 圆圓 图圖 团團 圣聖 场場 坏壞 块塊 坚堅 坛壇 坝壩 ' +
  '坞塢 坟墳 坠墜 垄壟 垒壘 垦墾 垫墊 报報 执執 扫掃 扬揚 护護 报報 拟擬 拥擁 择擇 挂掛 挡擋 挣掙 挤擠 ' +
  '挥揮 损損 换換 据據 捷捷 掌掌 排排 探探 接接 控控 推推 掩掩 措措 掰掰 掷擲 揉揉 提提 插插 握握 搜搜 ' +
  '搞搞 搬搬 搭搭 携攜 摄攝 摆擺 摇搖 摊攤 摘摘 摩摩 摸摸 撑撐 撒撒 撕撕 撞撞 撤撤 播播 操操 擦擦 攀攀'
).split(/\s+/);

const S2T_MAP = new Map();
for (const pair of ANIME_S2T_ENTRIES) {
  if (pair.length === 2 && pair[0] !== pair[1] && !S2T_MAP.has(pair[0])) {
    S2T_MAP.set(pair[0], pair[1]);
  }
}

export function toTraditionalAnimeText(input = '') {
  let out = '';
  for (const ch of String(input || '')) {
    out += S2T_MAP.get(ch) || ch;
  }
  return out;
}

export function buildDemoDanmaku(animeTitle = '演示番剧', episodeNumber = 1) {
  const label = animeTitle || '演示番剧';
  const ep = Number(episodeNumber) || 1;
  return [
    { id: 'd1', time: 0.4, mode: 'top', color: '#3b9eff', text: `欢迎收看《${label}》第 ${ep} 话 · Animer 弹幕引擎已就绪`, source: 'demo' },
    { id: 'd2', time: 0.9, mode: 'scroll', color: '#ffffff', text: '前排打卡！macOS 本地看番体验真顺滑', source: 'demo' },
    { id: 'd3', time: 1.5, mode: 'scroll', color: '#ffe58f', text: '本地流媒体代理已自动处理 CORS 和防盗链 Referer 403', source: 'demo' },
    { id: 'd4', time: 2.2, mode: 'scroll', color: '#ffffff', text: '按 D 键可以快速开关弹幕，按 ? 查看全部快捷键', source: 'demo' },
    { id: 'd5', time: 3.1, mode: 'scroll', color: '#91d5ff', text: '名场面预警！OP 响起来了', source: 'demo' },
    { id: 'd6', time: 4.0, mode: 'bottom', color: '#ffd666', text: '提示：正式番剧默认大陆优先匹配 B站 → Animeko 公益库 → 腾讯视频 → 爱奇艺（可在设置切换「仅大陆弹幕」）', source: 'demo' },
    { id: 'd7', time: 4.8, mode: 'scroll', color: '#ffffff', text: '2333333 这帧画质好舒服', source: 'demo' },
    { id: 'd8', time: 5.6, mode: 'scroll', color: '#b7eb8f', text: '支持一键换源换线路，切换时自动保留播放进度', source: 'demo' },
    { id: 'd9', time: 6.5, mode: 'scroll', color: '#ffffff', text: '也可以点下方按钮一键拉起本机 IINA 或 mpv 播放～', source: 'demo' },
    { id: 'd10', time: 7.4, mode: 'scroll', color: '#ffd591', text: '空降成功，精准续播到秒', source: 'demo' },
    { id: 'd11', time: 8.6, mode: 'top', color: '#ffffff', text: 'Canvas 60fps Retina 弹幕渲染流畅度测试', source: 'demo' },
    { id: 'd12', time: 9.8, mode: 'scroll', color: '#ffffff', text: '完结撒花（演示流 12 秒）', source: 'demo' },
  ];
}

export function pickEpisodeByNumber(episodes = [], targetEpNum = 1, getTitleFn = (e) => e.title || '') {
  if (!Array.isArray(episodes) || episodes.length === 0) return null;
  const target = Number(targetEpNum) || 1;

  // Filter out trailers / PVs when main episodes exist
  const nonPv = episodes.filter(
    (e) =>
      !/(?:^|\s)(?:pv|cm|预告|預告|花絮|宣传|宣傳)/i.test(getTitleFn(e)) &&
      !(e.badge && /预告|預告|pv/i.test(String(e.badge)))
  );
  const pool = nonPv.length > 0 ? nonPv : episodes;

  // 1. Exact numeric title / number match
  for (let i = 0; i < pool.length; i++) {
    const ep = pool[i];
    const num = ep.number !== undefined ? Number(ep.number) : extractEpisodeNumber(getTitleFn(ep), i + 1);
    if (num === target) return ep;
  }

  // 2. Fallback to 1-based positional index if within bounds
  if (target >= 1 && target <= pool.length) {
    return pool[target - 1];
  }

  return pool[0];
}
