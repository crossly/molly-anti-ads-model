/**
 * Bit-exact shared feature extractor and FNV-1a 32-bit hashing for:
 *   - molly-dom-v1 (48 numeric + 16384 attr buckets + 24576 text buckets)
 *   - molly-net-v1 (32 numeric + 24576 url buckets)
 *
 * 100% deterministic parity with training/features.py. Zero runtime dependencies.
 */

export const NUM_DOM_FEATURES = 56;
export const DOM_ATTR_BUCKETS = 16384;
export const DOM_ATTR_DIM = 48;
export const DOM_TEXT_BUCKETS = 24576;
export const DOM_TEXT_DIM = 48;

export const NUM_NET_FEATURES = 32;
export const NET_URL_BUCKETS = 24576;
export const NET_URL_DIM = 48;

export interface DomObservation {
  viewport?: string;
  vw: number;
  vh: number;
  tag: string;
  id?: string;
  className?: string;
  attrs?: string;
  links?: string;
  imgs?: string;
  text?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  position?: string;
  zIndex?: number;
  opacity?: number;
  hasShadowOrBorder?: number | boolean;
  depth?: number;
  childCount?: number;
  textLen?: number;
  linkCount?: number;
  crossOriginLinks?: number;
  imgCount?: number;
  imgAreaRatio?: number;
  iframeCount?: number;
  crossOriginIframe?: number | boolean;
  hasFullscreenIframe?: number | boolean;
  iframeAllowMedia?: number | boolean;
  iframeMaxW?: number;
  iframeMaxH?: number;
  hasTargetBlank?: number | boolean;
  hasRelSponsored?: number | boolean;
  hasRelNofollow?: number | boolean;
  hasCloseButtonLike?: number | boolean;
  siblingCount?: number;
  siblingDissimilarity?: number;
  hasDataAdAttr?: number | boolean;
  hasCanvasOrVideo?: number | boolean;
}

export interface NetObservation {
  url: string;
  resourceType?: string;
  isThirdParty: number | boolean;
}

const IAB_SIZES: ReadonlyArray<[number, number]> = [
  [300, 250], [320, 50], [320, 100], [728, 90], [160, 600],
  [300, 600], [970, 250], [336, 280], [468, 60], [970, 90],
  [300, 50], [250, 250], [360, 60], [360, 100]
];

const AD_BADGE_TEXT_RE =
  /(?:^|[\s·|•[(（【])(广告|推广|赞助|商业推广|品牌广告|跳过广告|打开\s*app|立即下载|下载\s*app|sponsored|advertisement|promoted|ad\s*choices)(?:$|[\s·|•\])）】])/i;

const SHORT_INDEX_TEXT_RE =
  /^(?:第?\d{1,4}[集话期章回页]?|ep\s?\d{1,4}|s\d+e\d+|hd|bd|4k|1080p|线路\d+|播放\d*|\d{1,4})$/i;

const TRACKING_PARAMS = new Set<string>([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'fbclid', 'gclid', 'dclid', 'msclkid', 'yclid', 'twclid', 'ttclid',
  'clickid', 'click_id', 'adid', 'ad_id', 'adgroup', 'adslot', 'slot',
  'correlator', 'gdfp_req', 'iu', 'sz', 'cust_params', 'prev_iu_szs',
  'imp', 'impression', 'cb', 'ord', 'tid', 'cid', 'uid', 'vid', 'sid',
  'ga', '_ga', 'gid', '_gid', 'dt', 'dl', 'dp', 'ec', 'ea', 'el',
  'beacon', 'track', 'tracker', 'pubid', 'bid', 'bidid', 'ssp', 'dsp',
  'spm', 'scm', 'pvid', 'posid', 'tu', 'di', 'ltu', 'psi'
]);

const AD_SIZE_URL_RE =
  /(?:^|[^0-9])(300x250|728x90|320x50|320x100|160x600|300x600|970x250|336x280|468x60|1x1)(?:$|[^0-9])/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const IPV4_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const LONG_HEX_B64_RE = /[A-Za-z0-9_-]{36,}/;
