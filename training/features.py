"""
Bit-exact shared feature extractor and FNV-1a 32-bit hashing for:
  - molly-dom-v1 (48 numeric + 16384 attr buckets + 24576 text buckets)
  - molly-net-v1 (32 numeric + 24576 url buckets)

MUST stay 100% identical to packages/core/src/features.ts.
"""

from __future__ import annotations

import math
import re
from urllib.parse import urlparse

NUM_DOM_FEATURES = 62
DOM_ATTR_BUCKETS = 16384
DOM_ATTR_DIM = 48
DOM_TEXT_BUCKETS = 24576
DOM_TEXT_DIM = 48

NUM_NET_FEATURES = 38
NET_URL_BUCKETS = 24576
NET_URL_DIM = 48

IAB_SIZES = (
    (300, 250),
    (320, 50),
    (320, 100),
    (728, 90),
    (160, 600),
    (300, 600),
    (970, 250),
    (336, 280),
    (468, 60),
    (970, 90),
    (300, 50),
    (250, 250),
    (360, 60),
    (360, 100),
)

AD_BADGE_TEXT_RE = re.compile(
    r"(?:^|[\s·|•\[\(（【])(广告|推广|赞助|商业推广|品牌广告|跳过广告|打开\s*app|立即下载|下载\s*app|sponsored|advertisement|promoted|ad\s*choices)(?:$|[\s·|•\]\)）】])",
    re.IGNORECASE,
)

SHORT_INDEX_TEXT_RE = re.compile(
    r"^(?:第?\d{1,4}[集话期章回页]?|ep\s?\d{1,4}|s\d+e\d+|hd|bd|4k|1080p|线路\d+|播放\d*|\d{1,4})$",
    re.IGNORECASE,
)

TRACKING_PARAMS = {
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "fbclid", "gclid", "dclid", "msclkid", "yclid", "twclid", "ttclid",
    "clickid", "click_id", "adid", "ad_id", "adgroup", "adslot", "slot",
    "correlator", "gdfp_req", "iu", "sz", "cust_params", "prev_iu_szs",
    "imp", "impression", "cb", "ord", "tid", "cid", "uid", "vid", "sid",
    "ga", "_ga", "gid", "_gid", "dt", "dl", "dp", "ec", "ea", "el",
    "beacon", "track", "tracker", "pubid", "bid", "bidid", "ssp", "dsp",
    "spm", "scm", "pvid", "posid", "tu", "di", "ltu", "psi",
}

AD_SIZE_URL_RE = re.compile(
    r"(?:^|[^0-9])(300x250|728x90|320x50|320x100|160x600|300x600|970x250|336x280|468x60|1x1)(?:$|[^0-9])",
    re.IGNORECASE,
)
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE)
IPV4_RE = re.compile(r"^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$")
LONG_HEX_B64_RE = re.compile(r"[A-Za-z0-9_-]{36,}")
PURE_LONG_DIGITS_RE = re.compile(r"^\d{8,}$")
HEX_HASH_RE = re.compile(r"^[0-9a-f]{8,}$")
HAS_DIGIT_RE = re.compile(r"[0-9]")
HAS_HEX_ALPHA_RE = re.compile(r"[a-f]")
HAS_ALPHA_RE = re.compile(r"[a-z]")
ALNUM_RUN_RE = re.compile(r"[a-z0-9]+")
WORD_SPLIT_RE = re.compile(r"[^a-z0-9\u4e00-\u9fff]+")
ASCII_WORD_RE = re.compile(r"[a-z0-9]{2,24}")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")

