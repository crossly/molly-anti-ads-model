/**
 * Cross-platform Live DOM AI Ad Scanner (Layer 4).
 * Runs identically inside Chrome MV3 Content Scripts and Molly Browser HarmonyOS ArkWeb.
 *
 * Key UX guarantees:
 *   - Non-blocking idle scanning + throttled MutationObserver
 *   - Non-destructive hiding (`data-molly-ai-hidden`) with instant 1-click Undo
 *   - High-confidence selector distillation so discovered ads can be promoted into zero-cost local CSS rules
 */

import { DomObservation } from './features';
import { MollyDomModel } from './inference';

export type ShieldMode = 'safe' | 'balanced' | 'aggressive';

export interface HiddenAdEntry {
  uid: string;
  element: Element;
  probability: number;
  suggestedSelector: string;
  previewText: string;
}

export interface DomScannerOptions {
  mode?: ShieldMode;
  thresholdOverride?: number;
  maxElementsPerPass?: number;
  onBlock?: (entry: HiddenAdEntry) => void;
  onStats?: (stats: { hiddenCount: number; scannedCount: number; lastPassMs: number }) => void;
}

const PROTECTED_TAGS = new Set(['html', 'body', 'head', 'main', 'article', 'nav', 'header', 'footer', 'form', 'script', 'style', 'noscript', 'link', 'meta', 'video']);
const MULTI_PART_TLDS = new Set(['com.cn', 'net.cn', 'org.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw']);

function getEtld1(host: string): string {
  if (!host) return '';
  const parts = host.toLowerCase().split('.');
  if (parts.length <= 2) return host.toLowerCase();
  const l2 = parts.slice(-2).join('.');
  if (MULTI_PART_TLDS.has(l2) && parts.length >= 3) return parts.slice(-3).join('.');
  return l2;
}

function safeHost(raw: string): string {
  try { return new URL(raw, location.href).hostname.toLowerCase(); } catch { return ''; }
}

function safeHref(raw: string): string {
  try { return new URL(raw, location.href).href; } catch { return ''; }
}

function buildStableSelector(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (el.id && /^[a-zA-Z][a-zA-Z0-9_-]{2,48}$/.test(el.id) && !/\d{5,}/.test(el.id)) {
    return `#${el.id}`;
  }
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean) : [];
  const cleanCls = cls.filter((c) => /^[a-zA-Z][a-zA-Z0-9_-]{2,36}$/.test(c) && !/\d{4,}/.test(c));
  if (cleanCls.length > 0) {
    return `${tag}.${cleanCls.slice(0, 2).join('.')}`;
  }
  return '';
}