const PURE_LONG_DIGITS_RE = /^\d{8,}$/;
const HEX_HASH_RE = /^[0-9a-f]{8,}$/;
const HAS_DIGIT_RE = /[0-9]/;
const HAS_HEX_ALPHA_RE = /[a-f]/;
const HAS_ALPHA_RE = /[a-z]/;
const ALNUM_RUN_RE = /[a-z0-9]+/g;
const WORD_SPLIT_RE = /[^a-z0-9\u4e00-\u9fff]+/;
const ASCII_WORD_RE = /[a-z0-9]{2,24}/g;
const CJK_RE = /[\u4e00-\u9fff]/g;

const AD_TOKEN_EXACT = new Set<string>([
  'ad', 'ads', 'adv', 'adserver', 'adservice', 'adsystem', 'adclick', 'adview',
  'adslot', 'adunit', 'adtag', 'adsense', 'adsbygoogle', 'adnxs', 'admob',
  'doubleclick', 'googlesyndication', 'pagead', 'prebid', 'pubads', 'gpt',
  'dfp', 'taboola', 'outbrain', 'criteo', 'mgid', 'revcontent', 'popads',
  'popunder', 'banner', 'banners', 'sponsor', 'sponsored', 'promo', 'promoted',
  'tracker', 'tracking', 'telemetry', 'beacon', 'pixel', 'analytics', 'metrics',
  'collect', 'impression', 'impressions', 'clicktrack', 'retarget', 'rtb',
  'bidder', 'bidswitch', 'ssp', 'dsp', 'cpro', 'pos', 'tanx', 'alimama',
  'eclick', 'union', 'pangle', 'csj', 'gdt', 'miaozhen', 'cnzz', 'hm'
]);

const RESOURCE_TYPES = [
  'script', 'image', 'sub_frame', 'xhr', 'ping', 'stylesheet', 'font', 'media'
] as const;

/** UTF-8 FNV-1a 32-bit hash (zero-dependency, works identically in Browser, Node, and ArkTS). */
export function fnv1a32(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp < 0x80) {
      h = Math.imul(h ^ cp, 16777619) >>> 0;
    } else if (cp < 0x800) {
      h = Math.imul(h ^ (0xc0 | (cp >> 6)), 16777619) >>> 0;
      h = Math.imul(h ^ (0x80 | (cp & 0x3f)), 16777619) >>> 0;
    } else if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(++i);
      cp = 0x10000 + (((cp & 0x3ff) << 10) | (next & 0x3ff));
      h = Math.imul(h ^ (0xf0 | (cp >> 18)), 16777619) >>> 0;
      h = Math.imul(h ^ (0x80 | ((cp >> 12) & 0x3f)), 16777619) >>> 0;
      h = Math.imul(h ^ (0x80 | ((cp >> 6) & 0x3f)), 16777619) >>> 0;
      h = Math.imul(h ^ (0x80 | (cp & 0x3f)), 16777619) >>> 0;
    } else {
      h = Math.imul(h ^ (0xe0 | (cp >> 12)), 16777619) >>> 0;
      h = Math.imul(h ^ (0x80 | ((cp >> 6) & 0x3f)), 16777619) >>> 0;
      h = Math.imul(h ^ (0x80 | (cp & 0x3f)), 16777619) >>> 0;
    }
  }
  return h >>> 0;
}

export function hashBucket(token: string, numBuckets: number): number {
  return fnv1a32(token) % numBuckets;
}

function shannonEntropy(s: string): number {
  if (!s) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  const n = s.length;
  let ent = 0;
  for (const c of counts.values()) {
    const p = c / n;
    ent -= p * Math.log2(p);
  }
  return ent;
}

function digitRatio(s: string): number {
  if (!s) return 0;
  let digits = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 48 && code <= 57) digits++;
  }
  return digits / s.length;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function iabSizeSimilarity(w: number, h: number): number {
  if (w <= 0 || h <= 0) return 0;
  let best = 0;
  for (let i = 0; i < IAB_SIZES.length; i++) {
    const [sw, sh] = IAB_SIZES[i];
    const dw = Math.abs(w - sw) / sw;
    const dh = Math.abs(h - sh) / sh;
    const sim = Math.max(0, 1 - 0.5 * (dw + dh) * 2.5);
    if (sim > best) best = sim;
  }
  return best;
}