AD_TOKEN_EXACT = {
    "ad", "ads", "adv", "adserver", "adservice", "adsystem", "adclick", "adview",
    "adslot", "adunit", "adtag", "adsense", "adsbygoogle", "adnxs", "admob",
    "doubleclick", "googlesyndication", "pagead", "prebid", "pubads", "gpt",
    "dfp", "taboola", "outbrain", "criteo", "mgid", "revcontent", "popads",
    "popunder", "clickunder", "popcash", "interstitial", "banner", "banners",
    "sponsor", "sponsored", "promo", "promoted",
    "tracker", "tracking", "telemetry", "beacon", "pixel", "analytics", "metrics",
    "collect", "impression", "impressions", "clicktrack", "retarget", "rtb",
    "bidder", "bidswitch", "ssp", "dsp", "cpro", "pos", "tanx", "alimama",
    "eclick", "union", "pangle", "csj", "gdt", "miaozhen", "cnzz", "hm",
}

STANDARD_HTML_TAGS = {
    "html", "head", "body", "div", "span", "a", "img", "p", "li", "ul", "ol", "dl", "dt", "dd",
    "section", "article", "header", "footer", "nav", "main", "aside", "h1", "h2", "h3", "h4", "h5", "h6",
    "iframe", "video", "audio", "canvas", "svg", "path", "g", "rect", "circle", "polygon", "line", "polyline",
    "style", "script", "noscript", "link", "meta", "title", "form", "input", "button", "label", "select", "option",
    "textarea", "table", "thead", "tbody", "tr", "td", "th", "br", "hr", "b", "i", "em", "strong", "small", "ins",
    "figure", "figcaption", "source", "picture", "pre", "code", "blockquote", "center", "font", "marquee", "dialog",
    "template", "slot", "time", "mark", "abbr", "sub", "sup", "u", "s", "del", "details", "summary",
}

POP_REDIRECT_PATH_RE = re.compile(
    r"(?:/(?:pu|cc|go|clk|jump|pop|popunder|clickunder|out|redir|redirect|afu\.php|zeropark|middle\.html|back\.html|sc/\d+|d/\d+|tag\d+/)(?:/|$|\?))",
    re.IGNORECASE,
)

SUSPICIOUS_REDIRECT_QUERY_KEYS = {
    "zoneid", "clickid", "subid", "subid1", "subid2", "impid", "campaignid",
    "agent_id", "channelcode", "psid", "dpid", "ms_rnd", "is_not", "ymid",
    "var_1", "var_2", "var_3", "jumpreferrer", "pstool",
}

COMMON_HOST_PREFIX_RE = re.compile(
    r"^(?:cdn|static|assets|media|cloud|img|video|api|edge|node|srv|proxy|mail|shop|store|news|blog|docs|help|auth|login|account|pay|mall)",
    re.IGNORECASE,
)
LEADING_DIGITS_ALPHA_RE = re.compile(r"^\d{3,}[a-z]")
MIXED_DIGIT_CORE_RE = re.compile(r"[a-z]\d{2,}[a-z]")


def is_random_alnum_host_label(label: str) -> bool:
    if len(label) < 7:
        return False
    if not HAS_DIGIT_RE.search(label) or not HAS_ALPHA_RE.search(label):
        return False
    if COMMON_HOST_PREFIX_RE.match(label):
        return False
    if LEADING_DIGITS_ALPHA_RE.match(label) or MIXED_DIGIT_CORE_RE.search(label):
        return True
    if len(label) >= 10 and shannon_entropy(label) >= 3.0:
        return True
    return False

RESOURCE_TYPES = (
    "script",
    "image",
    "sub_frame",
    "xhr",
    "ping",
    "stylesheet",
    "font",
    "media",
)


def fnv1a_32(text: str) -> int:
    h = 2166136261
    for b in text.encode("utf-8"):
        h ^= b
        h = (h * 16777619) & 0xFFFFFFFF
    return h


def hash_bucket(token: str, num_buckets: int) -> int:
    return fnv1a_32(token) % num_buckets