export function extractDomObservationFromElement(
  el: Element,
  pageEtld: string,
  fixedTileClusterCount = 0
): DomObservation | null {
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') {
    return null;
  }
  const rect = el.getBoundingClientRect();
  const pos = style.position || 'static';
  const zIndex = parseInt(style.zIndex || '0', 10) || 0;
  const opacity = parseFloat(style.opacity || '1');
  const tag = el.tagName.toLowerCase();
  const isAfterBody = el.parentElement === document.documentElement && tag !== 'body' && tag !== 'head';
  const isFixedOrAbs = pos === 'fixed' || pos === 'absolute';
  const isPotentialTrap =
    isAfterBody ||
    (isFixedOrAbs && (zIndex >= 50 || fixedTileClusterCount >= 6 || (!/^(div|span|a|img|p|li|ul|ol|section|article|header|footer|nav|main|aside|iframe|ins|figure|button|dialog)$/.test(tag) && !tag.includes('-'))));

  if (opacity < 0.05 && !isPotentialTrap) {
    return null;
  }
  if (rect.width < 28 || rect.height < 20) {
    if (!(isPotentialTrap && rect.width >= 14 && rect.height >= 14)) return null;
  }
  if (rect.width > vw * 0.99 && rect.height > vh * 0.92) {
    // Allow full-screen transparent / external-link / extreme-z clickjack overlays into the AI model!
    const bg = style.backgroundColor || '';
    const isTransparentFull = (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') && (style.backgroundImage || 'none') === 'none';
    const fullHref = tag === 'a' ? (el.getAttribute('href') || '') : (el.querySelector('a[href]')?.getAttribute('href') || '');
    const fullHrefHost = fullHref ? safeHost(fullHref) : '';
    const is3pFull = Boolean(fullHrefHost && getEtld1(fullHrefHost) !== pageEtld);
    if (!(isFixedOrAbs && (is3pFull || zIndex >= 1000000 || (isTransparentFull && (opacity < 0.08 || isAfterBody))))) {
      return null;
    }
  }
  let depth = 0;
  let p = el.parentElement;
  while (p && depth < 32) { depth++; p = p.parentElement; }

  const rawText = ((el as HTMLElement).innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  const links = el.querySelectorAll('a[href]');
  const imgs = el.querySelectorAll('img');
  const iframes = el.querySelectorAll('iframe');
  const videos = el.querySelectorAll('video, canvas');

  let crossOriginLinks = 0;
  let hasTargetBlank = 0;
  let hasRelSponsored = 0;
  let hasRelNofollow = 0;
  const linkTokens: string[] = [];

  if (tag === 'a' && el.getAttribute('href')) {
    const href = el.getAttribute('href')!;
    const h = safeHost(href);
    if (h && getEtld1(h) !== pageEtld) crossOriginLinks++;
    if ((el.getAttribute('target') || '').toLowerCase() === '_blank') hasTargetBlank = 1;
    const rel = (el.getAttribute('rel') || '').toLowerCase();
    if (rel.includes('sponsored')) hasRelSponsored = 1;
    if (rel.includes('nofollow')) hasRelNofollow = 1;
    linkTokens.push(safeHref(href).slice(0, 120));
  }
  for (let i = 0; i < Math.min(links.length, 25); i++) {
    const a = links[i];
    const href = a.getAttribute('href') || '';
    const h = safeHost(href);
    if (h && getEtld1(h) !== pageEtld) crossOriginLinks++;
    if ((a.getAttribute('target') || '').toLowerCase() === '_blank') hasTargetBlank = 1;
    const rel = (a.getAttribute('rel') || '').toLowerCase();
    if (rel.includes('sponsored')) hasRelSponsored = 1;
    if (rel.includes('nofollow')) hasRelNofollow = 1;
    if (linkTokens.length < 6 && href && !href.startsWith('#') && !href.startsWith('javascript:')) {
      linkTokens.push(safeHref(href).slice(0, 120));
    }
  }

  let imgArea = 0;
  const imgTokens: string[] = [];
  for (let i = 0; i < Math.min(imgs.length, 12); i++) {
    const im = imgs[i];
    const ir = im.getBoundingClientRect();
    imgArea += Math.max(0, ir.width * ir.height);
    const src = im.getAttribute('src') || im.getAttribute('data-src') || '';
    if (imgTokens.length < 4 && src && !src.startsWith('data:')) imgTokens.push(safeHref(src).slice(0, 120));
    const alt = (im.getAttribute('alt') || '').trim();
    if (alt && imgTokens.length < 6) imgTokens.push(`alt:${alt.slice(0, 40)}`);
  }
  if (tag === 'img') {
    imgArea = Math.max(imgArea, rect.width * rect.height);
    const src = el.getAttribute('src') || '';
    if (src && !src.startsWith('data:')) imgTokens.push(safeHref(src).slice(0, 120));
  }

  let crossOriginIframe = 0;
  let hasFullscreenIframe = 0;
  let iframeAllowMedia = 0;
  let iframeMaxW = 0;
  let iframeMaxH = 0;
  const extraIframeAttrs: string[] = [];

  const inspectIframe = (fr: Element) => {
    const src = fr.getAttribute('src') || fr.getAttribute('data-src') || '';
    const h = safeHost(src);
    if (h && getEtld1(h) !== pageEtld) crossOriginIframe = 1;
    if (linkTokens.length < 6 && src) linkTokens.push(safeHref(src).slice(0, 120));
    const frRect = fr.getBoundingClientRect();
    if (frRect.width * frRect.height >= iframeMaxW * iframeMaxH) {
      iframeMaxW = Math.round(frRect.width);
      iframeMaxH = Math.round(frRect.height);
    }
    const allow = (fr.getAttribute('allow') || '').toLowerCase();
    if (
      fr.hasAttribute('allowfullscreen') ||
      fr.hasAttribute('webkitallowfullscreen') ||
      fr.hasAttribute('mozallowfullscreen') ||
      /\bfullscreen\b/.test(allow)
    ) {
      hasFullscreenIframe = 1;
      extraIframeAttrs.push('allowfullscreen');
    }
    if (/\b(autoplay|encrypted-media|picture-in-picture|fullscreen)\b/.test(allow)) {
      iframeAllowMedia = 1;
      extraIframeAttrs.push(`allow:${allow.slice(0, 40)}`);
    }
  };

  if (tag === 'iframe') inspectIframe(el);
  for (let i = 0; i < Math.min(iframes.length, 5); i++) inspectIframe(iframes[i]);

  let hasCloseButtonLike = 0;
  const btns = el.querySelectorAll('button, a, span, div, i');
  for (let i = 0; i < Math.min(btns.length, 20); i++) {
    const b = btns[i];
    if (b.children.length > 1) continue;
    const bt = (b.textContent || '').trim();
    const aria = (b.getAttribute('aria-label') || '').toLowerCase();
    const cls = typeof b.className === 'string' ? b.className.toLowerCase() : '';
    if (
      /^(×|✕|✖|x|关闭|跳过|跳过广告|关闭广告|不感兴趣|close|skip)$/i.test(bt) ||
      aria.includes('close') || aria.includes('关闭') || aria.includes('skip') ||
      cls.includes('close') || cls.includes('dismiss')
    ) {
      const br = b.getBoundingClientRect();
      if (br.width > 0 && br.width <= 90 && br.height > 0 && br.height <= 45) {
        hasCloseButtonLike = 1;
        break;
      }
    }
  }

  const parent = el.parentElement;
  let siblingCount = 0;
  let siblingDissimilarity = 0;
  const myClasses = new Set((typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean));
  if (parent && parent.children.length > 1) {
    siblingCount = parent.children.length - 1;
    let diffSum = 0;
    let compared = 0;
    for (let i = 0; i < Math.min(parent.children.length, 14); i++) {
      const sib = parent.children[i];
      if (sib === el) continue;
      compared++;
      const sibClasses = new Set((typeof sib.className === 'string' ? sib.className : '').trim().split(/\s+/).filter(Boolean));
      let inter = 0;
      for (const c of myClasses) if (sibClasses.has(c)) inter++;
      const union = myClasses.size + sibClasses.size - inter;
      const jaccard = union > 0 ? inter / union : (sib.tagName === el.tagName ? 1 : 0);
      diffSum += 1 - jaccard;
    }
    siblingDissimilarity = compared > 0 ? diffSum / compared : 0;
  }

  const attrNames: string[] = [...extraIframeAttrs];
  let hasDataAdAttr = 0;
  const pushAttrFromEl = (target: Element, prefix: string): void => {
    for (let i = 0; i < target.attributes.length; i++) {
      const a = target.attributes[i];
      const an = a.name.toLowerCase();
      if (
        an.startsWith('data-') ||
        an === 'aria-label' ||
        an === 'role' ||
        an === 'name' ||
        an === 'm-name' ||
        an === 'title' ||
        an === 'allowfullscreen' ||
        an === 'allow'
      ) {
        const keepVal =
          an === 'aria-label' ||
          an === 'role' ||
          an === 'allow' ||
          an === 'm-name' ||
          an === 'title' ||
          an === 'data-module' ||
          an === 'data-component' ||
          an === 'data-testid';
        attrNames.push(keepVal ? `${prefix}${an}:${a.value.slice(0, 48)}` : `${prefix}${an}`);
      }
      if (!prefix && /^data-(ad|google|slot|sponsor|promo|banner|dfp|gpt|bid|native|campaign)/i.test(an)) {
        hasDataAdAttr = 1;
      }
    }
  };
  pushAttrFromEl(el, '');

  // Shallow semantic propagation for compact wrapper elements (e.g. anonymous <div> wrapping a site logo,
  // search hero, media card, or ad slot): exposes immediate/shallow descendant id/class/role/title tokens
  // without leaking large container subtrees.
  if (el.childElementCount >= 1 && el.childElementCount <= 6) {
    const desc = el.querySelectorAll('*');
    if (desc.length <= 12) {
      for (let i = 0; i < Math.min(desc.length, 6); i++) {
        const d = desc[i];
        if (d.id) attrNames.push(`ch_id:${d.id.slice(0, 40)}`);
        if (typeof d.className === 'string' && d.className.trim()) {
          attrNames.push(`ch_cls:${d.className.trim().slice(0, 64)}`);
        }
        pushAttrFromEl(d, 'ch_');
        if (attrNames.length >= 24) break;
      }
    }
  }

  const zRaw = parseInt(style.zIndex || '0', 10);
  return {
    viewport: vw < 600 ? 'mobile' : 'desktop',
    vw,
    vh,
    tag,
    id: (el.id || '').slice(0, 80),
    className: (typeof el.className === 'string' ? el.className : '').slice(0, 160),
    attrs: attrNames.slice(0, 24).join(' '),
    links: linkTokens.join(' '),
    imgs: imgTokens.join(' '),
    text: rawText.slice(0, 260),
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    w: Math.round(rect.width),
    h: Math.round(rect.height),
    position: style.position || 'static',
    zIndex: Number.isFinite(zRaw) ? zRaw : 0,
    opacity: parseFloat(style.opacity || '1') || 1,
    hasShadowOrBorder:
      (style.boxShadow && style.boxShadow !== 'none') ||
      (parseFloat(style.borderTopWidth || '0') > 0 && style.borderTopStyle !== 'none') ? 1 : 0,
    depth,
    childCount: el.childElementCount,
    textLen: rawText.length,
    linkCount: links.length + (tag === 'a' ? 1 : 0),
    crossOriginLinks,
    imgCount: imgs.length + (tag === 'img' ? 1 : 0),
    imgAreaRatio: rect.width * rect.height > 0 ? Math.min(2, imgArea / (rect.width * rect.height)) : 0,
    iframeCount: iframes.length + (tag === 'iframe' ? 1 : 0),
    crossOriginIframe,
    hasFullscreenIframe,
    iframeAllowMedia,
    iframeMaxW,
    iframeMaxH,
    hasTargetBlank,
    hasRelSponsored,
    hasRelNofollow,
    hasCloseButtonLike,
    siblingCount,
    siblingDissimilarity,
    hasDataAdAttr,
    hasCanvasOrVideo: videos.length > 0 || tag === 'video' || tag === 'canvas' ? 1 : 0,
    isAfterBody: isAfterBody ? 1 : 0,
    fixedTileClusterCount
  };
}

export class MollyDomScanner {
  private readonly model: MollyDomModel;
  private readonly options: DomScannerOptions;
  private readonly scanned = new WeakSet<Element>();
  private readonly userRestored = new WeakSet<Element>();
  private readonly hidden = new Map<string, HiddenAdEntry>();
  private readonly pendingAdded: Element[] = [];
  private observer: MutationObserver | null = null;
  private scheduledTimer: number | null = null;
  private uidCounter = 0;
  private totalScanned = 0;
  private styleEl: HTMLStyleElement | null = null;

  constructor(model: MollyDomModel, options: DomScannerOptions = {}) {
    this.model = model;
    this.options = options;
  }

  private getThreshold(): number {
    if (typeof this.options.thresholdOverride === 'number') return this.options.thresholdOverride;
    const mode = this.options.mode || 'safe';
    if (mode === 'aggressive') return Math.max(0.45, this.model.meta.threshold_balanced - 0.12);
    if (mode === 'balanced') return this.model.meta.threshold_balanced;
    return this.model.meta.threshold_safe;
  }

  private ensureStyle(): void {
    if (this.styleEl || typeof document === 'undefined') return;
    const s = document.createElement('style');
    s.id = 'molly-ai-shield-style';
    s.textContent = '[data-molly-ai-hidden="1"]{display:none!important;visibility:hidden!important;}';
    (document.head || document.documentElement).appendChild(s);
    this.styleEl = s;
  }

  public start(): void {
    this.ensureStyle();
    this.scheduleScan(120);
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      this.observer = new MutationObserver((mutations) => {
        for (let m = 0; m < mutations.length; m++) {
          const added = mutations[m].addedNodes;
          for (let k = 0; k < added.length; k++) {
            const node = added[k];
            if (node instanceof Element && this.pendingAdded.length < 120) {
              this.pendingAdded.push(node);
            }
          }
        }
        this.scheduleScan(180);
      });
      this.observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  public stop(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.scheduledTimer !== null) {
      clearTimeout(this.scheduledTimer);
      this.scheduledTimer = null;
    }
  }

  public scheduleScan(delayMs = 250): void {
    if (this.scheduledTimer !== null) return;
    this.scheduledTimer = window.setTimeout(() => {
      this.scheduledTimer = null;
      const run = () => this.scanOnce();
      if (typeof (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback === 'function') {
        (window as unknown as { requestIdleCallback: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback(run, { timeout: 600 });
      } else {
        run();
      }
    }, delayMs);
  }

  public scanOnce(): number {
    if (typeof document === 'undefined') return 0;
    const t0 = performance.now();
    const threshold = this.getThreshold();
    const maxPerPass = this.options.maxElementsPerPass ?? 160;
    const pageEtld = getEtld1(location.hostname);

    const candidates = document.querySelectorAll('div, aside, section, iframe, ins, li, figure, a[href]');
    const queue: Element[] = [];
    // Prioritize freshly injected DOM nodes (e.g. dynamic floating ads/popups/custom tags)
    while (this.pendingAdded.length > 0) {
      const n = this.pendingAdded.shift()!;
      if (n.isConnected) queue.push(n);
    }
    // Include after-</body> sibling traps (direct children of <html> outside <head>/<body>)
    if (document.documentElement) {
      const htmlKids = document.documentElement.children;
      for (let i = 0; i < htmlKids.length; i++) {
        const kid = htmlKids[i];
        const kt = kid.tagName.toLowerCase();
        if (kt !== 'head' && kt !== 'body' && kt !== 'script' && kt !== 'style' && kt !== 'link') {
          queue.push(kid);
        }
      }
    }
    // Include non-standard random custom tags directly under <body> (e.g. <kkgavpc>, <kbospbc>, <pt-redirect-layer>)
    if (document.body) {
      const bodyKids = document.body.children;
      for (let i = 0; i < Math.min(bodyKids.length, 120); i++) {
        const kid = bodyKids[i];
        const kt = kid.tagName.toLowerCase();
        if (!/^(div|span|a|img|p|ul|ol|section|article|header|footer|nav|main|aside|iframe|ins|figure|script|style|noscript|link|form|table|svg|video|canvas|dialog|h[1-6])$/.test(kt)) {
          queue.push(kid);
        }
      }
    }
    // Pre-count fixed micro-tile clusters across pendingAdded, body direct children (where insertAdjacentHTML appends),
    // html after-body children, and candidates (catches 4x10 opacity:0.01 & tiled base64 ad grids!)
    const tileBuckets = new Map<string, number>();
    const tileCounted = new Set<Element>();
    const tileKeyOf = (el: Element): string => {
      const cs = window.getComputedStyle(el);
      if (cs.position !== 'fixed') return '';
      const r = el.getBoundingClientRect();
      if (r.width < 14 || r.height < 14 || r.width > (window.innerWidth || 1) * 0.25 || r.height > 80) return '';
      return `${Math.round(r.width / 8)}x${Math.round(r.height / 8)}:${cs.zIndex}`;
    };
    const countTileEl = (el: Element): void => {
      if (tileCounted.has(el)) return;
      tileCounted.add(el);
      const tk = tileKeyOf(el);
      if (tk) tileBuckets.set(tk, (tileBuckets.get(tk) || 0) + 1);
    };
    for (let i = 0; i < queue.length; i++) countTileEl(queue[i]);
    if (document.body) {
      const bKids = document.body.children;
      // Scan both head and tail of body children (scripts often append 40 tiles via insertAdjacentHTML('beforeend'))
      const startTail = Math.max(0, bKids.length - 120);
      for (let i = startTail; i < bKids.length; i++) {
        countTileEl(bKids[i]);
        queue.push(bKids[i]);
      }
    }
    for (let i = 0; i < Math.min(candidates.length, 240); i++) countTileEl(candidates[i]);
    for (let i = 0; i < candidates.length; i++) queue.push(candidates[i]);

    let checked = 0;
    let newlyHidden = 0;
    let cursor = 0;

    for (; cursor < queue.length && checked < maxPerPass; cursor++) {
      const el = queue[cursor];
      if (this.scanned.has(el) || this.userRestored.has(el)) continue;
      if (el.getAttribute('data-molly-ai-hidden') === '1') continue;
      const tag = el.tagName.toLowerCase();
      if (PROTECTED_TAGS.has(tag)) continue;
      if (tag === 'a') {
        const acs = window.getComputedStyle(el);
        if (acs.position !== 'fixed' && acs.position !== 'absolute') {
          this.scanned.add(el);
          continue;
        }
      }
      // Only structural document root/native-video tag guard; all ad vs video-player & list decisions belong to the AI model!
      if (el.querySelector('main, article, nav, header, footer, video')) {
        this.scanned.add(el);
        continue;
      }

      const tk = tileKeyOf(el);
      const tileCount = tk ? (tileBuckets.get(tk) || 0) : 0;
      const obs = extractDomObservationFromElement(el, pageEtld, tileCount);
      this.scanned.add(el);
      if (!obs) continue;

      // Skip only truly blank structural spacers (zero media, zero text, non-floating, no ad attrs/bg-image/trap)
      if (
        obs.linkCount === 0 &&
        obs.imgCount === 0 &&
        obs.iframeCount === 0 &&
        obs.textLen === 0 &&
        obs.position !== 'fixed' &&
        obs.position !== 'sticky' &&
        !obs.hasDataAdAttr &&
        !obs.isAfterBody &&
        !(obs.fixedTileClusterCount && obs.fixedTileClusterCount >= 6) &&
        !obs.id &&
        !(obs.className && /ad|banner|sponsor|promo|slot|float|pop|tutu/i.test(obs.className))
      ) {
        const bg = window.getComputedStyle(el).backgroundImage;
        if (!bg || bg === 'none') continue;
      }

      checked++;
      this.totalScanned++;
      const prob = this.model.predictProbability(obs);
      if (prob >= threshold) {
        const uid = `molly-ad-${++this.uidCounter}`;
        el.setAttribute('data-molly-ai-hidden', '1');
        el.setAttribute('data-molly-ai-uid', uid);
        const entry: HiddenAdEntry = {
          uid,
          element: el,
          probability: prob,
          suggestedSelector: prob >= 0.93 ? buildStableSelector(el) : '',
          previewText: (obs.text || '').slice(0, 60)
        };
        this.hidden.set(uid, entry);
        newlyHidden++;
        this.options.onBlock?.(entry);
      }
    }

    if (cursor < queue.length && this.totalScanned < 2400) {
      // Automatically drain remaining unscanned elements across idle frames
      this.scheduleScan(90);
    }

    const elapsed = performance.now() - t0;
    this.options.onStats?.({
      hiddenCount: this.hidden.size,
      scannedCount: this.totalScanned,
      lastPassMs: Number(elapsed.toFixed(2))
    });
    return newlyHidden;
  }

  public getHiddenEntries(): HiddenAdEntry[] {
    return Array.from(this.hidden.values());
  }

  public restoreElement(uid: string): boolean {
    const entry = this.hidden.get(uid);
    if (!entry) return false;
    entry.element.removeAttribute('data-molly-ai-hidden');
    entry.element.removeAttribute('data-molly-ai-uid');
    this.userRestored.add(entry.element);
    this.hidden.delete(uid);
    return true;
  }

  public restoreAll(): number {
    let count = 0;
    for (const uid of Array.from(this.hidden.keys())) {
      if (this.restoreElement(uid)) count++;
    }
    return count;
  }
}