function videoAspectSimilarity(w: number, h: number): number {
  if (w < 200 || h < 115) return 0;
  const ar = w / h;
  if (ar < 1.15 || ar > 2.45) return 0;
  const d = Math.min(Math.abs(ar - 1.7778), Math.abs(ar - 1.6), Math.abs(ar - 1.3333));
  return Math.max(0, 1 - d * 2.5);
}

export function extractDomAttrIds(rec: DomObservation, maxIds = 64, numBuckets = DOM_ATTR_BUCKETS): number[] {
  const raw = [
    rec.tag || '',
    rec.id || '',
    rec.className || '',
    rec.attrs || '',
    rec.links || '',
    rec.imgs || ''
  ].join(' ').toLowerCase();

  const seen = new Set<number>();
  const ids: number[] = [];
  const parts = raw.split(WORD_SPLIT_RE);
  for (let p = 0; p < parts.length; p++) {
    const tok = parts[p];
    if (!tok || tok.length < 2) continue;
    const b = hashBucket('w:' + tok.slice(0, 32), numBuckets);
    if (!seen.has(b)) {
      seen.add(b);
      ids.push(b);
      if (ids.length >= maxIds) return ids;
    }
    if (tok.length >= 4 && tok.length <= 24) {
      const limit = Math.min(tok.length - 2, 10);
      for (let i = 0; i < limit; i++) {
        const gb = hashBucket('g:' + tok.slice(i, i + 3), numBuckets);
        if (!seen.has(gb)) {
          seen.add(gb);
          ids.push(gb);
          if (ids.length >= maxIds) return ids;
        }
      }
    }
  }
  return ids;
}

export function extractDomTextIds(text: string, maxIds = 96, numBuckets = DOM_TEXT_BUCKETS): number[] {
  const s = (text || '').slice(0, 260).toLowerCase();
  if (!s) return [];
  const seen = new Set<number>();
  const ids: number[] = [];

  const add = (tok: string): boolean => {
    const b = hashBucket(tok, numBuckets);
    if (!seen.has(b)) {
      seen.add(b);
      ids.push(b);
    }
    return ids.length >= maxIds;
  };

  ASCII_WORD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ASCII_WORD_RE.exec(s)) !== null) {
    const w = m[0];
    if (add('t:' + w)) return ids;
    if (w.length >= 5) {
      const limit = Math.min(w.length - 2, 8);
      for (let i = 0; i < limit; i++) {
        if (add('tg:' + w.slice(i, i + 3))) return ids;
      }
    }
  }

  const cjkChars = s.match(CJK_RE) || [];
  for (let i = 0; i < cjkChars.length; i++) {
    if (add('c:' + cjkChars[i])) return ids;
    if (i + 1 < cjkChars.length) {
      if (add('b:' + cjkChars[i] + cjkChars[i + 1])) return ids;
    }
  }
  return ids;
}