def shannon_entropy(s: str) -> float:
    if not s:
        return 0.0
    counts: dict[str, int] = {}
    for ch in s:
        counts[ch] = counts.get(ch, 0) + 1
    n = len(s)
    ent = 0.0
    for c in counts.values():
        p = c / n
        ent -= p * math.log2(p)
    return ent


def digit_ratio(s: str) -> float:
    if not s:
        return 0.0
    digits = sum(1 for ch in s if "0" <= ch <= "9")
    return digits / len(s)


def clamp(v: float, lo: float, hi: float) -> float:
    if v < lo:
        return lo
    if v > hi:
        return hi
    return v


def iab_size_similarity(w: float, h: float) -> float:
    if w <= 0 or h <= 0:
        return 0.0
    best = 0.0
    for sw, sh in IAB_SIZES:
        dw = abs(w - sw) / sw
        dh = abs(h - sh) / sh
        dist = 0.5 * (dw + dh)
        sim = max(0.0, 1.0 - dist * 2.5)
        if sim > best:
            best = sim
    return best


def video_aspect_similarity(w: float, h: float) -> float:
    if w < 200.0 or h < 115.0:
        return 0.0
    ar = w / h
    if ar < 1.15 or ar > 2.45:
        return 0.0
    d = min(abs(ar - 1.7778), abs(ar - 1.6), abs(ar - 1.3333))
    return max(0.0, 1.0 - d * 2.5)


def extract_dom_attr_ids(rec: dict, max_ids: int = 64, num_buckets: int = DOM_ATTR_BUCKETS) -> list[int]:
    tag_lower = str(rec.get("tag") or "div").lower()
    pos_lower = str(rec.get("position") or "static").lower()
    vw = max(float(rec.get("vw") or 1), 1.0)
    vh = max(float(rec.get("vh") or 1), 1.0)
    w = max(float(rec.get("w") or 0), 0.0)
    h = max(float(rec.get("h") or 0), 0.0)
    cross_links = max(float(rec.get("crossOriginLinks") or 0), 0.0)
    img_count = max(float(rec.get("imgCount") or 0), 0.0)
    text_str = str(rec.get("text") or "")
    text_len = max(float(rec.get("textLen") if rec.get("textLen") is not None else len(text_str)), 0.0)

    raw = " ".join(
        [
            str(rec.get("tag") or ""),
            str(rec.get("id") or ""),
            str(rec.get("className") or ""),
            str(rec.get("attrs") or ""),
            str(rec.get("links") or ""),
            str(rec.get("imgs") or ""),
        ]
    ).lower()
    seen: set[int] = set()
    ids: list[int] = []

    def push_tok(tok: str) -> bool:
        b = hash_bucket(tok, num_buckets)
        if b not in seen:
            seen.add(b)
            ids.append(b)
        return len(ids) >= max_ids

    if rec.get("isAfterBody") and push_tok("trap:afterbody"):
        return ids
    if tag_lower not in STANDARD_HTML_TAGS and "-" not in tag_lower and push_tok("trap:randomtag"):
        return ids
    if pos_lower in ("fixed", "absolute") and cross_links > 0 and text_len <= 12 and img_count == 0 and w >= vw * 0.45 and h >= vh * 0.25 and push_tok("trap:blanket3p"):
        return ids
    if float(rec.get("fixedTileClusterCount") or 0) >= 6 and push_tok("trap:tiledgrid"):
        return ids

    for tok in WORD_SPLIT_RE.split(raw):
        if not tok or len(tok) < 2:
            continue
        if push_tok("w:" + tok[:32]):
            return ids
        if 4 <= len(tok) <= 24:
            for i in range(0, min(len(tok) - 2, 10)):
                if push_tok("g:" + tok[i : i + 3]):
                    return ids
    return ids


