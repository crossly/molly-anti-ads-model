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

NUM_DOM_FEATURES = 56
DOM_ATTR_BUCKETS = 16384
DOM_ATTR_DIM = 48
DOM_TEXT_BUCKETS = 24576
DOM_TEXT_DIM = 48

NUM_NET_FEATURES = 32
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
    "popunder", "banner", "banners", "sponsor", "sponsored", "promo", "promoted",
    "tracker", "tracking", "telemetry", "beacon", "pixel", "analytics", "metrics",
    "collect", "impression", "impressions", "clicktrack", "retarget", "rtb",
    "bidder", "bidswitch", "ssp", "dsp", "cpro", "pos", "tanx", "alimama",
    "eclick", "union", "pangle", "csj", "gdt", "miaozhen", "cnzz", "hm",
}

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
    for tok in WORD_SPLIT_RE.split(raw):
        if not tok or len(tok) < 2:
            continue
        b = hash_bucket("w:" + tok[:32], num_buckets)
        if b not in seen:
            seen.add(b)
            ids.append(b)
            if len(ids) >= max_ids:
                return ids
        if 4 <= len(tok) <= 24:
            for i in range(0, min(len(tok) - 2, 10)):
                gb = hash_bucket("g:" + tok[i : i + 3], num_buckets)
                if gb not in seen:
                    seen.add(gb)
                    ids.append(gb)
                    if len(ids) >= max_ids:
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
        clamp(float(rec.get("opacity") or 1.0), 0.0, 1.0),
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
    has_size = 1.0 if AD_SIZE_URL_RE.search(url_lower) else 0.0
    has_long_b64 = 1.0 if LONG_HEX_B64_RE.search(query) else 0.0
    has_uuid = 1.0 if UUID_RE.search(url_lower) else 0.0

    host_toks = [t for t in re.split(r"[^a-z0-9]+", host) if t]
    path_toks = [t for t in re.split(r"[^a-z0-9]+", path) if t]
    has_ad_tok = 1.0 if any(t in AD_TOKEN_EXACT for t in host_toks + path_toks) else 0.0
    norm_path = normalize_path_hashes(path)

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
        1.0 if (parsed.scheme or "").lower() == "https" else 0.0,
        has_ad_tok,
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