export function extractDomNumeric(rec: DomObservation): Float32Array {
  const vw = Math.max(Number(rec.vw || 1), 1);
  const vh = Math.max(Number(rec.vh || 1), 1);
  const w = Math.max(Number(rec.w || 0), 0);
  const h = Math.max(Number(rec.h || 0), 0);
  const x = Number(rec.x || 0);
  const y = Number(rec.y || 0);
  const pos = (rec.position || 'static').toLowerCase();
  const z = Number(rec.zIndex || 0);
  const tag = (rec.tag || 'div').toLowerCase();
  const idStr = rec.id || '';
  const clsStr = rec.className || '';
  const idCls = (idStr + ' ' + clsStr).trim();
  const idClsCompact = idStr + clsStr;
  const text = rec.text || '';
  const textLen = Math.max(Number(rec.textLen ?? text.length), 0);
  const linkCount = Math.max(Number(rec.linkCount || 0), 0);
  const crossLinks = Math.max(Number(rec.crossOriginLinks || 0), 0);
  const imgCount = Math.max(Number(rec.imgCount || 0), 0);
  const imgAreaRatio = Math.max(Number(rec.imgAreaRatio || 0), 0);
  const iframeCount = Math.max(Number(rec.iframeCount || 0), 0);
  const depth = Math.max(Number(rec.depth || 0), 0);
  const childCount = Math.max(Number(rec.childCount || 0), 0);
  const siblingCount = Math.max(Number(rec.siblingCount || 0), 0);
  const siblingDissim = clamp(Number(rec.siblingDissimilarity || 0), 0, 1);

  const isFixed = pos === 'fixed' ? 1 : 0;
  const isSticky = pos === 'sticky' ? 1 : 0;
  const isAbs = pos === 'absolute' ? 1 : 0;
  const floatingBar = (pos === 'fixed' || pos === 'sticky' || pos === 'absolute') && w >= vw * 0.65 && h <= vh * 0.25 ? 1 : 0;
  const overlayPopup = pos === 'fixed' && z >= 100 && w >= vw * 0.45 && h >= vh * 0.28 ? 1 : 0;
  const badgeHit = AD_BADGE_TEXT_RE.test(text) ? 1 : 0;

  const iframeMaxW = Number(rec.iframeMaxW || (tag === 'iframe' ? w : 0));
  const iframeMaxH = Number(rec.iframeMaxH || (tag === 'iframe' ? h : 0));
  const attrsLower = (rec.attrs || '').toLowerCase();
  const hasFsIframe = (rec.hasFullscreenIframe || attrsLower.includes('allowfullscreen')) ? 1 : 0;
  const iframeAllowMedia = (rec.iframeAllowMedia || attrsLower.includes('encrypted-media') || attrsLower.includes('picture-in-picture')) ? 1 : 0;
  const isPureSoLi = (tag === 'li' && crossLinks === 0 && imgCount === 0 && iframeCount === 0 && isFixed === 0 && isSticky === 0) ? 1 : 0;
  const textStripped = text.trim();
  const isShortIndex = (textStripped.length > 0 && textStripped.length <= 12 && SHORT_INDEX_TEXT_RE.test(textStripped)) ? 1 : 0;
  const isLargeInflowMedia = ((pos === 'static' || pos === 'relative' || pos === 'absolute') && z < 100 && w >= Math.min(vw * 0.68, 300) && h >= 140 && (iframeCount > 0 || Boolean(rec.hasCanvasOrVideo))) ? 1 : 0;

  const out = new Float32Array(NUM_DOM_FEATURES);
  out[0] = Math.log1p(w) / 8;
  out[1] = Math.log1p(h) / 8;
  out[2] = Math.min(w / vw, 2);
  out[3] = Math.min(h / vh, 2);
  out[4] = Math.min((w * h) / (vw * vh), 2);
  out[5] = clamp(Math.log2(Math.max(w, 1) / Math.max(h, 1)), -4, 4) / 4;
  out[6] = clamp(x / vw, -1, 2);
  out[7] = clamp(y / vh, -1, 5);
  out[8] = Math.abs(y) <= 20 ? 1 : 0;
  out[9] = Math.abs(y + h - vh) <= 24 ? 1 : 0;
  out[10] = x <= 16 || Math.abs(x + w - vw) <= 16 ? 1 : 0;
  out[11] = iabSizeSimilarity(w, h);
  out[12] = rec.viewport === 'mobile' ? 1 : 0;
  out[13] = isFixed;
  out[14] = isSticky;
  out[15] = isAbs;
  out[16] = Math.min(Math.log1p(Math.max(z, 0)) / 10, 2);
  out[17] = z >= 999 ? 1 : 0;
  out[18] = floatingBar;
  out[19] = overlayPopup;
  out[20] = clamp(Number(rec.opacity ?? 1), 0, 1);
  out[21] = rec.hasShadowOrBorder ? 1 : 0;
  out[22] = Math.min(depth / 20, 2);
  out[23] = Math.min(Math.log1p(childCount) / 5, 2);
  out[24] = Math.min(Math.log1p(textLen) / 8, 2);
  out[25] = textLen === 0 ? 1 : 0;
  out[26] = textLen > 0 && textLen <= 40 ? 1 : 0;
  out[27] = Math.min(Math.log1p(linkCount) / 4, 2);
  out[28] = Math.min(Math.log1p(crossLinks) / 4, 2);
  out[29] = Math.min(crossLinks / Math.max(linkCount, 1), 1);
  out[30] = Math.min(Math.log1p(imgCount) / 3, 2);
  out[31] = Math.min(imgAreaRatio, 2);
  out[32] = Math.min(Math.log1p(iframeCount) / 2, 2);
  out[33] = rec.crossOriginIframe ? 1 : 0;
  out[34] = rec.hasTargetBlank ? 1 : 0;
  out[35] = rec.hasRelSponsored ? 1 : 0;
  out[36] = rec.hasRelNofollow ? 1 : 0;
  out[37] = rec.hasCloseButtonLike ? 1 : 0;
  out[38] = Math.min(Math.log1p(siblingCount) / 4, 2);
  out[39] = siblingDissim;
  out[40] = rec.hasDataAdAttr ? 1 : 0;
  out[41] = rec.hasCanvasOrVideo ? 1 : 0;
  out[42] = Math.min(shannonEntropy(idCls) / 5, 2);
  out[43] = digitRatio(idClsCompact);
  out[44] = tag === 'iframe' || tag === 'ins' ? 1 : 0;
  out[45] = tag === 'aside' || tag === 'section' ? 1 : 0;
  out[46] = tag === 'article' || tag === 'main' || tag === 'nav' || tag === 'header' || tag === 'footer' || tag === 'form' ? 1 : 0;
  out[47] = badgeHit;
  out[48] = hasFsIframe;
  out[49] = iframeAllowMedia;
  out[50] = Math.min(iframeMaxW / vw, 2);
  out[51] = Math.min(iframeMaxH / vh, 2);
  out[52] = videoAspectSimilarity(iframeMaxW, iframeMaxH);
  out[53] = isPureSoLi;
  out[54] = isShortIndex;
  out[55] = isLargeInflowMedia;
  return out;
}