def extract_dom_text_ids(text: str, max_ids: int = 96, num_buckets: int = DOM_TEXT_BUCKETS) -> list[int]:
    s = (text or "")[:260].lower()
    if not s:
        return []
    seen: set[int] = set()
    ids: list[int] = []

    def add(tok: str) -> bool:
        b = hash_bucket(tok, num_buckets)
        if b not in seen:
            seen.add(b)
            ids.append(b)
        return len(ids) >= max_ids

    # ASCII words + 3-grams
    for m in ASCII_WORD_RE.finditer(s):
        w = m.group(0)
        if add("t:" + w):
            return ids
        if len(w) >= 5:
            for i in range(0, min(len(w) - 2, 8)):
                if add("tg:" + w[i : i + 3]):
                    return ids

    # CJK 1-grams + 2-grams
    cjk_chars = CJK_RE.findall(s)
    for i, ch in enumerate(cjk_chars):
        if add("c:" + ch):
            return ids
        if i + 1 < len(cjk_chars):
            if add("b:" + ch + cjk_chars[i + 1]):
                return ids
    return ids


def extract_dom_numeric(rec: dict) -> list[float]:
    vw = max(float(rec.get("vw") or 1), 1.0)
    vh = max(float(rec.get("vh") or 1), 1.0)
    w = max(float(rec.get("w") or 0), 0.0)
    h = max(float(rec.get("h") or 0), 0.0)
    x = float(rec.get("x") or 0)
    y = float(rec.get("y") or 0)
    pos = str(rec.get("position") or "static").lower()
    z = float(rec.get("zIndex") or 0)
    tag = str(rec.get("tag") or "div").lower()
    id_str = str(rec.get("id") or "")
    cls_str = str(rec.get("className") or "")
    id_cls = (id_str + " " + cls_str).strip()
    id_cls_compact = id_str + cls_str
    text = str(rec.get("text") or "")
    text_len = max(float(rec.get("textLen") or len(text)), 0.0)
    link_count = max(float(rec.get("linkCount") or 0), 0.0)
    cross_links = max(float(rec.get("crossOriginLinks") or 0), 0.0)
    img_count = max(float(rec.get("imgCount") or 0), 0.0)
    img_area_ratio = max(float(rec.get("imgAreaRatio") or 0), 0.0)
    iframe_count = max(float(rec.get("iframeCount") or 0), 0.0)
    depth = max(float(rec.get("depth") or 0), 0.0)
    child_count = max(float(rec.get("childCount") or 0), 0.0)
    sibling_count = max(float(rec.get("siblingCount") or 0), 0.0)
    sibling_dissim = clamp(float(rec.get("siblingDissimilarity") or 0), 0.0, 1.0)

    is_fixed = 1.0 if pos == "fixed" else 0.0
    is_sticky = 1.0 if pos == "sticky" else 0.0
    is_abs = 1.0 if pos == "absolute" else 0.0
    floating_bar = 1.0 if (pos in ("fixed", "sticky", "absolute") and w >= vw * 0.65 and h <= vh * 0.25) else 0.0
    overlay_popup = 1.0 if (pos == "fixed" and z >= 100 and w >= vw * 0.45 and h >= vh * 0.28) else 0.0
    badge_hit = 1.0 if AD_BADGE_TEXT_RE.search(text) else 0.0

    iframe_max_w = float(rec.get("iframeMaxW") or (w if tag == "iframe" else 0.0))
    iframe_max_h = float(rec.get("iframeMaxH") or (h if tag == "iframe" else 0.0))
    attrs_lower = str(rec.get("attrs") or "").lower()
    has_fs_iframe = 1.0 if (rec.get("hasFullscreenIframe") or "allowfullscreen" in attrs_lower) else 0.0
    iframe_allow_media = 1.0 if (rec.get("iframeAllowMedia") or "encrypted-media" in attrs_lower or "picture-in-picture" in attrs_lower) else 0.0
    is_pure_so_li = 1.0 if (tag == "li" and cross_links == 0 and img_count == 0 and iframe_count == 0 and is_fixed == 0.0 and is_sticky == 0.0) else 0.0
    text_stripped = text.strip()
    is_short_index = 1.0 if (0 < len(text_stripped) <= 12 and SHORT_INDEX_TEXT_RE.match(text_stripped)) else 0.0
    is_large_inflow_media = 1.0 if (pos in ("static", "relative", "absolute") and z < 100.0 and w >= min(vw * 0.68, 300.0) and h >= 140.0 and (iframe_count > 0 or rec.get("hasCanvasOrVideo"))) else 0.0

    return [
        math.log1p(w) / 8.0,
        math.log1p(h) / 8.0,
        min(w / vw, 2.0),
        min(h / vh, 2.0),
        min((w * h) / (vw * vh), 2.0),
        clamp(math.log2(max(w, 1.0) / max(h, 1.0)), -4.0, 4.0) / 4.0,
        clamp(x / vw, -1.0, 2.0),
        clamp(y / vh, -1.0, 5.0),
        1.0 if abs(y) <= 20.0 else 0.0,
        1.0 if abs((y + h) - vh) <= 24.0 else 0.0,
        1.0 if (x <= 16.0 or abs((x + w) - vw) <= 16.0) else 0.0,
        iab_size_similarity(w, h),
        1.0 if str(rec.get("viewport") or "") == "mobile" else 0.0,
        is_fixed,
        is_sticky,
        is_abs,
        min(math.log1p(max(z, 0.0)) / 10.0, 2.0),
        1.0 if z >= 999.0 else 0.0,
        floating_bar,
        overlay_popup,
        clamp(1.0 if rec.get("opacity") is None else float(rec.get("opacity")), 0.0, 1.0),
        1.0 if rec.get("hasShadowOrBorder") else 0.0,
        min(depth / 20.0, 2.0),
        min(math.log1p(child_count) / 5.0, 2.0),
        min(math.log1p(text_len) / 8.0, 2.0),
        1.0 if text_len == 0 else 0.0,
        1.0 if (0 < text_len <= 40) else 0.0,
        min(math.log1p(link_count) / 4.0, 2.0),
        min(math.log1p(cross_links) / 4.0, 2.0),
        min(cross_links / max(link_count, 1.0), 1.0),
        min(math.log1p(img_count) / 3.0, 2.0),
        min(img_area_ratio, 2.0),
        min(math.log1p(iframe_count) / 2.0, 2.0),
        1.0 if rec.get("crossOriginIframe") else 0.0,
        1.0 if rec.get("hasTargetBlank") else 0.0,
        1.0 if rec.get("hasRelSponsored") else 0.0,
        1.0 if rec.get("hasRelNofollow") else 0.0,
        1.0 if rec.get("hasCloseButtonLike") else 0.0,
        min(math.log1p(sibling_count) / 4.0, 2.0),
        sibling_dissim,
        1.0 if rec.get("hasDataAdAttr") else 0.0,
        1.0 if rec.get("hasCanvasOrVideo") else 0.0,
        min(shannon_entropy(id_cls) / 5.0, 2.0),
        digit_ratio(id_cls_compact),
        1.0 if tag in ("iframe", "ins") else 0.0,
        1.0 if tag in ("aside", "section") else 0.0,
        1.0 if tag in ("article", "main", "nav", "header", "footer", "form") else 0.0,
        badge_hit,
        has_fs_iframe,
        iframe_allow_media,
        min(iframe_max_w / vw, 2.0),
        min(iframe_max_h / vh, 2.0),
        video_aspect_similarity(iframe_max_w, iframe_max_h),
        is_pure_so_li,
        is_short_index,
        is_large_inflow_media,
        1.0 if (pos in ("fixed", "absolute") and clamp(1.0 if rec.get("opacity") is None else float(rec.get("opacity")), 0.0, 1.0) < 0.08 and z >= 10.0) else 0.0,
        1.0 if z >= 1000000.0 else 0.0,
        1.0 if rec.get("isAfterBody") else 0.0,
        1.0 if (tag not in STANDARD_HTML_TAGS and "-" not in tag) else 0.0,
        1.0 if (pos in ("fixed", "absolute") and cross_links > 0 and text_len <= 12 and img_count == 0 and w >= vw * 0.45 and h >= vh * 0.25) else 0.0,
        min(math.log1p(max(float(rec.get("fixedTileClusterCount") or 0), 0.0)) / 4.0, 2.0),
    ]


