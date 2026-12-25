/**
 * Full-semantics EasyList / EasyPrivacy / AdGuard / uBlock rule compiler for ground-truth weak-supervision labeling.
 *
 * Properly enforces:
 *   1. Two-pass `$badfilter` rule cancellation
 *   2. Strict separation of cosmetic-only modifiers (`$elemhide`, `$generichide`, `$specifichide`, etc.) from network rules/exceptions
 *   3. Full resource-type matching (`$script`, `$image`, `$subdocument`, `$xmlhttprequest`/`$xhr`, `$ping`, `$media`, `$stylesheet`, `$font`, `$websocket`, and negated `~type`)
 *   4. Full publisher domain scoping (`$domain=` AND uBlock `$from=`, including both positive allow-domains AND `~exclude` domains)
 *   5. `$third-party` / `~third-party` enforcement on ALL network rules (domain, host+path, and generic path substrings)
 *   6. True Adblock `^` separator boundary matching (so `/ad^` never falsely matches `/admin` or `/adapter`)
 *   7. Cosmetic `#@#` exceptions AND `~domain##selector` domain exclusions
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const MULTI_PART_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'co.uk', 'org.uk', 'co.jp', 'ne.jp', 'or.jp',
  'com.hk', 'com.tw', 'com.au', 'com.sg', 'co.kr', 'com.br'
]);

const NON_NETWORK_OR_UNSUPPORTED_PREFIXES = [
  'csp=', 'redirect=', 'redirect-rule=', 'removeparam', 'replace=',
  'cookie=', 'header=', 'permissions=', 'denyallow=', 'referrerpolicy=', 'to='
];

const NON_NETWORK_EXACT_OPTS = new Set([
  'badfilter', 'popup', 'document', 'doc', 'all', 'noop',
  'elemhide', 'ehide', 'generichide', 'ghide', 'specifichide', 'shide',
  'stealth', 'jsinject', 'urlblock', 'content', 'webrtc', 'popunder'
]);

const RESOURCE_TYPE_ALIASES = {
  script: 'script',
  image: 'image',
  imageset: 'image',
  subdocument: 'sub_frame',
  sub_frame: 'sub_frame',
  iframe: 'sub_frame',
  frame: 'sub_frame',
  xmlhttprequest: 'xhr',
  xhr: 'xhr',
  fetch: 'xhr',
  ping: 'ping',
  beacon: 'ping',
  stylesheet: 'stylesheet',
  css: 'stylesheet',
  font: 'font',
  media: 'media',
  video: 'media',
  audio: 'media',
  websocket: 'websocket',
  other: 'other',
  object: 'other'
};

export function normalizeResourceType(rt) {
  if (!rt) return '';
  const key = String(rt).toLowerCase().trim();
  return RESOURCE_TYPE_ALIASES[key] || 'other';
}

export function getEtld1(host) {
  if (!host) return '';
  const clean = host.toLowerCase().replace(/\.$/, '');
  const parts = clean.split('.');
  if (parts.length <= 2) return clean;
  const last2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (MULTI_PART_SUFFIXES.has(last2) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${last2}`;
  }
  return last2;
}

export function extractHost(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function isThirdPartyRequest(reqUrl, pageUrl) {
  const reqHost = extractHost(reqUrl);
  const pageHost = extractHost(pageUrl);
  if (!reqHost || !pageHost) return false;
  return getEtld1(reqHost) !== getEtld1(pageHost);
}

function hostMatchesDomain(host, domain) {
  if (!host || !domain) return false;
  if (domain.endsWith('.*')) {
    const prefix = domain.slice(0, -1); // e.g. "porngo."
    return host === prefix.slice(0, -1) || host.startsWith(prefix) || host.includes('.' + prefix);
  }
  return host === domain || host.endsWith('.' + domain);
}

function hostMatchesAny(host, list) {
  if (!host || !list || list.length === 0) return false;
  for (let i = 0; i < list.length; i++) {
    if (hostMatchesDomain(host, list[i])) return true;
  }
  return false;
}

function isSeparatorChar(ch) {
  if (!ch) return true; // end-of-string is a valid Adblock `^` separator
  const code = ch.charCodeAt(0);
  // Not a-z, A-Z, 0-9, _, -, ., %
  const isWord =
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95 || code === 45 || code === 46 || code === 37;
  return !isWord;
}

function matchSubstringWithOptionalCaret(haystack, needle, requireTrailingCaret) {
  let pos = haystack.indexOf(needle);
  while (pos >= 0) {
    if (!requireTrailingCaret) return true;
    const nextCh = haystack[pos + needle.length] || '';
    if (isSeparatorChar(nextCh)) return true;
    pos = haystack.indexOf(needle, pos + 1);
  }
  return false;
}

function isSimpleCssSelector(sel) {
  if (!sel || sel.length > 160) return false;
  if (sel.includes(':has-text') || sel.includes(':-abp-') || sel.includes(':xpath') ||
      sel.includes(':upward') || sel.includes(':matches-css') || sel.includes(':style(') ||
      sel.includes(':remove') || sel.includes('##+js') || sel.includes('#$#') || sel.includes('#?#')) {
    return false;
  }
  if (/^(html|body|head|:root|\*)$/i.test(sel.trim())) return false;
  return true;
}

function canonicalRuleKeyWithoutBadfilter(raw) {
  const dollarIdx = raw.lastIndexOf('$');
  if (dollarIdx < 0 || raw.startsWith('/')) return raw.toLowerCase();
  const body = raw.slice(0, dollarIdx).toLowerCase();
  const opts = raw
    .slice(dollarIdx + 1)
    .toLowerCase()
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x && x !== 'badfilter')
    .sort();
  return opts.length > 0 ? `${body}$${opts.join(',')}` : body;
}

export class TeacherRuleEngine {
  constructor() {
    this.badfilterKeys = new Set();
    // Domain-anchored maps: domain -> NetRule[] (O(1) lookup by host suffix!)
    this.domainBlockRules = new Map();
    this.domainExceptionRules = new Map();
    // Generic path/substring rules
    this.pathBlockRules = [];
    this.pathExceptionRules = [];
    // Cosmetic rules & exceptions
    this.globalCosmetic = [];
    this.globalCosmeticSet = new Set();
    this.globalCosmeticExceptions = new Set();
    this.domainCosmetic = new Map(); // domain -> Set<string>
    this.domainCosmeticExceptions = new Map(); // domain -> Set<string>
    this.stats = {
      networkRules: 0,
      cosmeticRules: 0,
      exceptions: 0,
      scopedNetworkRules: 0,
      rtRestrictedRules: 0,
      badfilterCancelled: 0,
      nonNetworkSkipped: 0
    };
  }

  /** Pass 1: collect all `$badfilter` cancellation keys across all filter list texts. */
  collectBadfilters(text) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i].trim();
      if (!raw || raw.startsWith('!') || raw.startsWith('[')) continue;
      if (raw.includes('##') || raw.includes('#@#') || raw.includes('#?#') || raw.includes('#$#') || raw.includes('#%#')) continue;
      const dollarIdx = raw.lastIndexOf('$');
      if (dollarIdx > 0 && !raw.startsWith('/')) {
        const opts = raw.slice(dollarIdx + 1).toLowerCase().split(',').map((x) => x.trim());
        if (opts.includes('badfilter')) {
          this.badfilterKeys.add(canonicalRuleKeyWithoutBadfilter(raw));
        }
      }
    }
  }

  /** Pass 2: compile rules while honoring collected `$badfilter` cancellations. */
  addRuleText(text) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i].trim();
      if (!raw || raw.startsWith('!') || raw.startsWith('[')) continue;

      // Cosmetic exception (#@#)
      const excIdx = raw.indexOf('#@#');
      if (excIdx >= 0) {
        const domPart = raw.slice(0, excIdx).trim();
        const sel = raw.slice(excIdx + 3).trim();
        if (!isSimpleCssSelector(sel)) continue;
        if (!domPart) {
          this.globalCosmeticExceptions.add(sel);
        } else {
          for (const d of domPart.split(',')) {
            const clean = d.trim().toLowerCase().replace(/^~/, '');
            if (!clean) continue;
            if (!this.domainCosmeticExceptions.has(clean)) this.domainCosmeticExceptions.set(clean, new Set());
            this.domainCosmeticExceptions.get(clean).add(sel);
          }
        }
        continue;
      }

      // Skip extended/scriptlet rules
      if (raw.includes('#?#') || raw.includes('#$#') || raw.includes('##+js') || raw.includes('#%#')) continue;

      // Standard cosmetic rule (##) — properly honors `~excluded.com`!
      const cosIdx = raw.indexOf('##');
      if (cosIdx >= 0) {
        const domPart = raw.slice(0, cosIdx).trim();
        const sel = raw.slice(cosIdx + 2).trim();
        if (!isSimpleCssSelector(sel)) continue;
        this.stats.cosmeticRules++;
        if (!domPart) {
          if (!this.globalCosmeticSet.has(sel) && this.globalCosmetic.length < 4000) {
            this.globalCosmeticSet.add(sel);
            this.globalCosmetic.push(sel);
          }
        } else {
          const includes = [];
          const excludes = [];
          for (const d of domPart.split(',')) {
            const trimmed = d.trim().toLowerCase();
            if (!trimmed) continue;
            if (trimmed.startsWith('~')) excludes.push(trimmed.slice(1));
            else includes.push(trimmed);
          }
          for (const ex of excludes) {
            if (!this.domainCosmeticExceptions.has(ex)) this.domainCosmeticExceptions.set(ex, new Set());
            this.domainCosmeticExceptions.get(ex).add(sel);
          }
          if (includes.length === 0 && excludes.length > 0) {
            // Exclude-only global cosmetic rule (`~good.com##.ad`) -> global + exception on good.com
            if (!this.globalCosmeticSet.has(sel) && this.globalCosmetic.length < 4000) {
              this.globalCosmeticSet.add(sel);
              this.globalCosmetic.push(sel);
            }
          } else {
            for (const inc of includes) {
              if (!this.domainCosmetic.has(inc)) this.domainCosmetic.set(inc, new Set());
              const set = this.domainCosmetic.get(inc);
              if (set.size < 200) set.add(sel);
            }
          }
        }
        continue;
      }

      // Network rule
      this._parseNetworkRule(raw);
    }
  }

  _parseNetworkRule(raw) {
    // Check if cancelled by an earlier/later $badfilter rule
    const key = canonicalRuleKeyWithoutBadfilter(raw);
    const dollarIdxRaw = raw.lastIndexOf('$');
    const rawOpts = (dollarIdxRaw > 0 && !raw.startsWith('/'))
      ? raw.slice(dollarIdxRaw + 1).toLowerCase().split(',').map((x) => x.trim()).filter(Boolean)
      : [];
    if (rawOpts.includes('badfilter')) return;
    if (this.badfilterKeys.has(key)) {
      this.stats.badfilterCancelled++;
      return;
    }

    let isException = false;
    let body = raw;
    if (body.startsWith('@@')) {
      isException = true;
      body = body.slice(2);
    }

    let opts = '';
    const dollarIdx = body.lastIndexOf('$');
    if (dollarIdx > 0 && !body.startsWith('/')) {
      opts = body.slice(dollarIdx + 1).toLowerCase();
      body = body.slice(0, dollarIdx);
    }

    // Ignore pure regex rules
    if (body.startsWith('/') && body.endsWith('/') && body.length > 2) return;

    const optParts = opts ? opts.split(',').map((x) => x.trim()).filter(Boolean) : [];

    // Reject cosmetic-only, param-stripping, redirect-only, header/cookie, or popup/document modifiers!
    // (Crucially prevents `@@||ads.tiktok.com^$generichide` from becoming a global network exception!)
    for (let i = 0; i < optParts.length; i++) {
      const o = optParts[i];
      if (NON_NETWORK_EXACT_OPTS.has(o)) {
        this.stats.nonNetworkSkipped++;
        return;
      }
      for (let p = 0; p < NON_NETWORK_OR_UNSUPPORTED_PREFIXES.length; p++) {
        if (o.startsWith(NON_NETWORK_OR_UNSUPPORTED_PREFIXES[p])) {
          this.stats.nonNetworkSkipped++;
          return;
        }
      }
    }

    let thirdPartyOnly = false;
    let firstPartyOnly = false;
    let important = false;
    const includeDomains = [];
    const excludeDomains = [];
    let includeTypes = null;
    let excludeTypes = null;

    for (let i = 0; i < optParts.length; i++) {
      const o = optParts[i];
      if (o === 'third-party' || o === '3p') {
        thirdPartyOnly = true;
      } else if (o === '~third-party' || o === '~3p' || o === 'first-party' || o === '1p') {
        firstPartyOnly = true;
      } else if (o === 'important') {
        important = true;
      } else if (o.startsWith('domain=') || o.startsWith('from=')) {
        const val = o.slice(o.indexOf('=') + 1);
        for (const d of val.split('|')) {
          const clean = d.trim().toLowerCase();
          if (!clean) continue;
          if (clean.startsWith('~')) excludeDomains.push(clean.slice(1));
          else includeDomains.push(clean);
        }
      } else if (o.startsWith('~') && RESOURCE_TYPE_ALIASES[o.slice(1)]) {
        if (!excludeTypes) excludeTypes = new Set();
        excludeTypes.add(RESOURCE_TYPE_ALIASES[o.slice(1)]);
      } else if (RESOURCE_TYPE_ALIASES[o]) {
        if (!includeTypes) includeTypes = new Set();
        includeTypes.add(RESOURCE_TYPE_ALIASES[o]);
      }
    }

    if (includeTypes || excludeTypes) this.stats.rtRestrictedRules++;
    if (includeDomains.length > 0 || excludeDomains.length > 0) this.stats.scopedNetworkRules++;

    const ruleMeta = {
      thirdPartyOnly,
      firstPartyOnly,
      important,
      includeTypes,
      excludeTypes,
      includeDomains: includeDomains.length > 0 ? includeDomains : null,
      excludeDomains: excludeDomains.length > 0 ? excludeDomains : null
    };

    // Domain-anchored rule: ||example.com^ or ||example.com/path^
    if (body.startsWith('||')) {
      const rest = body.slice(2);
      const sepMatch = rest.match(/^([a-z0-9.-]+)(\^|\/|$)(.*)$/i);
      if (!sepMatch) return;
      const domain = sepMatch[1].toLowerCase();
      const sep = sepMatch[2];
      const rawTail = sep === '/' ? '/' + sepMatch[3] : sepMatch[3];
      if (!domain.includes('.') || domain.includes('*')) return;

      // Preserve Adblock `^` separator semantics on path tail!
      const trimmedTail = rawTail.replace(/\*+$/g, '');
      const hasTrailingCaret = trimmedTail.endsWith('^');
      const cleanTail = trimmedTail.replace(/\^$/g, '').toLowerCase();
      if (cleanTail.includes('*') || cleanTail.includes('^')) return;

      const isPureDomain = !cleanTail || cleanTail === '/';
      if (!isPureDomain && cleanTail.length < 4) return;

      const entry = {
        ...ruleMeta,
        tail: isPureDomain ? '' : cleanTail,
        hasTrailingCaret: !isPureDomain && hasTrailingCaret
      };

      const targetMap = isException ? this.domainExceptionRules : this.domainBlockRules;
      if (isException) this.stats.exceptions++;
      else this.stats.networkRules++;

      let arr = targetMap.get(domain);
      if (!arr) {
        arr = [];
        targetMap.set(domain, arr);
      }
      if (arr.length < 80) arr.push(entry);
      return;
    }

    // Generic path/substring pattern
    const stripped = body.replace(/^\|+/, '').replace(/\|+$/, '');
    const hasTrailingCaret = stripped.endsWith('^');
    const cleaned = stripped.replace(/\^$/g, '').replace(/\^/g, '/').toLowerCase();
    if (cleaned.length >= 9 && !cleaned.includes('*') && cleaned.includes('/')) {
      const entry = {
        ...ruleMeta,
        sub: cleaned,
        hasTrailingCaret
      };
      if (isException) {
        this.stats.exceptions++;
        if (this.pathExceptionRules.length < 4000) this.pathExceptionRules.push(entry);
      } else {
        this.stats.networkRules++;
        if (this.pathBlockRules.length < 5000) this.pathBlockRules.push(entry);
      }
    }
  }

  _matchesRuleConstraints(rule, thirdParty, pageHost, normRt) {
    if (rule.thirdPartyOnly && !thirdParty) return false;
    if (rule.firstPartyOnly && thirdParty) return false;
    if (rule.includeTypes && normRt && !rule.includeTypes.has(normRt)) return false;
    if (rule.excludeTypes && normRt && rule.excludeTypes.has(normRt)) return false;
    if (rule.includeDomains) {
      if (!pageHost || !hostMatchesAny(pageHost, rule.includeDomains)) return false;
    }
    if (rule.excludeDomains && pageHost) {
      if (hostMatchesAny(pageHost, rule.excludeDomains)) return false;
    }
    return true;
  }

  matchNetwork(reqUrl, pageUrl = '', resourceType = '') {
    let parsed;
    try {
      parsed = new URL(reqUrl);
    } catch {
      return { blocked: false, reason: '' };
    }
    const host = parsed.hostname.toLowerCase();
    const pageHost = pageUrl ? extractHost(pageUrl) : '';
    const urlLower = reqUrl.toLowerCase();
    const pathAndQuery = (parsed.pathname + parsed.search).toLowerCase();
    const thirdParty = pageHost ? getEtld1(host) !== getEtld1(pageHost) : true;
    const normRt = normalizeResourceType(resourceType);

    const hostParts = host.split('.');
    const suffixes = [];
    for (let i = 0; i <= hostParts.length - 2; i++) {
      suffixes.push(hostParts.slice(i).join('.'));
    }

    // 1. Check matching blocking rules (track whether any `$important` block hit)
    let blockHit = null;
    for (let sIdx = 0; sIdx < suffixes.length; sIdx++) {
      const s = suffixes[sIdx];
      const rules = this.domainBlockRules.get(s);
      if (!rules) continue;
      for (let i = 0; i < rules.length; i++) {
        const r = rules[i];
        if (!this._matchesRuleConstraints(r, thirdParty, pageHost, normRt)) continue;
        if (r.tail) {
          if (!matchSubstringWithOptionalCaret(pathAndQuery, r.tail, r.hasTrailingCaret)) continue;
          const hit = { reason: `host_path:${s}${r.tail}`, important: r.important };
          if (r.important) return { blocked: true, reason: hit.reason };
          if (!blockHit) blockHit = hit;
        } else {
          const hit = { reason: `${r.thirdPartyOnly ? '3p_domain' : 'domain'}:${s}`, important: r.important };
          if (r.important) return { blocked: true, reason: hit.reason };
          if (!blockHit) blockHit = hit;
        }
      }
    }

    if (!blockHit) {
      for (let i = 0; i < this.pathBlockRules.length; i++) {
        const r = this.pathBlockRules[i];
        if (!this._matchesRuleConstraints(r, thirdParty, pageHost, normRt)) continue;
        if (matchSubstringWithOptionalCaret(urlLower, r.sub, r.hasTrailingCaret)) {
          const hit = { reason: `path_sub:${r.sub}`, important: r.important };
          if (r.important) return { blocked: true, reason: hit.reason };
          blockHit = hit;
          break;
        }
      }
    }

    if (!blockHit) return { blocked: false, reason: '' };

    // 2. Check matching @@ network exception rules (honoring $domain=, $third-party, $script/$image, ^ boundary!)
    for (let sIdx = 0; sIdx < suffixes.length; sIdx++) {
      const s = suffixes[sIdx];
      const excRules = this.domainExceptionRules.get(s);
      if (!excRules) continue;
      for (let i = 0; i < excRules.length; i++) {
        const r = excRules[i];
        if (!this._matchesRuleConstraints(r, thirdParty, pageHost, normRt)) continue;
        if (!r.tail || matchSubstringWithOptionalCaret(pathAndQuery, r.tail, r.hasTrailingCaret)) {
          return { blocked: false, reason: `exception:${s}${r.tail}` };
        }
      }
    }

    for (let i = 0; i < this.pathExceptionRules.length; i++) {
      const r = this.pathExceptionRules[i];
      if (!this._matchesRuleConstraints(r, thirdParty, pageHost, normRt)) continue;
      if (matchSubstringWithOptionalCaret(urlLower, r.sub, r.hasTrailingCaret)) {
        return { blocked: false, reason: `exception_sub:${r.sub}` };
      }
    }

    return { blocked: true, reason: blockHit.reason };
  }

  getCosmeticSelectorsForHost(host) {
    const clean = (host || '').toLowerCase();
    const parts = clean.split('.');
    const suffixes = [];
    for (let i = 0; i <= Math.max(0, parts.length - 2); i++) {
      suffixes.push(parts.slice(i).join('.'));
    }

    const exceptions = new Set(this.globalCosmeticExceptions);
    const domainSelectors = [];
    for (const s of suffixes) {
      const ex = this.domainCosmeticExceptions.get(s);
      if (ex) for (const sel of ex) exceptions.add(sel);
      const sels = this.domainCosmetic.get(s);
      if (sels) {
        for (const sel of sels) {
          if (!exceptions.has(sel)) domainSelectors.push(sel);
        }
      }
    }

    const globals = [];
    for (const sel of this.globalCosmetic) {
      if (!exceptions.has(sel)) globals.push(sel);
      if (globals.length >= 1200) break;
    }
    return { domainSelectors, globalSelectors: globals };
  }

  static async loadFromDir(rulesDir) {
    const engine = new TeacherRuleEngine();
    const entries = (await fs.readdir(rulesDir)).filter((f) => f.endsWith('.txt')).sort();
    const contents = [];
    for (const file of entries) {
      const content = await fs.readFile(path.join(rulesDir, file), 'utf8');
      contents.push(content);
      engine.collectBadfilters(content);
    }
    for (const content of contents) {
      engine.addRuleText(content);
    }
    return engine;
  }
}