export function isContentHashToken(tok: string): boolean {
  const n = tok.length;
  if (n < 8) return false;
  if (PURE_LONG_DIGITS_RE.test(tok)) return true;
  if (HEX_HASH_RE.test(tok) && HAS_DIGIT_RE.test(tok) && HAS_HEX_ALPHA_RE.test(tok)) return true;
  if (n >= 16 && digitRatio(tok) >= 0.35 && HAS_ALPHA_RE.test(tok)) return true;
  return false;
}

export function normalizePathHashes(path: string): string {
  return path.replace(ALNUM_RUN_RE, (m) => (isContentHashToken(m) ? 'h' : m));
}

export function normalizeResourceType(rt: string): string {
  const s = (rt || '').toLowerCase();
  if (s === 'script') return 'script';
  if (s === 'image' || s === 'imageset') return 'image';
  if (s === 'sub_frame' || s === 'iframe' || s === 'document' || s === 'frame') return 'sub_frame';
  if (s === 'xhr' || s === 'xmlhttprequest' || s === 'fetch') return 'xhr';
  if (s === 'ping' || s === 'beacon' || s === 'csp_report') return 'ping';
  if (s === 'stylesheet' || s === 'css') return 'stylesheet';
  if (s === 'font') return 'font';
  if (s === 'media' || s === 'video' || s === 'audio') return 'media';
  return 'other';
}