def is_content_hash_token(tok: str) -> bool:
    """Detects build content hashes, long timestamps, or opaque chunk hashes (e.g. dfc90538a57a204f8e39)."""
    n = len(tok)
    if n < 8:
        return False
    if PURE_LONG_DIGITS_RE.match(tok):
        return True
    if HEX_HASH_RE.match(tok) and HAS_DIGIT_RE.search(tok) and HAS_HEX_ALPHA_RE.search(tok):
        return True
    if n >= 16 and digit_ratio(tok) >= 0.35 and HAS_ALPHA_RE.search(tok):
        return True
    return False


def normalize_path_hashes(path: str) -> str:
    """Replaces content-hash/timestamp segments in URL path with 'h' to eliminate random 4-gram collisions."""
    return ALNUM_RUN_RE.sub(lambda m: "h" if is_content_hash_token(m.group(0)) else m.group(0), path)


def normalize_resource_type(rt: str) -> str:
    s = (rt or "").lower()
    if s in ("script",):
        return "script"
    if s in ("image", "imageset"):
        return "image"
    if s in ("sub_frame", "iframe", "document", "frame"):
        return "sub_frame"
    if s in ("xhr", "xmlhttprequest", "fetch"):
        return "xhr"
    if s in ("ping", "beacon", "csp_report"):
        return "ping"
    if s in ("stylesheet", "css"):
        return "stylesheet"
    if s in ("font",):
        return "font"
    if s in ("media", "video", "audio"):
        return "media"
    return "other"


