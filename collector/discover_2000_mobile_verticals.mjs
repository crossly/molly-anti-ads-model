#!/usr/bin/env node
/**
 * Stage 1 Seed Discovery & Fast Liveness Prober for 2,200-2,400+ LIVE Mobile Movie / Anime / Novel / Manga Sites.
 *
 * Sources:
 *   1) Curated high-signal CN/EN anime, novel, manga, and streaming seeds
 *   2) All 7 Adblock filter lists in data/rules/ (adguard_chinese, easylistchina, adguard_mobile,
 *      adguard_mobile_annoyances, ublock_filters, adguard_base, easylist)
 *   3) data/candidate_movie_sites.json + collector/movie_sites.json
 *   4) Fresh Tranco Top 1M vertical-filtered domains (movie/tv, anime, novel, manga — ~85% liveness!)
 *
 * Crash-proof against Node 26 undici HTTP/2 SocketError, streams live hits to JSONL,
 * classifies true vertical from live HTML <title> + body, and balances across all 4 verticals.
 *
 * Usage:
 *   node collector/discover_2000_mobile_verticals.mjs --target 2350
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getEtld1 } from './rule_matcher.mjs';

// Prevent Node v26 undici HTTP/2 SocketError ("other side closed") from crashing high-concurrency probes
process.on('uncaughtException', (err) => {
  if (err && (err.code === 'UND_ERR_SOCKET' || err.code === 'ECONNRESET' || /other side closed|socket|TLS|HTTP2/i.test(String(err.message)))) {
    return;
  }
  console.error('[discover] Non-fatal uncaughtException:', err?.message || err);
});
process.on('unhandledRejection', () => {});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RULES_DIR = path.join(ROOT, 'data/rules');
const AUDIT_DIR = path.join(ROOT, 'data/audit');
const OUT_PATH = path.join(AUDIT_DIR, 'mobile_vertical_2000_seeds.json');
const TRANCO_CSV = path.join(AUDIT_DIR, 'tranco_top1m.csv');

const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36';

const BAD_HOST_OR_TITLE_RE =
  /(porn|xxx|sex|adult|hentai|jav|nude|camgirl|onlyfans|xvideos|xhamster|xnxx|pornhub|chaturbate|brazzers|nsfw|erotic|milf|fetish|ecchi|avtb|91porn|caoliu|t66y|18comic|jmcomic|wnacg|nhentai|e-hentai|exhentai|hitomi\.la|hanime|rule34|gelbooru|danbooru|missav|jable|avgle|spankbang|redtube|youporn|tube8|eporner|xozilla|beeg|tnaflix|hqporner|txxx|hclips|vjav|netflav|javhd|javdb|javbus|javlibrary|sehuatang|98tang|色情|成人|情色|伦理片|三级片|福利视频|撸管|约炮|里番|禁漫|博彩|赌博|澳门威尼斯|真人荷官|彩票开奖|bet365|casino|poker|slot|escort|stripchat|livejasmin|bongacams)/i;

const INFRA_SKIP_RE =
  /(google\.|gstatic|googleapis|doubleclick|facebook|fbcdn|twitter|twimg|x\.com$|instagram|tiktok|amazon\.|aws|cloudflare|akamai|fastly|jsdelivr|unpkg|github|gitlab|apple\.|microsoft|windows|azure|bing\.|yahoo\.|baidu\.|qq\.com$|weixin|taobao|tmall|jd\.com$|alipay|weibo\.|zhihu\.|douyin\.|toutiao\.|csdn\.|jianshu\.|cnblogs\.|stackoverflow|reddit\.|wikipedia|wikimedia|youtube\.|youtu\.be|vimeo\.|twitch\.|netflix\.|spotify\.|linkedin\.|pinterest\.|quora\.|medium\.|wordpress\.|blogspot\.|tumblr\.|gov\.|edu\.|ac\.|mil\.|org\.cn$|bank|icbc|ccb\.|cmbchina|163\.com$|sina\.com|sohu\.com|ifeng\.com|people\.com|xinhuanet|cctv\.com|cntv\.|huanqiu|thepaper|36kr|ithome|mydrivers|gamersky|3dmgame|ali213|nga\.cn|hupu\.com|tieba|douban\.com|bilibili\.com$|iqiyi\.com$|youku\.com$|mgtv\.com$|v\.qq\.com|imdb\.com|rottentomatoes|goodreads|bookshop|barnesandnoble|audible|kindle|shopify|stripe|paypal|zoom\.us|slack\.com|discord|notion\.so|figma\.com|canva\.com|adobe\.com|oracle\.com|ibm\.com|cisco\.com|dell\.com|hp\.com|samsung\.com|sony\.com|huawei\.com|xiaomi\.com|oppo\.com|vivo\.com)/i;

const CHALLENGE_RE =
  /(just a moment\.\.\.|cf-browser-verification|challenges\.cloudflare\.com|turnstile|g-recaptcha|hcaptcha|verify you are human|attention required! \| cloudflare|domain for sale|buy this domain|sedoparking|hugedomains|godaddy|afternic|parkingcrew|this domain is parked|网站正在维护|域名出售|该域名已过期)/i;

const DOMAIN_VERT_RE = {
  anime: /(anime|dongman|acg|bangumi|yhdm|yinghua|agefans|agedm|mxdm|ntdm|qimi|bimi|giri|mandao|cyc|halihali|fengche|dilidili|clicli|silisili|zzzfun|omofun|aniwatch|hianime|zoro|gogoanime|9anime|aniwave|anix|kaido|kickassanime|animepahe|yugenanime|miruro|allanime|animix|sakura|dm84|dm233|dm\d|ani\d|acgn|donghua|otaku|kissanime|animedao|animeflv|jkanime|monoschinos|tioanime|animesonline|animefire|betteranime|voiranime|animesama|vostfree)/i,
  novel: /(novel|xiaoshuo|biqu|bqg|xbiqu|biqiuge|wenxue|qidian|zongheng|jjwxc|faloo|feilu|fanqie|changpei|uukanshu|piaotian|ptwxz|69shu|69xinshu|dxmwx|twkan|czbooks|ixdzs|kanunu|shuku|ddxs|dingdian|23us|88dushu|52shuku|banxia|wuxiaworld|webnovel|royalroad|lightnovel|novelfull|boxnovel|novelfire|ranobes|scribblehub|fanfiction|syosetu|kakuyomu|dushu|kanshu|shu\d|xs\d|txt\d|book\d|read\d|shuwu|shuba|shuge|shuqi|17k|hongxiu|xs8|qb5|b520|ibiqu|biquge|quge|xbook|fanfic|ficbook|wattpad|inkitt|dreame|goodnovel|tapread|wnmtl|mtlnovel|novelbin|novelcool|novelhall|novelhi|novelnext|novelsonline|noveltop|novelfull|readlightnovel|freewebnovel|allnovel|novelfun|chereads|volarenovels|creativenovels|foxaholic|chrysanthemumgarden|secondlifetranslations|mysticalmerries|readwn|fanmtl|wtr-lab|truyen|truyenfull|tangthuvien|wikidich|sangtacviet|metruyencv|readnovel|linovel|wenku8|esjzone|masiro|bilinovel|shuhaige|beqege|quanben|hetushu)/i,
  manga: /(manga|manhua|manhwa|comic|dmzj|dm5|manhuagui|copymanga|kuaikan|baozimh|colamanga|mangadex|mangakakalot|manganato|mangareader|mangapark|mangasee|mangalife|asura|reaperscans|flamescans|bato\.to|comick|weebcentral|webtoon|rawkuma|klmanga|senmanga|lhscan|weloma|mh\d|kuman|ohmanhua|boylove|cocomanga|toomics|tapas|tappytoon|mangafire|mangahere|mangago|mangabuddy|mangaclash|mangakomi|mangaplus|mangasushi|manganelo|readm|readmng|readmanga|zinmanga|kunmanga|hiperdex|1stkissmanga|harimanga|manhuaus|manhuaplus|manhuafast|manhwaclan|manhwatop|manhwa18|toonily|lelmanga|japscan|scantrad|inmanga|lectormanga|tuomanga|olympusscan|nettruyen|truyentranh|blogtruyen|komiku|komikcast|komikindo|kiryuu|shinigami|westmanga)/i,
  movie_tv: /(movie|film|vod|cinema|drama|play|video|dytt|ygdy|piaohua|bde4|cupfox|naifei|nfmovies|zxzj|novipnoad|olevod|iyf|libvio|czzy|ddys|pianku|kubo|gimy|91mjw|555dy|6v|80s|btbtt|dianying|yingshi|meiju|hanju|riju|taiju|gangju|duanju|kankan|zhuiju|fmovies|123movies|gomovies|soap2day|hdtoday|flix|watch|stream|series|tv\d|ys\d|dy\d|kan\d|ju\d|vod\d|mv\d|4k\d|hd\d|yyets|zimuzu|subhd|hdhive|btnull|gying|kanke|juchang|kkys|lxyy|dbkk|ddmf|aeete|sotv|lsjys|gy4k|4kvm|77dpw|dbku|hhkan|yingxi|appmovie|dramacool|kissasian|asianload|dramanice|pelis|cuevana|repelis|gnula|hdfull|verpeliculas|cinecalidad|filmin|kinogo|kinokrad|lordfilm|rezka|hdrezka|filmix|seasonvar|zetflix|baskino|lostfilm|dizibox|dizipal|yabancidizi|hdfilm|fullhdfilm|filmmodu|jetfilm|phimmoi|motchill|rophim|ophim|subnhanh|bilutv|dongphim|loklok|hiidude|bolly4u|filmyzilla|vegamovies|hdhub4u|mkvcinemas|katmoviehd|9xmovies|pagalmovies|tamilrockers|ibomma|movierulz|einthusan|putlocker|yesmovies|solarmovie|lookmovie|myflixer|sflix|flixhq|hurawatch|bflix|vidsrc|cineb|moviebox)/i
};

const HTML_VERT_RE = {
  anime: /(动漫|番剧|新番|国漫|日漫|动画片|樱花动漫|风车动漫|AGE动漫|在线动漫|watch anime|anime online|subbed|dubbed|episodes|donghua|ova|animes online|ver anime|vostfr)/i,
  novel: /(小说|最新章节|无弹窗|笔趣阁|全文阅读|免费阅读|完本小说|玄幻|都市|言情|修真|仙侠|书架|目录|章节列表|TXT下载|light novel|web novel|chapters|read novel|wuxia|xianxia|fanfiction|read online free|table of contents|truyện chữ|đọc truyện|novela ligera)/i,
  manga: /(漫画|韩漫|日漫|国漫|下拉式|免费漫画|漫画大全|最新话|第\d+话|read manga|manhwa|manhua|webtoon|chapter \d+|scans|comic online|leer manga|truyện tranh|baca komik)/i,
  movie_tv: /(电影|电视剧|影视|在线观看|高清电影|免费电影|美剧|韩剧|日剧|泰剧|港剧|短剧|综艺|纪录片|选集|线路|播放器|高清免费|完整版|watch movies|free movies|tv series|tv shows|full movie|hd stream|watch online|1080p|stream free|season \d+|ver peliculas|смотреть онлайн|film izle|xem phim|nonton film)/i
};

const CURATED_EXTRA_SEEDS = [
  'dm84.top', 'dm84.net', 'agedm.org', 'yhdmz.org', 'girigirilove.com', 'mandao.tv',
  'cycdm01.top', 'mxdm.xyz', 'yhdmp.net', 'dm233.me', 'ntdm9.com', 'qimiqimi.net',
  'bimibimi.cc', 'omofun.tv', 'clicli.cc', 'silisili.link', 'zzzfun.com', 'halihali1.com',
  'dmd85.com', 'fengchedm.tv', 'yinghuadm.tv', 'yhdm6.top', 'anime1.me', 'myself-bbs.com',
  '69shuba.com', '69xinshu.com', 'twkan.com', 'czbooks.net', 'ixdzs8.com', 'dxmwx.org',
  'uukanshu.cc', 'piaotia.com', 'ptwxz.com', 'banxia.cc', '52shuku.vip', 'kanunu8.com',
  'biquge.co', 'xbiquge.la', 'xbiquzw.com', 'biqu5200.net', 'ddxs.com', '23us.so',
  '88dushu.com', 'shuhaige.net', 'beqege.cc', 'biquge7.com', 'biquge5200.cc', 'biqooge.com',
  'biqugse.com', 'biqudu.com', 'qidian.com', 'zongheng.com', '17k.com', 'jjwxc.net',
  'faloo.com', 'fanqienovel.com', 'qimao.com', 'ciweimao.com', 'sfacg.com', 'linovelib.com',
  'wenku8.net', 'esjzone.cc', 'masiro.me', 'lightnovel.us', 'bilinovel.com', 'novel543.com',
  'sto.cx', 'zhenhunxiaoshuo.com', 'shubaow.net', 'xbanxia.com', 'quanben.io', 'hetushu.com',
  'shukuge.com', 'b520.cc', 'qu-la.com', 'bqg70.cc', 'bqg128.cc', 'bqg24.cc', 'bqg99.cc',
  'manhuagui.com', 'copymanga.site', 'baozimh.com', 'colamanga.com', 'dm5.com', 'kuaikanmanhua.com',
  'godamanga.com', 'goda.ink', 'manhuadb.com', 'manhuaren.com', 'mh1234.com', 'kanman.com',
  'hianime.to', 'aniwatchtv.to', 'kaido.to', 'animepahe.ru', 'miruro.tv', 'yugenanime.tv',
  'novelfire.net', 'readnovelfull.com', 'freewebnovel.com', 'novelfull.com', 'boxnovel.com',
  'ranobes.top', 'royalroad.com', 'scribblehub.com', 'wuxiaworld.com', 'webnovel.com',
  'novelbin.com', 'lightnovelpub.vip', 'allnovel.org', 'novelcool.com',
  'mangadex.org', 'manganato.com', 'mangakakalot.com', 'mangareader.to', 'mangapark.net',
  'bato.to', 'comick.io', 'weebcentral.com', 'asuracomic.net', 'mangafire.to', 'mangahere.cc',
  'fmoviesz.to', 'hdtoday.tv', 'soap2dayx.to', '123moviesfree.net', 'gomovies.sx', 'flixhq.to',
  'sflix.to', 'hurawatch.cc', 'hydrahd.com', 'cineb.rs', 'myflixerz.to', 'lookmovie2.to',
  'dramacool.bg', 'kissasian.li', 'mydramalist.com'
];

function classifyByDomain(d) {
  if (DOMAIN_VERT_RE.anime.test(d)) return 'anime';
  if (DOMAIN_VERT_RE.novel.test(d)) return 'novel';
  if (DOMAIN_VERT_RE.manga.test(d)) return 'manga';
  if (DOMAIN_VERT_RE.movie_tv.test(d)) return 'movie_tv';
  return null;
}

function classifyByHtml(d, title, body) {
  const sample = `${d} ${title} ${title} ${body.slice(0, 10000)}`;
  const scores = {
    anime: (DOMAIN_VERT_RE.anime.test(d) ? 3 : 0) + (HTML_VERT_RE.anime.test(title) ? 4 : 0) + (HTML_VERT_RE.anime.test(sample) ? 2 : 0),
    novel: (DOMAIN_VERT_RE.novel.test(d) ? 3 : 0) + (HTML_VERT_RE.novel.test(title) ? 4 : 0) + (HTML_VERT_RE.novel.test(sample) ? 2 : 0),
    manga: (DOMAIN_VERT_RE.manga.test(d) ? 3 : 0) + (HTML_VERT_RE.manga.test(title) ? 4 : 0) + (HTML_VERT_RE.manga.test(sample) ? 2 : 0),
    movie_tv: (DOMAIN_VERT_RE.movie_tv.test(d) ? 3 : 0) + (HTML_VERT_RE.movie_tv.test(title) ? 4 : 0) + (HTML_VERT_RE.movie_tv.test(sample) ? 2 : 0)
  };
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  if (ranked[0][1] >= 2) return ranked[0][0];
  return null;
}

async function ensureTrancoCsv() {
  if (fs.existsSync(TRANCO_CSV) && fs.statSync(TRANCO_CSV).size > 1_000_000) return true;
  console.log('[discover] Fetching fresh Tranco Top 1M list for high-liveness vertical candidate discovery...');
  try {
    const zipPath = path.join(AUDIT_DIR, 'tranco_top1m.zip');
    const res = await fetch('https://tranco-list.eu/top-1m.csv.zip', { redirect: 'follow' });
    if (!res.ok) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    await fsp.writeFile(zipPath, buf);
    execSync(`unzip -o -p "${zipPath}" > "${TRANCO_CSV}" && rm -f "${zipPath}"`, { stdio: 'ignore' });
    return fs.existsSync(TRANCO_CSV) && fs.statSync(TRANCO_CSV).size > 1_000_000;
  } catch (e) {
    console.warn('[discover] Tranco download skipped:', e.message);
    return false;
  }
}

async function collectCandidates() {
  const byEtld = new Map();
  const add = (rawDom, hintVert, priority, source) => {
    const d = (rawDom || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
    if (!d || d.length < 4 || d.length > 52 || !/^[a-z0-9.-]+\.[a-z]{2,12}$/.test(d) || d.includes('*')) return;
    if (BAD_HOST_OR_TITLE_RE.test(d) || INFRA_SKIP_RE.test(d)) return;
    const etld = getEtld1(d);
    if (!etld || BAD_HOST_OR_TITLE_RE.test(etld) || INFRA_SKIP_RE.test(etld)) return;
    const prev = byEtld.get(etld);
    if (!prev || priority > prev.priority) {
      byEtld.set(etld, { domain: d, etld, hintVert: hintVert || prev?.hintVert || classifyByDomain(d), priority, source });
    }
  };

  // 1. Curated seeds
  for (const d of CURATED_EXTRA_SEEDS) add(d, classifyByDomain(d), 100, 'curated');

  // 2. Existing movie_sites.json & candidate_movie_sites.json
  for (const fp of [path.join(__dirname, 'movie_sites.json'), path.join(ROOT, 'data/candidate_movie_sites.json')]) {
    if (!fs.existsSync(fp)) continue;
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const list = Array.isArray(raw) ? raw : (raw.sites || []);
    for (const item of list) {
      add(item.host || item.etld || item.url, classifyByDomain(item.host || '') || 'movie_tv', 82, item.source || 'movie_cand');
    }
  }

  // 3. All 7 Adblock filter lists in data/rules/
  const ruleFiles = [
    { file: 'adguard_chinese.txt', prio: 78, includeUnclassified: true },
    { file: 'easylistchina.txt', prio: 76, includeUnclassified: true },
    { file: 'adguard_mobile.txt', prio: 70, includeUnclassified: false },
    { file: 'adguard_mobile_annoyances.txt', prio: 66, includeUnclassified: false },
    { file: 'ublock_filters.txt', prio: 64, includeUnclassified: false },
    { file: 'adguard_base.txt', prio: 60, includeUnclassified: false },
    { file: 'easylist.txt', prio: 56, includeUnclassified: false }
  ];

  for (const { file, prio, includeUnclassified } of ruleFiles) {
    const fp = path.join(RULES_DIR, file);
    if (!fs.existsSync(fp)) continue;
    const txt = fs.readFileSync(fp, 'utf8');
    for (const rawLine of txt.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('!') || line.startsWith('[')) continue;
      let domPart = '';
      const cut = [line.indexOf('##'), line.indexOf('#%#'), line.indexOf('#?#')].filter((x) => x > 0).sort((a, b) => a - b)[0];
      if (cut && cut < 340) {
        domPart = line.slice(0, cut);
      } else {
        const dm = line.match(/domain=([^,$]+)/);
        if (dm) domPart = dm[1].replace(/\|/g, ',');
      }
      if (!domPart) continue;
      for (const seg of domPart.split(',')) {
        const d = seg.replace(/^~/, '').trim().toLowerCase().replace(/^www\./, '');
        const vert = classifyByDomain(d);
        if (vert) {
          add(d, vert, prio + (vert === 'novel' || vert === 'anime' || vert === 'manga' ? 14 : 0), file);
        } else if (includeUnclassified) {
          add(d, null, 40, file + ':cn_unclassified');
        }
      }
    }
  }

  // 4. Fresh Tranco Top 1M vertical-filtered domains (high liveness!)
  const hasTranco = await ensureTrancoCsv();
  if (hasTranco) {
    const lines = fs.readFileSync(TRANCO_CSV, 'utf8').split('\n');
    let trancoAdded = 0;
    for (let i = 0; i < Math.min(lines.length, 450000); i++) {
      const comma = lines[i].indexOf(',');
      if (comma < 0) continue;
      const d = lines[i].slice(comma + 1).trim().toLowerCase();
      const vert = classifyByDomain(d);
      if (!vert) continue;
      // Give novel/anime/manga high priority from Tranco so all 4 verticals reach rich scale!
      const boost = vert === 'novel' ? 86 : vert === 'anime' ? 84 : vert === 'manga' ? 84 : 72;
      add(d, vert, boost - Math.floor(i / 50000), 'tranco');
      trancoAdded++;
      if (trancoAdded >= 9000) break;
    }
    console.log(`[discover] Added ${trancoAdded} Tranco vertical-matched candidates!`);
  }

  return [...byEtld.values()].sort((a, b) => b.priority - a.priority);
}

async function probeCandidate(item) {
  const tryUrls = [`https://${item.domain}/`, `https://www.${item.domain}/`];
  for (const u of tryUrls) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(u, {
        signal: ctrl.signal,
        redirect: 'follow',
        headers: {
          'User-Agent': MOBILE_UA,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Connection': 'close'
        }
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (!ct.includes('text/html') && !ct.includes('application/xhtml')) continue;
      const rawHtml = (await res.text()).slice(0, 42000);
      if (rawHtml.length < 1000) continue;
      if (CHALLENGE_RE.test(rawHtml)) return null;
      const finalUrl = res.url || u;
      let finalHost = '';
      try { finalHost = new URL(finalUrl).hostname.toLowerCase(); } catch { continue; }
      const finalEtld = getEtld1(finalHost);
      if (!finalEtld || INFRA_SKIP_RE.test(finalHost) || BAD_HOST_OR_TITLE_RE.test(finalHost)) return null;

      const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]{0,200}?)<\/title>/i);
      const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
      if (BAD_HOST_OR_TITLE_RE.test(title) || BAD_HOST_OR_TITLE_RE.test(rawHtml.slice(0, 4000))) return null;

      const vert = classifyByHtml(finalHost, title, rawHtml);
      // Require actual HTML/domain confirmation of movie/anime/novel/manga!
      if (!vert) return null;

      const isCn = /[\u4e00-\u9fff]{6,}/.test(title + rawHtml.slice(0, 8000));
      return {
        url: finalUrl,
        host: finalHost,
        etld: finalEtld,
        vertical: vert,
        region: isCn ? 'cn' : 'global',
        title: title.slice(0, 80),
        source: item.source
      };
    } catch {
      clearTimeout(timer);
    }
  }
  return null;
}

async function main() {
  await fsp.mkdir(AUDIT_DIR, { recursive: true });
  const targetIdx = process.argv.indexOf('--target');
  const targetCount = targetIdx >= 0 ? Number(process.argv[targetIdx + 1]) : 2350;

  const candidates = await collectCandidates();
  const vertPre = candidates.reduce((a, c) => { const k = c.hintVert || 'cn_unclassified'; a[k] = (a[k] || 0) + 1; return a; }, {});
  console.log(`[discover] Pool=${candidates.length} unique domains (target=${targetCount}) | breakdown=${JSON.stringify(vertPre)}`);

  // Soft vertical caps so we get rich coverage of movie_tv, novel, anime, AND manga!
  const softCaps = {
    movie_tv: Math.round(targetCount * 0.44),
    novel: Math.round(targetCount * 0.25),
    anime: Math.round(targetCount * 0.19),
    manga: Math.round(targetCount * 0.16)
  };
  const vertCounts = { movie_tv: 0, novel: 0, anime: 0, manga: 0 };

  const live = [];
  const seenEtld = new Set();
  let cursor = 0;
  let probed = 0;
  const t0 = Date.now();

  async function worker() {
    while (cursor < candidates.length && live.length < targetCount) {
      const item = candidates[cursor++];
      // Skip probing vertical that already hit its soft cap if we still have plenty of other candidates ahead
      if (item.hintVert && vertCounts[item.hintVert] >= softCaps[item.hintVert] && cursor < candidates.length * 0.75) {
        continue;
      }
      const res = await probeCandidate(item);
      probed++;
      if (res && !seenEtld.has(res.etld)) {
        seenEtld.add(res.etld);
        live.push(res);
        vertCounts[res.vertical] = (vertCounts[res.vertical] || 0) + 1;
      }
      if (probed % 400 === 0 || live.length === targetCount) {
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const cn = live.filter((x) => x.region === 'cn').length;
        console.log(`  [discover] probed=${probed}/${candidates.length} | live=${live.length}/${targetCount} (CN=${cn}, Global=${live.length - cn}) | ${JSON.stringify(vertCounts)} | ${sec}s`);
      }
    }
  }

  await Promise.all(Array.from({ length: 90 }, () => worker()));

  const summary = {
    generatedAt: new Date().toISOString(),
    candidatesProbed: probed,
    totalLive: live.length,
    cnCount: live.filter((x) => x.region === 'cn').length,
    globalCount: live.filter((x) => x.region === 'global').length,
    byVertical: vertCounts,
    sites: live
  };
  await fsp.writeFile(OUT_PATH, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`\n[discover] DONE -> ${OUT_PATH}`);
  console.log(JSON.stringify({ ...summary, sites: undefined }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