export function extractNetFeatures(obs: NetObservation, numBuckets = NET_URL_BUCKETS): { numeric: Float32Array; urlIds: number[] } {
  const url = obs.url || '';
  let host = '';
  let path = '/';
  let query = '';
  let scheme = '';
  try {
    const u = new URL(url);
    host = (u.hostname || '').toLowerCase();
    path = (u.pathname || '/').toLowerCase();
    query = u.search.startsWith('?') ? u.search.slice(1) : u.search;
    scheme = u.protocol.replace(/:$/, '').toLowerCase();
  } catch {
    host = '';
    path = '/';
  }
  const queryLower = query.toLowerCase();
  const urlLower = url.toLowerCase();

  const rtNorm = normalizeResourceType(obs.resourceType || '');
  const hostParts = host.split('.').filter(Boolean);
  const subdomainCount = Math.max(0, hostParts.length - 2);
  const pathSegs = path.split('/').filter(Boolean);

  const queryKeys: string[] = [];
  if (queryLower) {
    const pairs = queryLower.split('&');
    for (let i = 0; i < pairs.length; i++) {
      if (!pairs[i]) continue;
      const eq = pairs[i].indexOf('=');
      const k = eq >= 0 ? pairs[i].slice(0, eq) : pairs[i];
      if (k) queryKeys.push(k);
    }
  }

  let hasTracking = 0;
  for (let i = 0; i < queryKeys.length; i++) {
    const k = queryKeys[i];
    if (TRACKING_PARAMS.has(k) || k.startsWith('utm_')) {
      hasTracking = 1;
      break;
    }
  }

  const hostToks = host.split(/[^a-z0-9]+/).filter(Boolean);
  const pathToks = path.split(/[^a-z0-9]+/).filter(Boolean);
  let hasAdTok = 0;
  for (let i = 0; i < hostToks.length; i++) {
    if (AD_TOKEN_EXACT.has(hostToks[i])) { hasAdTok = 1; break; }
  }
  if (!hasAdTok) {
    for (let i = 0; i < pathToks.length; i++) {
      if (AD_TOKEN_EXACT.has(pathToks[i])) { hasAdTok = 1; break; }
    }
  }
  const normPath = normalizePathHashes(path);

  const numeric = new Float32Array(NUM_NET_FEATURES);
  numeric[0] = obs.isThirdParty ? 1 : 0;
  for (let i = 0; i < RESOURCE_TYPES.length; i++) {
    numeric[1 + i] = rtNorm === RESOURCE_TYPES[i] ? 1 : 0;
  }
  numeric[9] = rtNorm === 'other' ? 1 : 0;
  numeric[10] = Math.min(Math.log1p(url.length) / 7, 2);
  numeric[11] = Math.min(host.length / 50, 2);
  numeric[12] = Math.min(subdomainCount / 6, 2);
  numeric[13] = Math.min(pathSegs.length / 10, 2);
  numeric[14] = Math.min(Math.log1p(path.length) / 6, 2);
  numeric[15] = Math.min(queryKeys.length / 15, 2);
  numeric[16] = Math.min(Math.log1p(query.length) / 7, 2);
  numeric[17] = Math.min(shannonEntropy(host) / 5, 2);
  numeric[18] = Math.min(shannonEntropy(normPath) / 5, 2);
  numeric[19] = Math.min(shannonEntropy(queryLower.slice(0, 200)) / 5, 2);
  numeric[20] = digitRatio(host);
  numeric[21] = digitRatio(normPath);
  numeric[22] = IPV4_RE.test(host) ? 1 : 0;
  numeric[23] = hasTracking;
  numeric[24] = AD_SIZE_URL_RE.test(urlLower) ? 1 : 0;
  numeric[25] = LONG_HEX_B64_RE.test(query) ? 1 : 0;
  numeric[26] = UUID_RE.test(urlLower) ? 1 : 0;
  numeric[27] = path.endsWith('.js') || path.endsWith('.mjs') ? 1 : 0;
  numeric[28] = /\.(jpg|jpeg|png|webp|avif|svg)$/.test(path) ? 1 : 0;
  numeric[29] = path.endsWith('.gif') || path.includes('pixel') || urlLower.includes('1x1') ? 1 : 0;
  numeric[30] = scheme === 'https' ? 1 : 0;
  numeric[31] = hasAdTok;

  const seen = new Set<number>();
  const urlIds: number[] = [];
  const add = (tok: string): boolean => {
    const b = hashBucket(tok, numBuckets);
    if (!seen.has(b)) {
      seen.add(b);
      urlIds.push(b);
    }
    return urlIds.length >= 96;
  };

  for (let i = 0; i < hostToks.length; i++) {
    if (hostToks[i].length >= 2 && add('h:' + hostToks[i].slice(0, 32))) return { numeric, urlIds };
  }
  for (let i = 0; i < Math.min(pathToks.length, 20); i++) {
    if (pathToks[i].length >= 2) {
      const tokNorm = isContentHashToken(pathToks[i]) ? '__hash__' : pathToks[i].slice(0, 32);
      if (add('p:' + tokNorm)) return { numeric, urlIds };
    }
  }
  for (let i = 0; i < Math.min(queryKeys.length, 16); i++) {
    if (add('q:' + queryKeys[i].slice(0, 24))) return { numeric, urlIds };
  }
  const cleanHost = host.slice(0, 64);
  for (let i = 0; i < cleanHost.length - 3; i++) {
    if (add('hg:' + cleanHost.slice(i, i + 4))) return { numeric, urlIds };
  }
  const cleanPath = normPath.slice(0, 80);
  for (let i = 0; i < cleanPath.length - 3; i++) {
    if (add('pg:' + cleanPath.slice(i, i + 4))) return { numeric, urlIds };
  }

  return { numeric, urlIds };
}