def extract_net_features(
    url: str,
    resource_type: str,
    is_third_party: int,
    num_buckets: int = NET_URL_BUCKETS,
) -> tuple[list[float], list[int]]:
    try:
        parsed = urlparse(url)
    except Exception:
        parsed = urlparse("http://invalid/")
    host = (parsed.hostname or "").lower()
    path = (parsed.path or "/").lower()
    query = (parsed.query or "")
    scheme = (parsed.scheme or "").lower()
    try:
        port = int(parsed.port or 0)
    except Exception:
        port = 0
    query_lower = query.lower()
    url_lower = url.lower()

    rt_norm = normalize_resource_type(resource_type)
    rt_onehot = [1.0 if rt_norm == t else 0.0 for t in RESOURCE_TYPES]
    rt_other = 1.0 if rt_norm == "other" else 0.0

    host_parts = [p for p in host.split(".") if p]
    subdomain_count = max(0, len(host_parts) - 2)
    path_segs = [p for p in path.split("/") if p]

    query_keys: list[str] = []
    if query_lower:
        for pair in query_lower.split("&"):
            if not pair:
                continue
            k = pair.split("=", 1)[0]
            if k:
                query_keys.append(k)

    has_tracking = 1.0 if any(k in TRACKING_PARAMS or k.startswith("utm_") for k in query_keys) else 0.0
    has_susp_redirect_query = 1.0 if any(k in SUSPICIOUS_REDIRECT_QUERY_KEYS for k in query_keys) else 0.0
    has_size = 1.0 if AD_SIZE_URL_RE.search(url_lower) else 0.0
    has_long_b64 = 1.0 if LONG_HEX_B64_RE.search(query) else 0.0
    has_uuid = 1.0 if UUID_RE.search(url_lower) else 0.0

    host_toks = [t for t in re.split(r"[^a-z0-9]+", host) if t]
    path_toks = [t for t in re.split(r"[^a-z0-9]+", path) if t]
    has_ad_tok = 1.0 if any(t in AD_TOKEN_EXACT for t in host_toks + path_toks) else 0.0
    norm_path = normalize_path_hashes(path)

    has_non_std_port = 1.0 if (port > 0 and port not in (80, 443)) else 0.0
    is_uncommon_high_port = 1.0 if (port >= 1024 and port not in (8080, 8443)) else 0.0
    is_websocket = 1.0 if (scheme in ("ws", "wss") or (resource_type or "").lower() == "websocket") else 0.0
    has_pop_redirect_path = 1.0 if POP_REDIRECT_PATH_RE.search(path) else 0.0
    has_random_alnum_host = 1.0 if any(is_random_alnum_host_label(p) for p in host_parts[:-1]) else 0.0

    numeric = [
        1.0 if is_third_party else 0.0,
        *rt_onehot,
        rt_other,
        min(math.log1p(len(url)) / 7.0, 2.0),
        min(len(host) / 50.0, 2.0),
        min(subdomain_count / 6.0, 2.0),
        min(len(path_segs) / 10.0, 2.0),
        min(math.log1p(len(path)) / 6.0, 2.0),
        min(len(query_keys) / 15.0, 2.0),
        min(math.log1p(len(query)) / 7.0, 2.0),
        min(shannon_entropy(host) / 5.0, 2.0),
        min(shannon_entropy(norm_path) / 5.0, 2.0),
        min(shannon_entropy(query_lower[:200]) / 5.0, 2.0),
        digit_ratio(host),
        digit_ratio(norm_path),
        1.0 if IPV4_RE.match(host) else 0.0,
        has_tracking,
        has_size,
        has_long_b64,
        has_uuid,
        1.0 if path.endswith(".js") or path.endswith(".mjs") else 0.0,
        1.0 if path.endswith((".jpg", ".jpeg", ".png", ".webp", ".avif", ".svg")) else 0.0,
        1.0 if path.endswith(".gif") or "pixel" in path or "1x1" in url_lower else 0.0,
        1.0 if scheme == "https" else 0.0,
        has_ad_tok,
        has_non_std_port,
        is_uncommon_high_port,
        is_websocket,
        has_pop_redirect_path,
        has_susp_redirect_query,
        has_random_alnum_host,
    ]
    assert len(numeric) == NUM_NET_FEATURES

    # URL hashed token + char 4-gram IDs (with content-hash normalization to prevent random hex collisions!)
    seen: set[int] = set()
    ids: list[int] = []

    def add(tok: str) -> bool:
        b = hash_bucket(tok, num_buckets)
        if b not in seen:
            seen.add(b)
            ids.append(b)
        return len(ids) >= 96

    if has_non_std_port:
        if add("port:nonstd"):
            return numeric, ids
        if add(f"port:{port}"):
            return numeric, ids
        if is_uncommon_high_port and add("port:high"):
            return numeric, ids
    if is_websocket and add("scheme:ws"):
        return numeric, ids

    for t in host_toks:
        if len(t) >= 2 and add("h:" + t[:32]):
            return numeric, ids
    for t in path_toks[:20]:
        if len(t) >= 2:
            tok_norm = "__hash__" if is_content_hash_token(t) else t[:32]
            if add("p:" + tok_norm):
                return numeric, ids
    for k in query_keys[:16]:
        if add("q:" + k[:24]):
            return numeric, ids
    # Host char 4-grams
    clean_host = host[:64]
    for i in range(0, max(0, len(clean_host) - 3)):
        if add("hg:" + clean_host[i : i + 4]):
            return numeric, ids
    # Hash-normalized path char 4-grams
    clean_path = norm_path[:80]
    for i in range(0, max(0, len(clean_path) - 3)):
        if add("pg:" + clean_path[i : i + 4]):
            return numeric, ids

    return numeric, ids
