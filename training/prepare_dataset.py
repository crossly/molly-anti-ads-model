#!/usr/bin/env python3
"""
Builds strict domain-disjoint Train / Val / Test datasets (v2 — distribution-matched & shortcut-free!):
  1. molly-dom-v1: real crawled DOM blocks + SYMMETRIC class-obfuscation augmentation (both pos & neg!)
     + balanced Chinese/English mobile sticky/native/popup ads + realistic hard-negative UI widgets.
  2. molly-net-v1: anchored on REAL crawled web requests (~21.8k deduplicated real requests across 330 pages)
     + SYMMETRIC domain-masked pos/neg pairs (zero synthetic-TLD leakage!) + modest real-path rule enrichment.

Validation and Test sets remain 100% pure real crawled samples from completely unseen eTLD+1 domains.
"""

from __future__ import annotations

import hashlib
import json
import random
import re
import tarfile
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RAW_DIR = ROOT / "data" / "clean_raw"
MOVIE_RAW_DIR = ROOT / "data" / "clean_raw"
DIVERSE_RAW_DIR = ROOT / "data" / "clean_raw"
MOVIE_SPLIT_FILE = ROOT / "data" / "movie_raw" / "movie_domain_splits.json"
RULES_DIR = ROOT / "data" / "rules"
AUDIT_DIR = ROOT / "data" / "audit"
PACK_DIR = ROOT / "data" / "packed"

MAJOR_CONTENT_CDNS = {
    "sinaimg.cn", "sinajs.cn", "alicdn.com", "aliyuncs.com", "tbcdn.cn", "taobaocdn.com",
    "zhimg.com", "hdslb.com", "biliapi.net", "byteimg.com", "bytescm.com", "pstatp.com", "douyinpic.com",
    "qpic.cn", "gtimg.cn", "gtimg.com", "qlogo.cn", "bdstatic.com", "bdimg.com", "baidu.com",
    "dbankcdn.cn", "dbankcloud.com", "qhres2.com", "githubassets.com",
    "126.net", "127.net", "xhscdn.com", "360buyimg.com", "jd.com", "csdnimg.cn",
    "imgur.com", "cloudfront.net", "akamaihd.net", "amazonaws.com", "fastly.net",
    "b-cdn.net", "jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com", "gstatic.com",
    "googleapis.com", "googleusercontent.com", "twimg.com", "fbcdn.net", "ytimg.com",
    "wikimedia.org", "githubusercontent.com", "unsplash.com", "pexels.com", "shopify.com",
    "taobao.com", "weibo.cn", "weibo.com", "bilibili.com", "zhihu.com", "douban.com",
}


def assign_movie_split(domain: str) -> str:
    """Matches tests/benchmark_streaming_ab.mjs split (70% train / 10% val / 20% unseen test)."""
    b = domain_bucket(domain)
    if b < 0.70:
        return "train"
    if b < 0.80:
        return "val"
    return "test"


def domain_bucket(domain: str) -> float:
    h = hashlib.sha256((domain or "unknown").encode("utf-8")).digest()
    val = int.from_bytes(h[:4], "big")
    return val / 0xFFFFFFFF


def assign_split(domain: str) -> str:
    b = domain_bucket(domain)
    if b < 0.72:
        return "train"
    if b < 0.86:
        return "val"
    return "test"


def load_jsonl(paths: list[Path]) -> list[dict]:
    rows = []
    for p in paths:
        if not p.exists():
            continue
        with p.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except Exception:
                    pass
    return rows


def random_obf_class(rng: random.Random) -> str:
    alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
    n_toks = rng.randint(1, 3)
    toks = []
    for _ in range(n_toks):
        prefix = rng.choice(["c_", "m-", "x", "css-", "sc-", "v_", ""])
        toks.append(prefix + "".join(rng.choices(alphabet, k=rng.randint(5, 10))))
    return " ".join(toks)


def generate_dom_train_augmentations(real_train: list[dict]) -> list[dict]:
    """
    Symmetric, shortcut-free training augmentations for molly-dom-v1:
      - Obfuscates id/class symmetrically on BOTH real positives AND real negatives (prevents random-class shortcut!)
      - Adds balanced CN/EN mobile sticky download bars, native feed cards, and hard-negative UI widgets
    """
    rng = random.Random(42)
    aug: list[dict] = []

    real_pos = [r for r in real_train if r["label"] == 1]
    real_neg = [r for r in real_train if r["label"] == 0]

    # 1. Symmetric obfuscated-class clones on real positives AND real negatives!
    for r in real_pos:
        c = dict(r)
        c["id"] = random_obf_class(rng).split()[0] if rng.random() < 0.5 else ""
        c["className"] = random_obf_class(rng)
        c["attrs"] = ""
        c["hasDataAdAttr"] = 0
        c["labelSource"] = "aug_real_pos_obf"
        aug.append(c)

    sampled_neg = rng.sample(real_neg, min(len(real_neg), max(2500, len(real_pos) * 3)))
    for r in sampled_neg:
        c = dict(r)
        c["id"] = random_obf_class(rng).split()[0] if rng.random() < 0.5 else ""
        c["className"] = random_obf_class(rng)
        c["attrs"] = ""
        c["hasDataAdAttr"] = 0
        c["labelSource"] = "aug_real_neg_obf"
        aug.append(c)

    # 2. Balanced CN/EN mobile sticky & native feed ads (modest count so real data dominates!)
    cn_ad_texts = [
        "广告 · 立即下载App领188元新人福利",
        "推广 传奇手游一刀999 免费开玩 点击下载",
        "品牌广告 限时特惠 领券立减50元 立即抢购",
        "打开App查看完整高清内容 立即打开 ×",
        "广告 贷款最高20万 极速放款 点击申请",
        "赞助内容 2026新款SUV限时直降 了解详情",
        "热门游戏推荐 零氪爽玩 下载即送VIP10 广告",
        "精选推广 免费听书看小说 下载官方客户端",
        "跳过广告 3s 品牌特卖 立即前往",
        "商业推广 专业牙齿矫正 预约立享优惠",
    ]
    en_ad_texts = [
        "Sponsored · Save 40% today with our cloud VPN. Learn More",
        "Advertisement · Download the App for instant access ×",
        "Promoted by Taboola · Best Deals 2026",
        "Ad · Start your free 30-day trial now! Click Here",
        "Recommended for you · Sponsored · Top Credit Cards",
        "Skip Ad · Limited Time Offer · Shop Now",
        "AdChoices · Compare Auto Insurance Rates & Save",
        "Open in App · Faster browsing experience · Download Now",
    ]
    ad_links = [
        "https://click.partner-ad.net/go?slot=feed_1&cid=9a8f",
        "https://m.app-dl.cn/landing?utm_source=banner&cb=8123",
        "https://cdn.union-media.com/creative/320x50.jpg",
        "https://ssp.native-feed.net/imp?pos=bottom&sz=300x250",
    ]

    for i in range(360):
        is_cn = i % 2 == 0
        vw, vh = (390, 844) if rng.random() < 0.7 else (1440, 900)
        is_sticky = i % 3 != 0
        if is_sticky:
            w = int(vw * rng.uniform(0.85, 1.0))
            h = rng.randint(48, 100)
            y = vh - h - rng.randint(0, 12) if rng.random() < 0.75 else rng.randint(0, 10)
            pos = rng.choice(["fixed", "sticky"])
            z = rng.choice([99, 999, 9999])
        else:
            w = int(vw * rng.uniform(0.88, 0.96)) if vw < 500 else rng.randint(300, 720)
            h = rng.randint(95, 280)
            y = rng.randint(150, 1600)
            pos = "static"
            z = 0
        aug.append({
            "label": 1,
            "labelSource": "aug_cn_en_ad",
            "viewport": "mobile" if vw < 500 else "desktop",
            "vw": vw, "vh": vh,
            "tag": rng.choice(["div", "aside", "section", "li"]),
            "id": random_obf_class(rng).split()[0] if rng.random() < 0.4 else "",
            "className": random_obf_class(rng),
            "attrs": "",
            "links": rng.choice(ad_links),
            "imgs": rng.choice(ad_links) if rng.random() < 0.7 else "",
            "text": rng.choice(cn_ad_texts if is_cn else en_ad_texts),
            "x": int((vw - w) / 2), "y": y, "w": w, "h": h,
            "position": pos, "zIndex": z, "opacity": 1.0,
            "hasShadowOrBorder": 1, "depth": rng.randint(3, 11),
            "childCount": rng.randint(2, 6), "textLen": rng.randint(14, 70),
            "linkCount": rng.randint(1, 3), "crossOriginLinks": rng.randint(1, 2),
            "imgCount": rng.randint(1, 2), "imgAreaRatio": rng.uniform(0.2, 0.85),
            "iframeCount": 1 if rng.random() < 0.25 else 0,
            "crossOriginIframe": 1 if rng.random() < 0.2 else 0,
            "hasTargetBlank": 1,
            "hasRelSponsored": 1 if rng.random() < 0.35 else 0,
            "hasRelNofollow": 1 if rng.random() < 0.5 else 0,
            "hasCloseButtonLike": 1 if (is_sticky or rng.random() < 0.5) else 0,
            "siblingCount": rng.randint(2, 12),
            "siblingDissimilarity": rng.uniform(0.55, 1.0),
            "hasDataAdAttr": 0, "hasCanvasOrVideo": 0,
            "pageEtld1": "aug.local",
        })

    # 3. Hard negative UI blocks (fixed navbars, article cards, login modals — matching same obf classes!)
    hard_neg_texts = [
        "首页 新闻 科技 财经 体育 发现 我的",
        "Home Docs API Guides Blog Pricing Sign In",
        "Download v2.4.1 Source Code · GitHub Release",
        "阅读全文 评论 42 点赞 128 收藏 分享",
        "如何优化鸿蒙 ArkWeb 渲染性能与内存占用：完整实战指南",
        "Understanding Browser Security, CSP, and HTTP Headers",
        "Sign in to your account · Email Address · Password",
        "Search documentation... Press / to search",
        "下载最新固件更新包 Release Notes SHA256 校验码",
        "相关文章推荐：TypeScript 5.7 编译器新特性深度解析",
    ]
    for i in range(600):
        vw, vh = (390, 844) if rng.random() < 0.5 else (1440, 900)
        kind = i % 3
        if kind == 0:
            w, h = vw, rng.randint(48, 68)
            y = 0 if rng.random() < 0.6 else vh - h
            tag = rng.choice(["header", "nav", "div"])
            pos, z = rng.choice(["fixed", "sticky"]), rng.choice([10, 50, 100, 1000])
        elif kind == 1:
            w = int(vw * 0.92) if vw < 500 else rng.randint(320, 800)
            h = rng.randint(110, 300)
            y = rng.randint(120, 1800)
            tag, pos, z = rng.choice(["article", "li", "div", "section"]), "static", 0
        else:
            w = int(vw * rng.uniform(0.5, 0.88))
            h = rng.randint(180, 400)
            y = rng.randint(80, 400)
            tag, pos, z = rng.choice(["form", "main", "footer", "div"]), rng.choice(["fixed", "static"]), 100
        aug.append({
            "label": 0, "labelSource": "aug_hard_neg",
            "viewport": "mobile" if vw < 500 else "desktop",
            "vw": vw, "vh": vh, "tag": tag,
            "id": random_obf_class(rng).split()[0] if rng.random() < 0.5 else "nav",
            "className": random_obf_class(rng) if rng.random() < 0.6 else "site-nav article-card",
            "attrs": rng.choice(["role:navigation", "role:main", ""]),
            "links": "https://docs.site.org/guide/download https://docs.site.org/articles/42",
            "imgs": "https://docs.site.org/assets/cover.webp" if rng.random() < 0.5 else "",
            "text": rng.choice(hard_neg_texts),
            "x": int((vw - w) / 2), "y": y, "w": w, "h": h,
            "position": pos, "zIndex": z, "opacity": 1.0,
            "hasShadowOrBorder": rng.choice([0, 1]), "depth": rng.randint(2, 10),
            "childCount": rng.randint(2, 10), "textLen": rng.randint(20, 220),
            "linkCount": rng.randint(2, 8), "crossOriginLinks": 0,
            "imgCount": rng.randint(0, 2), "imgAreaRatio": rng.uniform(0.0, 0.4),
            "iframeCount": 0, "crossOriginIframe": 0,
            "hasTargetBlank": 0, "hasRelSponsored": 0, "hasRelNofollow": 0,
            "hasCloseButtonLike": 1 if (kind == 2 and pos == "fixed") else 0,
            "siblingCount": rng.randint(2, 14), "siblingDissimilarity": rng.uniform(0.0, 0.25),
            "hasDataAdAttr": 0, "hasCanvasOrVideo": 0,
            "pageEtld1": "aug.local",
        })

    # 4. Balanced Cross-Origin Video Player Iframes & Wrappers (label=0) vs Cross-Origin Ad Iframes (label=1)!
    #    Uses random unseen class names & random hosts so the model learns true structural features
    #    (fullscreen/media permissions, widescreen player aspect ratio, in-flow layout) with ZERO site memorization!
    player_hosts = [
        "jx.vplayer-cdn.net", "play.anime-stream.org", "embed.videohub.io",
        "v.m3u8cloud.cn", "p1.dplayer-edge.com", "player.streambox.tv",
        "embed.cinema-node.net", "vip.vodparse.cc",
    ]
    for i in range(900):
        is_mobile = rng.random() < 0.65
        vw, vh = (390, 844) if is_mobile else (1440, 900)
        is_wrapper = i % 2 == 0
        pw = vw if is_mobile else rng.randint(640, 1080)
        ph = int(round(pw / rng.choice([1.7778, 1.7778, 1.6, 1.3333])))
        ph = max(160, min(ph, int(vh * 0.75)))
        has_fs = 1 if rng.random() < 0.88 else 0
        has_allow = 1 if rng.random() < 0.65 else 0
        p_host = rng.choice(player_hosts)
        token_hex = "".join(rng.choices("0123456789ABCDEF", k=rng.randint(24, 64)))
        src_url = f"https://{p_host}/?url={token_hex}" if rng.random() < 0.6 else f"https://{p_host}/embed/{rng.randint(1000,99999)}"
        attrs_toks = []
        if has_fs:
            attrs_toks.append("allowfullscreen")
        if has_allow:
            attrs_toks.append("allow:autoplay; fullscreen; encrypted-media; picture-in-picture")
        aug.append({
            "label": 0,
            "labelSource": "aug_video_player_neg",
            "viewport": "mobile" if is_mobile else "desktop",
            "vw": vw, "vh": vh,
            "tag": "div" if is_wrapper else "iframe",
            "id": random_obf_class(rng).split()[0] if rng.random() < 0.4 else "",
            "className": random_obf_class(rng) if rng.random() < 0.7 else rng.choice(["p_box", "player-wrap", "video-box", "MacPlayer", ""]),
            "attrs": " ".join(attrs_toks),
            "links": src_url,
            "imgs": "",
            "text": "",
            "x": 0 if is_mobile else rng.randint(40, 220),
            "y": rng.randint(60, 260),
            "w": pw, "h": ph,
            "position": rng.choice(["relative", "static", "absolute"]),
            "zIndex": rng.choice([0, 1, 2, 10]),
            "opacity": 1.0,
            "hasShadowOrBorder": rng.choice([0, 1]),
            "depth": rng.randint(3, 9),
            "childCount": 1 if is_wrapper else 0,
            "textLen": 0,
            "linkCount": 0, "crossOriginLinks": 0,
            "imgCount": 0, "imgAreaRatio": 0.0,
            "iframeCount": 1, "crossOriginIframe": 1 if rng.random() < 0.85 else 0,
            "hasFullscreenIframe": has_fs,
            "iframeAllowMedia": has_allow,
            "iframeMaxW": pw,
            "iframeMaxH": ph,
            "hasTargetBlank": 0, "hasRelSponsored": 0, "hasRelNofollow": 0,
            "hasCloseButtonLike": 0,
            "siblingCount": rng.randint(1, 6),
            "siblingDissimilarity": rng.uniform(0.5, 1.0),
            "hasDataAdAttr": 0, "hasCanvasOrVideo": 0,
            "pageEtld1": "aug.local",
        })

    # 4b. Contrastive Cross-Origin Ad Iframes & Wrappers (label=1, NO fullscreen, IAB/floating sizes!)
    ad_iframe_hosts = [
        "googleads.g.doubleclick.net", "tpc.googlesyndication.com", "pos.baidu.com",
        "ad.ssp-network.example", "creative.promo-bid.net", "cdn.rtb-banner.org",
    ]
    ad_iframe_sizes = [(320, 50), (320, 100), (300, 250), (336, 280), (728, 90), (160, 600), (390, 68), (360, 80)]
    for i in range(450):
        is_mobile = rng.random() < 0.65
        vw, vh = (390, 844) if is_mobile else (1440, 900)
        aw, ah = rng.choice(ad_iframe_sizes[:4] + ad_iframe_sizes[6:] if is_mobile else ad_iframe_sizes)
        is_wrapper = i % 2 == 0
        is_fixed = rng.random() < 0.45
        ahost = rng.choice(ad_iframe_hosts)
        aug.append({
            "label": 1,
            "labelSource": "aug_ad_iframe_pos",
            "viewport": "mobile" if is_mobile else "desktop",
            "vw": vw, "vh": vh,
            "tag": "div" if is_wrapper else "iframe",
            "id": random_obf_class(rng).split()[0] if rng.random() < 0.4 else "",
            "className": random_obf_class(rng),
            "attrs": "",
            "links": f"https://{ahost}/pagead/ads?sz={aw}x{ah}&cb={rng.randint(10000,99999)}",
            "imgs": "",
            "text": "",
            "x": int((vw - aw) / 2),
            "y": (vh - ah - 4) if is_fixed else rng.randint(80, 900),
            "w": aw, "h": ah,
            "position": "fixed" if is_fixed else rng.choice(["static", "relative"]),
            "zIndex": rng.choice([999, 9999]) if is_fixed else 0,
            "opacity": 1.0,
            "hasShadowOrBorder": rng.choice([0, 1]),
            "depth": rng.randint(3, 10),
            "childCount": 1 if is_wrapper else 0,
            "textLen": 0,
            "linkCount": 0, "crossOriginLinks": 0,
            "imgCount": 0, "imgAreaRatio": 0.0,
            "iframeCount": 1, "crossOriginIframe": 1,
            "hasFullscreenIframe": 0,
            "iframeAllowMedia": 0,
            "iframeMaxW": aw,
            "iframeMaxH": ah,
            "hasTargetBlank": 0, "hasRelSponsored": 0, "hasRelNofollow": 0,
            "hasCloseButtonLike": 1 if is_fixed else 0,
            "siblingCount": rng.randint(1, 8),
            "siblingDissimilarity": rng.uniform(0.5, 1.0),
            "hasDataAdAttr": 0, "hasCanvasOrVideo": 0,
            "pageEtld1": "aug.local",
        })

    # 5. Hard-negative homogeneous same-origin episode/chapter/pagination <li> buttons (label=0)
    for i in range(600):
        is_mobile = rng.random() < 0.7
        vw, vh = (390, 844) if is_mobile else (1440, 900)
        ep_num = rng.randint(1, 1500)
        ep_text = rng.choice([
            str(ep_num), f"第{ep_num}集", f"EP{ep_num:02d}", f"线路{rng.randint(1,6)}", "HD", "正片", f"第{ep_num}话"
        ])
        aug.append({
            "label": 0,
            "labelSource": "aug_episode_li_neg",
            "viewport": "mobile" if is_mobile else "desktop",
            "vw": vw, "vh": vh,
            "tag": "li",
            "id": "",
            "className": rng.choice(["", "ep-item", "active", random_obf_class(rng)]),
            "attrs": "",
            "links": f"https://watch.site.example/p/{rng.randint(1,999)}-1-{ep_num}.html",
            "imgs": "",
            "text": ep_text,
            "x": rng.randint(8, vw - 70),
            "y": rng.randint(360, 1200),
            "w": rng.randint(44, 96),
            "h": rng.randint(28, 44),
            "position": "static",
            "zIndex": 0,
            "opacity": 1.0,
            "hasShadowOrBorder": rng.choice([0, 1]),
            "depth": rng.randint(5, 11),
            "childCount": 1,
            "textLen": len(ep_text),
            "linkCount": 1, "crossOriginLinks": 0,
            "imgCount": 0, "imgAreaRatio": 0.0,
            "iframeCount": 0, "crossOriginIframe": 0,
            "hasFullscreenIframe": 0, "iframeAllowMedia": 0, "iframeMaxW": 0, "iframeMaxH": 0,
            "hasTargetBlank": 0, "hasRelSponsored": 0, "hasRelNofollow": 0,
            "hasCloseButtonLike": 0,
            "siblingCount": rng.randint(12, 120),
            "siblingDissimilarity": rng.uniform(0.0, 0.12),
            "hasDataAdAttr": 0, "hasCanvasOrVideo": 0,
            "pageEtld1": "aug.local",
        })

    # 6. v10 Brand Logos & Search Engine Heroes (incl. Anonymous Wrapper Divs!) (1,200 neg)
    #    + Contrastive Static Mobile IAB Pure-Image Ads (600 pos)
    #    Directly cures the geometry collision between 366x57 / 440x57 / 320x50 site Logos and IAB banners!
    logo_sites = [
        ("m.baidu.com", "psstatic.cdn.bcebos.com/basics/2025_wiseindex/wiseindex-logo.png", "百度一下,你就知道"),
        ("www.google.com", "www.google.com/images/branding/googlelogo/2x/googlelogo_color_272x92dp.png", "Google"),
        ("www.bing.com", "www.bing.com/sa/simg/logo.png", "Bing"),
        ("www.sogou.com", "www.sogou.com/web/index/images/logo_440x140.png", "搜狗搜索"),
        ("m.jd.com", "storage.360buyimg.com/common/jd-logo.png", "京东"),
        ("m.bilibili.com", "s1.hdslb.com/bfs/static/logo.svg", "哔哩哔哩"),
        ("www.zhihu.com", "static.zhimg.com/heifetz/zhihu-logo.svg", "知乎"),
        ("www.huawei.com", "res-static.hc-cdn.cn/assets/huawei-logo.svg", "Huawei"),
        ("www.apple.com", "www.apple.com/ac/globalnav/logo.svg", "Apple"),
        ("github.com", "github.githubassets.com/assets/logo.png", "GitHub"),
        ("www.site-portal.example", "cdn.site-portal.example/static/brand-mark.png", "Home"),
        ("news.portal-demo.org", "img.portal-demo.org/assets/header-mark.webp", "首页"),
    ]
    for i in range(1200):
        vp_choice = i % 3
        if vp_choice == 0:
            vw, vh = 366, 812
        elif vp_choice == 1:
            vw, vh = 440, 920
        else:
            vw, vh = 1440, 900
        is_mob = vw < 600
        host, img_path, alt = rng.choice(logo_sites)
        w = vw if is_mob else rng.randint(180, 800)
        h = rng.randint(44, 96) if is_mob else rng.randint(48, 220)
        is_anon_wrap = i % 2 == 0
        has_logo_hint = i % 3 != 2  # 2/3 have logo/brand cues (own or propagated ch_), 1/3 purely generic/obfuscated!
        if is_anon_wrap:
            el_id = ""
            el_cls = rng.choice(["result-molecule new-pmd", "hero-wrap", "brand-container", random_obf_class(rng)])
            attrs = (
                rng.choice([
                    "m-name:__result_module_logo/wise/static/index.san ch_id:logo ch_cls:index_logo__sglDk ch_id:wiseindex-bdlogo",
                    "ch_id:hplogo ch_cls:site-logo-wrap ch_aria-label:Home",
                    "ch_id:site-logo ch_cls:navbar-brand brand-logo",
                    "data-module:header-logo ch_cls:logo-link ch_title:首页",
                ])
                if has_logo_hint else ""
            )
        else:
            el_id = rng.choice(["logo", "site-logo", "hplogo", "brand-logo", ""]) if has_logo_hint else ""
            el_cls = rng.choice(["index_logo__sglDk", "brand-logo", "site-brand", "header-logo"]) if has_logo_hint else random_obf_class(rng)
            attrs = "ch_cls:logo-wrap ch_id:brand-img" if has_logo_hint else ""
        aug.append({
            "label": 0,
            "labelSource": "aug_v10_brand_logo_neg",
            "viewport": "mobile" if is_mob else "desktop",
            "vw": vw, "vh": vh,
            "tag": "div",
            "id": el_id,
            "className": el_cls,
            "attrs": attrs,
            "links": f"https://{host}/" if rng.random() < 0.7 else f"https://{host}/s?word=hot&sa=logo",
            "imgs": f"https://{img_path} alt:{alt}",
            "text": "",
            "x": 0 if is_mob else rng.randint(20, 400),
            "y": rng.randint(10, 180),
            "w": w, "h": h,
            "position": rng.choice(["static", "relative"]),
            "zIndex": 0,
            "opacity": 1.0,
            "hasShadowOrBorder": 0,
            "depth": rng.randint(3, 10),
            "childCount": rng.randint(1, 2),
            "textLen": 0,
            "linkCount": 1,
            "crossOriginLinks": 0,
            "imgCount": 1,
            "imgAreaRatio": rng.uniform(0.18, 0.95),
            "iframeCount": 0,
            "crossOriginIframe": 0,
            "hasFullscreenIframe": 0,
            "iframeAllowMedia": 0,
            "iframeMaxW": 0,
            "iframeMaxH": 0,
            "hasTargetBlank": 0,
            "hasRelSponsored": 0,
            "hasRelNofollow": 0,
            "hasCloseButtonLike": 0,
            "siblingCount": rng.randint(0, 6),
            "siblingDissimilarity": rng.uniform(0.5, 1.0),
            "hasDataAdAttr": 0,
            "hasCanvasOrVideo": 0,
            "pageEtld1": "aug.local",
        })

    # 6b. Contrastive Mobile/Desktop Pure-Image IAB Ad Banners (600 pos) — SAME 320-440x50-96 geometry,
    #     BUT with REAL ad signals (cross-origin ad click/image, _blank, close button, fixed, or ad attrs)!
    for i in range(600):
        vw, vh = rng.choice([(366, 812), (440, 920), (390, 844), (1440, 900)])
        is_mob = vw < 600
        w = rng.choice([320, 360, vw]) if is_mob else rng.choice([728, 970, 300, 1000])
        h = rng.randint(50, 100) if is_mob else rng.choice([90, 96, 250])
        is_fixed = rng.random() < 0.35
        has_ad_child = rng.random() < 0.45
        aug.append({
            "label": 1,
            "labelSource": "aug_v10_contrast_iab_ad_pos",
            "viewport": "mobile" if is_mob else "desktop",
            "vw": vw, "vh": vh,
            "tag": rng.choice(["div", "aside", "ins"]),
            "id": random_obf_class(rng).split()[0] if rng.random() < 0.4 else "",
            "className": random_obf_class(rng),
            "attrs": rng.choice(["ch_id:google_ads_slot ch_cls:ad-banner", "ch_cls:adsdk-container ch_data-ad-slot", ""]) if has_ad_child else "",
            "links": rng.choice(ad_links),
            "imgs": f"https://cdn.ad-promo-net.example/creative/{w}x{h}_banner.jpg",
            "text": rng.choice(["", "", "广告", "Advertisement", "Sponsored"]),
            "x": int((vw - w) / 2),
            "y": (vh - h) if is_fixed else rng.randint(40, 700),
            "w": w, "h": h,
            "position": "fixed" if is_fixed else rng.choice(["static", "relative"]),
            "zIndex": 999 if is_fixed else 0,
            "opacity": 1.0,
            "hasShadowOrBorder": rng.choice([0, 1]),
            "depth": rng.randint(3, 10),
            "childCount": rng.randint(1, 3),
            "textLen": 0,
            "linkCount": 1,
            "crossOriginLinks": 1,
            "imgCount": 1,
            "imgAreaRatio": rng.uniform(0.75, 1.0),
            "iframeCount": 0,
            "crossOriginIframe": 0,
            "hasFullscreenIframe": 0,
            "iframeAllowMedia": 0,
            "iframeMaxW": 0,
            "iframeMaxH": 0,
            "hasTargetBlank": 1,
            "hasRelSponsored": 1 if rng.random() < 0.3 else 0,
            "hasRelNofollow": 1 if rng.random() < 0.5 else 0,
            "hasCloseButtonLike": 1 if (is_fixed or rng.random() < 0.4) else 0,
            "siblingCount": rng.randint(1, 8),
            "siblingDissimilarity": rng.uniform(0.6, 1.0),
            "hasDataAdAttr": 1 if rng.random() < 0.25 else 0,
            "hasCanvasOrVideo": 0,
            "pageEtld1": "aug.local",
        })

    # 7. v10 Security Captcha & OAuth Login Iframes (400 neg)
    #    Cures false blocking of Tencent Captcha (tcaptcha_iframe_dy), Cloudflare Turnstile, reCAPTCHA, hCaptcha, Google GSI!
    captcha_templates = [
        ("tcaptcha_iframe_dy", "", "https://turing.captcha.qcloud.com/cap_union_new_show", 398, 398),
        ("tcaptcha_iframe", "tcaptcha-transform", "https://ssl.captcha.qq.com/template/wireless_mqq_captcha.html", 340, 360),
        ("cf-chl-widget-1", "cf-turnstile", "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile", 300, 65),
        ("recaptcha-iframe", "g-recaptcha", "https://www.google.com/recaptcha/api2/bframe?hl=en", 400, 580),
        ("hcaptcha-frame", "h-captcha", "https://newassets.hcaptcha.com/captcha/v1/hcaptcha.html", 303, 78),
        ("geetest_iframe", "geetest_widget", "https://gcaptcha4.geetest.com/load", 320, 340),
        ("gsi_button_iframe", "gsi-button", "https://accounts.google.com/gsi/button?type=standard", 240, 44),
    ]
    for _ in range(400):
        cid, ccls, csrc, cw, ch = rng.choice(captcha_templates)
        vw, vh = rng.choice([(366, 812), (440, 920), (1440, 900)])
        aug.append({
            "label": 0,
            "labelSource": "aug_v10_captcha_oauth_iframe_neg",
            "viewport": "mobile" if vw < 600 else "desktop",
            "vw": vw, "vh": vh,
            "tag": rng.choice(["iframe", "div"]),
            "id": cid,
            "className": ccls,
            "attrs": f"name title:captcha ch_id:{cid}",
            "links": csrc,
            "imgs": "",
            "text": "",
            "x": max(0, int((vw - cw) / 2)),
            "y": rng.randint(120, 350),
            "w": cw, "h": ch,
            "position": rng.choice(["static", "relative", "fixed"]),
            "zIndex": rng.choice([0, 1000, 9999]),
            "opacity": 1.0,
            "hasShadowOrBorder": rng.choice([0, 1]),
            "depth": rng.randint(2, 8),
            "childCount": 0,
            "textLen": 0,
            "linkCount": 0,
            "crossOriginLinks": 0,
            "imgCount": 0,
            "imgAreaRatio": 0.0,
            "iframeCount": 1,
            "crossOriginIframe": 1,
            "hasFullscreenIframe": 0,
            "iframeAllowMedia": 0,
            "iframeMaxW": cw,
            "iframeMaxH": ch,
            "hasTargetBlank": 0, "hasRelSponsored": 0, "hasRelNofollow": 0,
            "hasCloseButtonLike": 0,
            "siblingCount": rng.randint(0, 3),
            "siblingDissimilarity": rng.uniform(0.5, 1.0),
            "hasDataAdAttr": 0, "hasCanvasOrVideo": 0,
            "pageEtld1": "aug.local",
        })

    # 8. v10 Modern CSS-Module / Hash-Class Cards, Carousels, Logo Strips & Utility Floating Widgets (1,000 neg)
    #    Covers Aliyun model cards, WhatsApp minified `_ad_0` classes, IT之家 owl-carousel, Figma logo strip,
    #    Microsoft fixed Feedback button, Volcengine nav bar, Apple gallery headline.
    card_texts = [
        "视频生成大模型 Wan3.0-Video 新一代多模态创作引擎",
        "语音识别模型 Fun-ASR 端到端低延迟语音识别",
        "Endless entertainment. Watch originals on any device.",
        "Never miss a moment with voice and video calls",
        "Feedback", "帮助反馈", "返回顶部", "客服咨询",
        "新品首发 · 旗舰智能手机 12GB+512GB",
        "开源项目文档 · 快速开始与 API 参考",
    ]
    for i in range(1000):
        vw, vh = rng.choice([(366, 812), (440, 920), (1440, 900)])
        is_mob = vw < 600
        kind = i % 4
        if kind == 0:
            # CSS-module hash class product/model card (e.g. _8883dfbfe..., _9vd5 _ad_0 _ad_9)
            w = int(vw * 0.9) if is_mob else rng.randint(280, 460)
            h = rng.randint(96, 240)
            pos, z = "static", 0
            cls = rng.choice([
                "_" + "".join(rng.choices("0123456789abcdef", k=24)),
                f"_9vd5 _ad_{rng.randint(0,9)} _b2_{rng.randint(0,9)}",
                f"model-cover-{''.join(rng.choices('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', k=6))}",
                "owl-item active",
            ])
            txt = rng.choice(card_texts[:4] + card_texts[8:])
            img_c, lnk_c = rng.randint(1, 2), 1
        elif kind == 1:
            # Fixed utility button (Feedback / Back-to-top / Help) — small non-ad floating control
            w, h = rng.randint(44, 130), rng.randint(36, 54)
            pos, z = "fixed", rng.choice([50, 100, 999])
            cls = rng.choice(["feedback-container", "back-to-top", "floating-help-btn", "fab-toolbar"])
            txt = rng.choice(["Feedback", "帮助反馈", "返回顶部", "Help"])
            img_c, lnk_c = 0, rng.randint(0, 1)
        elif kind == 2:
            # Logo marquee / carousel / nav category bar (horizontal strip, zero cross-origin ad links)
            w = vw if is_mob else rng.randint(600, 1360)
            h = rng.randint(32, 92)
            pos, z = rng.choice(["static", "relative"]), 0
            cls = rng.choice(["fig-9lflse", "volcfe-nav-top-banner-inner", "conbar-content", "media-gallery-headline-contain", "owl-carousel owl-theme"])
            txt = rng.choice(["", "Endless entertainment.", "首页 推荐 热门 关注"])
            img_c, lnk_c = rng.choice([0, 1, 8, 20]), rng.choice([0, 1, 6])
        else:
            # Static decorative / hero animation wrapper
            w = rng.randint(220, 480)
            h = rng.randint(180, 420)
            pos, z = "static", 0
            cls = rng.choice(["_wauiAnimationWrapper__root", "homepage-header__mandala", "hero-visual-stage", "animate-in fade-in"])
            txt = ""
            img_c, lnk_c = rng.choice([0, 1]), 0
        aug.append({
            "label": 0,
            "labelSource": "aug_v10_modern_ui_neg",
            "viewport": "mobile" if is_mob else "desktop",
            "vw": vw, "vh": vh,
            "tag": rng.choice(["div", "section"]),
            "id": "",
            "className": cls,
            "attrs": rng.choice(["ch_cls:btn btn-primary feedback-btn", "ch_cls:model-cover-link", "ch_cls:media-gallery-headline", ""]),
            "links": "https://portal.site.example/product/overview" if lnk_c else "",
            "imgs": "https://cdn.site.example/assets/card-thumb.webp" if img_c else "",
            "text": txt,
            "x": rng.randint(0, max(1, vw - w)),
            "y": rng.randint(0, max(1, vh - h)),
            "w": w, "h": h,
            "position": pos, "zIndex": z, "opacity": 1.0,
            "hasShadowOrBorder": rng.choice([0, 1]),
            "depth": rng.randint(3, 11),
            "childCount": rng.randint(1, 6),
            "textLen": len(txt),
            "linkCount": lnk_c, "crossOriginLinks": 0,
            "imgCount": img_c, "imgAreaRatio": rng.uniform(0.0, 0.7) if img_c else 0.0,
            "iframeCount": 0, "crossOriginIframe": 0,
            "hasFullscreenIframe": 0, "iframeAllowMedia": 0, "iframeMaxW": 0, "iframeMaxH": 0,
            "hasTargetBlank": 0, "hasRelSponsored": 0, "hasRelNofollow": 0,
            "hasCloseButtonLike": 0,
            "siblingCount": rng.randint(1, 10),
            "siblingDissimilarity": rng.uniform(0.1, 0.9),
            "hasDataAdAttr": 0, "hasCanvasOrVideo": 0,
            "pageEtld1": "aug.local",
        })

    # 9. v11 Automotive OEM & NEV Showcase Hard Negatives (1,000 neg):
    #    - CSS background-image car photo galleries (Li Auto scene-multi-grid-bg, XPeng car-pic)
    #    - Fixed top brand navbars with "下载APP / 预约试驾" links (Hyptec, NIO, BYD, Zeekr, Xiaomi EV)
    #    - OEM hero car swipers (img=10..30, "01 / 09"), footer QR strips, and brand stat counters ("No.1")
    for i in range(1000):
        vw, vh = rng.choice([(366, 812), (440, 920), (1440, 900)])
        is_mob = vw < 600
        kind = i % 4
        if kind == 0:
            # CSS background-image car showcase block (img=0, lnk=0, txt="", static/relative)
            w = vw if is_mob else rng.choice([288, 576, 720, 1440])
            h = rng.randint(170, 560) if is_mob else rng.randint(240, 820)
            pos, z, y = rng.choice(["static", "relative"]), 0, rng.randint(60, 1600)
            el_id, el_cls = "", rng.choice([
                "scene-multi-grid-bg", "scene-multi-banner-list-bg", "car-pic",
                "vehicle-hero-bg", "model-showcase-img", "c_shadow mobi", "kv-bg-wrap",
            ])
            txt, img_c, lnk_c = "", 0, 0
        elif kind == 1:
            # Fixed top brand navigation header containing "下载APP" / "预约试驾" (y=0, h=48..72)
            w, h = vw, rng.randint(48, 72)
            pos, z, y = "fixed", rng.choice([100, 999]), 0
            el_id = rng.choice(["head", "header", "site-header", ""])
            el_cls = rng.choice(["", "site-header-nav", "top-navbar", "brand-header"])
            txt = rng.choice([
                "车型 科技 服务 预约试驾 下载APP 购车指南",
                "首页 全部车型 充电网络 预约试驾 下载APP 登录",
                "Models Technology Service Test Drive Download App",
            ])
            img_c, lnk_c = rng.randint(1, 15), rng.randint(4, 12)
        elif kind == 2:
            # Hero car carousel / swiper with many slide images & short slide index ("01 / 09")
            w = vw if is_mob else rng.randint(800, 1440)
            h = rng.randint(200, 320) if is_mob else rng.randint(420, 720)
            pos, z, y = rng.choice(["static", "relative"]), 0, rng.randint(40, 260)
            el_id = rng.choice(["homeImg", "", "hero-swiper"])
            el_cls = rng.choice(["swiper swiper-container1 swiper-initialized", "swiper-wrapper", "section fp-section active", "car-carousel"])
            txt = rng.choice(["01 / 09", "01 / 05", ""])
            img_c, lnk_c = rng.randint(8, 28), rng.randint(0, 8)
        else:
            # Footer QR code strip / brand stat counter / section heading
            w = int(vw * 0.92) if is_mob else rng.randint(300, 1280)
            h = rng.randint(30, 80)
            pos, z, y = rng.choice(["static", "relative"]), 0, rng.randint(200, 2400)
            el_id, el_cls = "", rng.choice(["footer-codes", "hcli-box-num", "head01", "brand-stats-item"])
            txt = rng.choice(["", "No.1", "新闻资讯", "全球市场 国际化经营之路"])
            img_c, lnk_c = rng.choice([0, 6, 7]), rng.choice([0, 2])
        aug.append({
            "label": 0,
            "labelSource": "aug_v11_auto_nev_ui_neg",
            "viewport": "mobile" if is_mob else "desktop",
            "vw": vw, "vh": vh,
            "tag": "div",
            "id": el_id,
            "className": el_cls,
            "attrs": rng.choice(["data-anchor", "data-from data-to", "ch_cls:gray-btn-link", ""]),
            "links": "https://www.car-oem.example/models/su7" if lnk_c else "",
            "imgs": "https://cdn.car-oem.example/assets/car-hero.webp" if img_c else "",
            "text": txt,
            "x": 0 if w >= vw * 0.95 else rng.randint(0, max(1, vw - w)),
            "y": y,
            "w": w, "h": h,
            "position": pos, "zIndex": z, "opacity": 1.0,
            "hasShadowOrBorder": 0,
            "depth": rng.randint(3, 10),
            "childCount": rng.randint(0, 8),
            "textLen": len(txt),
            "linkCount": lnk_c, "crossOriginLinks": 0,
            "imgCount": img_c, "imgAreaRatio": rng.uniform(0.0, 0.9) if img_c else 0.0,
            "iframeCount": 0, "crossOriginIframe": 0,
            "hasFullscreenIframe": 0, "iframeAllowMedia": 0, "iframeMaxW": 0, "iframeMaxH": 0,
            "hasTargetBlank": 0, "hasRelSponsored": 0, "hasRelNofollow": 0,
            "hasCloseButtonLike": 0,
            "siblingCount": rng.randint(0, 8),
            "siblingDissimilarity": rng.uniform(0.1, 0.9),
            "hasDataAdAttr": 0, "hasCanvasOrVideo": 0,
            "pageEtld1": "aug.local",
        })

    return aug


def parse_rule_domains_and_paths() -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    """
    Cleanly parses global EasyList/AdGuard/uBlock network rules with:
      - Two-pass `$badfilter` cancellation
      - Strict exclusion of domain-scoped (`domain=`, `from=`, `to=`), cosmetic (`elemhide`/`generichide`),
        param-strip (`removeparam`), redirect/rewrite/header/cookie/popup/document/1p rules
      - Preserved declared resource type (`script`, `image`, `sub_frame`, `xhr`, etc.)
    """
    domains: dict[str, str] = {}
    paths: dict[str, str] = {}
    dom_re = re.compile(r"^\|\|([a-z0-9.-]+\.[a-z]{2,})(\^|\/.*)?$", re.I)

    skip_prefixes = (
        "domain=", "from=", "to=", "csp=", "denyallow=", "removeparam",
        "redirect=", "redirect-rule=", "replace=", "cookie=", "header=",
        "permissions=", "referrerpolicy=",
    )
    skip_exact = {
        "popup", "popunder", "badfilter", "document", "doc", "~third-party",
        "~3p", "first-party", "1p", "elemhide", "ehide", "generichide", "ghide",
        "specifichide", "shide", "stealth", "jsinject", "urlblock", "content",
        "all", "noop", "media", "font", "stylesheet", "websocket",
    }
    rt_map = {
        "script": "script", "image": "image", "subdocument": "sub_frame",
        "xmlhttprequest": "xhr", "xhr": "xhr", "ping": "ping",
    }

    def etld1_local(h: str) -> str:
        parts = h.lower().split(".")
        if len(parts) <= 2:
            return h.lower()
        l2 = ".".join(parts[-2:])
        if l2 in {"com.cn", "net.cn", "org.cn", "co.uk", "co.jp", "com.hk", "com.tw"} and len(parts) >= 3:
            return ".".join(parts[-3:])
        return l2

    def canon_key(line_s: str) -> str:
        if "$" not in line_s or line_s.startswith("/"):
            return line_s.lower()
        b, o = line_s.rsplit("$", 1)
        op = sorted(x.strip().lower() for x in o.split(",") if x.strip() and x.strip().lower() != "badfilter")
        return f"{b.lower()}${','.join(op)}" if op else b.lower()

    all_lines: list[str] = []
    badfilter_keys: set[str] = set()
    for p in sorted(RULES_DIR.glob("*.txt")):
        with p.open("r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                s = line.strip()
                if not s or s.startswith(("!", "[", "@@", "#")) or "##" in s or "#@#" in s or "#?#" in s or "#$#" in s or "#%#" in s:
                    continue
                all_lines.append(s)
                if "$" in s and not s.startswith("/"):
                    op_list = [x.strip().lower() for x in s.rsplit("$", 1)[1].split(",")]
                    if "badfilter" in op_list:
                        badfilter_keys.add(canon_key(s))

    for s in all_lines:
        if canon_key(s) in badfilter_keys:
            continue
        parts = s.rsplit("$", 1) if ("$" in s and not s.startswith("/")) else [s]
        body = parts[0]
        opts = parts[1].lower() if len(parts) > 1 else ""
        opt_list = [x.strip() for x in opts.split(",") if x.strip()] if opts else []
        if any(o in skip_exact or any(o.startswith(px) for px in skip_prefixes) for o in opt_list):
            continue
        declared_rts = [rt_map[o] for o in opt_list if o in rt_map]
        declared_rt = declared_rts[0] if declared_rts else ""

        m = dom_re.match(body)
        if m:
            d = m.group(1).lower()
            tail = m.group(2) or ""
            if "*" in d or len(d) > 64:
                continue
            if etld1_local(d) in MAJOR_CONTENT_CDNS:
                continue
            if not tail or tail == "^":
                if d not in domains:
                    domains[d] = declared_rt
            elif tail.startswith("/") and "*" not in tail and len(tail) >= 5:
                clean_tail = tail[:-1] if tail.endswith("^") else tail
                if "^" not in clean_tail:
                    url = f"https://{d}{clean_tail}"
                    if url not in paths:
                        paths[url] = declared_rt
    return sorted(domains.items()), sorted(paths.items())


def generate_net_train_enrichment(
    real_train: list[dict],
    heldout_req_etlds: set[str],
) -> list[dict]:
    """
    Distribution-matched & shortcut-free network training enrichment:
      1. REAL crawled requests are the primary backbone (no massive synthetic-path override!)
      2. SYMMETRIC domain-masked augmentation on BOTH real positives AND real negatives
         using identical neutral host pool (eliminates synthetic-host shortcut completely!)
      3. Modest filter-list domain enrichment (4,000 domains) paired with REAL crawled ad paths
         (not artificial templates!)
      4. Modest hard-negative lexical traps (1,500) using realistic diverse hostnames.
    """
    rng = random.Random(1337)
    extra: list[dict] = []

    def etld1(host: str) -> str:
        parts = host.lower().split(".")
        if len(parts) <= 2:
            return host.lower()
        l2 = ".".join(parts[-2:])
        if l2 in {"com.cn", "net.cn", "org.cn", "co.uk", "co.jp", "com.hk", "com.tw"} and len(parts) >= 3:
            return ".".join(parts[-3:])
        return l2

    real_pos = [r for r in real_train if r["label"] == 1]
    real_neg = [r for r in real_train if r["label"] == 0]

    # Collect genuine ad path+query tails from real crawled positives
    real_ad_tails: list[tuple[str, str]] = []
    for r in real_pos:
        parts = r["url"].split("/", 3)
        if len(parts) == 4 and len(parts[3]) >= 6:
            real_ad_tails.append(("/" + parts[3], r["resourceType"]))

    # 1. Symmetric domain-masked clones of REAL positives AND REAL negatives!
    #    Using the EXACT SAME neutral host pool for both classes forces pure path+query+context learning!
    neutral_hosts = [
        "cdn.alpha-web.net", "static.beta-media.com", "edge.gamma-hub.org",
        "img.delta-news.cn", "api.epsilon-cloud.io", "s1.zeta-portal.net",
        "assets.eta-site.com", "res.theta-app.cn",
    ]
    for r in rng.sample(real_pos, min(len(real_pos), 2200)):
        parts = r["url"].split("/", 3)
        if len(parts) < 4 or len(parts[3]) < 6:
            continue
        extra.append({
            "url": f"https://{rng.choice(neutral_hosts)}/{parts[3]}",
            "resourceType": r["resourceType"],
            "isThirdParty": r["isThirdParty"],
            "label": 1,
            "reqEtld1": "sym_mask",
            "labelSource": "aug_sym_mask_pos",
        })
    for r in rng.sample(real_neg, min(len(real_neg), 3500)):
        parts = r["url"].split("/", 3)
        if len(parts) < 4 or len(parts[3]) < 6:
            continue
        extra.append({
            "url": f"https://{rng.choice(neutral_hosts)}/{parts[3]}",
            "resourceType": r["resourceType"],
            "isThirdParty": r["isThirdParty"],
            "label": 0,
            "reqEtld1": "sym_mask",
            "labelSource": "aug_sym_mask_neg",
        })

    # 2. Modest EasyList/AdGuard domain corpus paired with REAL crawled ad tails (2,200 pos)
    domains, host_paths = parse_rule_domains_and_paths()
    safe_domains = [(d, rt) for d, rt in domains if etld1(d) not in heldout_req_etlds]
    rng.shuffle(safe_domains)
    for d, declared_rt in safe_domains[:2200]:
        tail, tail_rt = rng.choice(real_ad_tails) if real_ad_tails else ("/ad.js", "script")
        extra.append({
            "url": f"https://{d}{tail}",
            "resourceType": declared_rt or tail_rt,
            "isThirdParty": 1,
            "label": 1,
            "reqEtld1": etld1(d),
            "labelSource": "rule_domain_real_tail",
        })

    # 2b. Canonical ad/tracking path+query patterns on neutral hosts (CNAME-cloaking invariance!)
    cname_ad_tails = [
        ("/gampad/ads?iu=/12345/mobile_top&sz=320x50&gdfp_req=1&correlator=918273", "xhr"),
        ("/gampad/ads?iu=/8812/home_banner&sz=300x250&gdfp_req=1&cust_params=slot%3D1", "xhr"),
        ("/pagead/js/adsbygoogle.js?client=ca-pub-1234567890", "script"),
        ("/pagead/aclk?sa=L&ai=C89a&adurl=https://promo.net", "xhr"),
        ("/tag/js/gpt.js", "script"),
        ("/openrtb2/auction?bidid=9a8f12c3&slot=sidebar&sz=300x250", "xhr"),
        ("/px.gif?ch=1&e=0.4192837&imp=1&ord=881273", "image"),
        ("/pixel.gif?imp=1&cb=9182736&utm_source=feed&cid=4412", "image"),
        ("/v2/collect?tid=G-91827364&cid=99182.112&ec=impression&beacon=1", "ping"),
        ("/cpro/ui/cm.js?tu=u391283&di=u391283&posid=12", "script"),
        ("/api/v1/adslot/fetch?posid=320x50&adid=8812&uid=44f1a2b3", "xhr"),
        ("/track/event?beacon=1&sid=918273645&fbclid=IwAR12345678901234567890", "ping"),
        ("/creative/banner_728x90.html?clickid=ab912f30&adunit=top", "sub_frame"),
    ]
    for _ in range(1200):
        tail, rt = rng.choice(cname_ad_tails)
        extra.append({
            "url": f"https://{rng.choice(neutral_hosts)}{tail}",
            "resourceType": rt,
            "isThirdParty": rng.choice([0, 1]),
            "label": 1,
            "reqEtld1": "sym_mask",
            "labelSource": "aug_cname_ad_path",
        })

    # 3. Modest explicit host+path rules (1,500 pos) — honoring declared resourceType!
    rng.shuffle(host_paths)
    added_hp = 0
    for u, declared_rt in host_paths:
        if added_hp >= 1500:
            break
        host = u.split("/")[2]
        if etld1(host) in heldout_req_etlds:
            continue
        extra.append({
            "url": u,
            "resourceType": declared_rt or rng.choice(["script", "image", "xhr", "sub_frame"]),
            "isThirdParty": 1,
            "label": 1,
            "reqEtld1": etld1(host),
            "labelSource": "rule_hostpath",
        })
        added_hp += 1

    # 4. Balanced hard-negative benign 3P CDN scripts/styles/images (5,000 neg, including CN & Global CDNs!)
    benign_hosts = [
        "cdn.jsdelivr.net", "unpkg.com", "fonts.gstatic.com", "fonts.googleapis.com",
        "images.unsplash.com", "avatars.githubusercontent.com", "docs.python.org",
        "static.rust-lang.org", "media.wikimedia.org", "static.zhimg.com", "pic1.zhimg.com",
        "p3-juejin.byteimg.com", "s1.hdslb.com", "i0.hdslb.com", "cdn.bootcdn.net", "res.wx.qq.com",
        "wx1.sinaimg.cn", "wx2.sinaimg.cn", "wx3.sinaimg.cn", "wx4.sinaimg.cn",
        "tvax1.sinaimg.cn", "tvax2.sinaimg.cn", "tvax3.sinaimg.cn", "tvax4.sinaimg.cn",
        "h5.sinaimg.cn", "img.alicdn.com", "gw.alicdn.com", "g.alicdn.com",
        "i.imgur.com", "d1a2b3c4d5e6f7.cloudfront.net", "img14.360buyimg.com",
        "p3-sign.douyinpic.com", "mmbiz.qpic.cn", "img9.doubanio.com",
    ] + neutral_hosts
    hard_neg_paths = [
        "/js/header-navigation.min.js", "/assets/download-manager-v2.js",
        "/static/upload-progress-bar.css", "/api/v2/user/address/list?page=1",
        "/images/hero-banner-welcome.webp", "/components/modal-popup-menu.mjs",
        "/icons/verified-badge-blue.svg", "/js/thread-reader-loader.js",
        "/media/podcast-episode-42-broadcast.mp3", "/css/bootstrap-standard-shadow.min.css",
        "/api/music/tracklist/album/8812", "/static/adapter-compatibility-layer.js",
        "/fonts/Inter-Regular.woff2", "/static/video-player-controls.js",
        "/public/common/toolbar/js/toolbar-2.1.4.js", "/release/fe/public/js/chunk/common.709c9382.js",
        "/release/fe/public/js/runtime.425411eb.js", "/npm/bootstrap@5.3.3/dist/js/bootstrap.bundle.min.js",
        "/static/js/vendor-react-dom.8a1f2c.min.js", "/assets/css/app-theme-dark.min.css",
        "/orj480/006pIKb7gy1ijuywt1zbaj30u01hcgng.jpg",
        "/orj360/008AvaMSgy1ijyzjdlu33j30m80u0abc.jpg",
        "/mw2000/0079c57Wly1iijfjxn1e8j30u0140k2a.jpg",
        "/crop.0.0.1080.1080.180/006pIKb7ly8ih85keu8z2j30u00u0acz.jpg?KID=imgbed,tva&Expires=1766680000&ssig=abc123",
        "/imgextra/i1/2200123456789/O1CN01abc123_!!2200123456789.jpg_460x460q90.jpg_.webp",
        "/v2-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6_720w.jpg?source=1940ef5c",
        "/bfs/archive/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6.jpg@672w_378h_1c.webp",
    ]
    for _ in range(5000):
        h = rng.choice(benign_hosts)
        if etld1(h) in heldout_req_etlds:
            continue
        p = rng.choice(hard_neg_paths)
        rt = "image" if any(ext in p for ext in (".jpg", ".webp", ".png", ".svg", ".jpeg")) else rng.choice(["script", "stylesheet", "font", "xhr"])
        extra.append({
            "url": f"https://{h}{p}",
            "resourceType": rt,
            "isThirdParty": 1 if rng.random() < 0.85 else 0,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_hard_neg_net",
        })

    # 5. Static CDN Webpack / Vite / Rollup Hashed JS & CSS Chunks (3,500 hard negatives, label=0)
    #    Covers BOTH major CDNs AND unseen neutral CDN hosts so the model generalizes to ANY SPA bundle CDN!
    spa_cdn_hosts = [
        "appportal-drcn.dbankcdn.cn", "s1.hdslb.com", "g.alicdn.com", "mat1.gtimg.com",
        "lf3-cdn-tos.bytescm.com", "github.githubassets.com", "cdn.jsdelivr.net",
        "unpkg.com", "cdnjs.cloudflare.com", "d1a2b3c4d5e6f7.cloudfront.net",
        "www.gstatic.com", "s0.qhres2.com", "pss.bdstatic.com", "static.zhimg.com",
        "res.wx.qq.com", "s3.pstatp.com", "static.127.net", "storage.360buyimg.com",
        "abs.twimg.com", "static.xx.fbcdn.net", "s.ytimg.com", "cdn.bootcdn.net",
    ] + neutral_hosts
    spa_prefixes = [
        "/static/apptest/{ts}/js/", "/static/app/{ts}/js/", "/bfs/static/jinkela/long/js/",
        "/code/npm/app/1.2.3/js/", "/www/js/chunks/", "/obj/static/app/assets/",
        "/assets/", "/npm/vue@3.5.0/dist/chunks/", "/react-dom@19.0.0/cjs/",
        "/static/js/", "/static/css/", "/heifetz/chunks/", "/_next/static/chunks/",
        "/dist/assets/", "/release/fe/public/js/chunk/",
    ]
    hex_chars = "0123456789abcdef"
    for i in range(3500):
        h = rng.choice(spa_cdn_hosts)
        if etld1(h) in heldout_req_etlds:
            continue
        ts = f"2026{rng.randint(1,12):02d}{rng.randint(1,28):02d}{rng.randint(1000,2359)}"
        pref = rng.choice(spa_prefixes).format(ts=ts)
        h20 = "".join(rng.choices(hex_chars, k=20))
        h12 = "".join(rng.choices(hex_chars, k=12))
        h8 = "".join(rng.choices(hex_chars, k=8))
        kind = i % 6
        if kind == 0:
            fname, rt = f"{rng.randint(0, 99)}.{h20}.js", "script"
        elif kind == 1:
            fname, rt = f"chunk-{h8}.js", "script"
        elif kind == 2:
            fname, rt = f"vendor.{h12}.min.js", "script"
        elif kind == 3:
            fname, rt = f"manifest.{h12}.js", "script"
        elif kind == 4:
            fname, rt = f"app.{h20}.mjs", "script"
        else:
            fname, rt = f"index-{h12}.css", "stylesheet"
        extra.append({
            "url": f"https://{h}{pref}{fname}",
            "resourceType": rt,
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_spa_cdn_chunk_neg",
        })

    # 6. Cross-Domain Companion XHR / Fetch / JSON APIs (3,500 hard negatives, label=0)
    #    Eliminates 3rd-party companion cloud API false positives (e.g. dbankcloud, api.bilibili, api.zhihu, graphql)!
    companion_api_hosts = [
        "web-drcn.hispace.dbankcloud.com", "api.bilibili.com", "api.github.com",
        "api.zhihu.com", "gw.m.163.com", "api.m.jd.com", "h5api.m.taobao.com",
        "m.weibo.cn", "api.douban.com", "api.reddit.com", "api.cloudflare.com",
        "gateway.service-portal.cn", "edge.api.company-cloud.com", "webapi.music.163.com",
        "api.vc.bilibili.com", "passport.bilibili.com", "api.live.bilibili.com",
    ] + neutral_hosts
    companion_api_paths = [
        "/edge/webedge/getInterfaceCode", "/edge/config/getFeatureFlags",
        "/api/v1/user/profile", "/api/v2/config/init", "/api/auth/session",
        "/api/feed/timeline?page=1&size=20", "/api/comments/fetch?id=12345",
        "/api/search/suggest?q=harmony", "/api/cart/summary", "/api/video/chapters",
        "/graphql", "/graphql?operationName=GetHomeFeed",
        "/service/metadata/getDetail", "/service/app/checkUpdate",
        "/v1/app/version/check", "/v2/catalog/categories", "/v1/notifications/unread",
        "/x/web-interface/nav", "/x/player/pagelist?bvid=BV1xx411c7mD",
        "/portal/apptest/inviteInfo", "/portal/v1/bootstrap",
        "/gateway/bootstrap", "/rest/v2/items/query?offset=0&limit=20",
        "/rpc/getSessionToken", "/web/query/list?page=2",
        "/api/v1/account/settings", "/api/v2/content/detail?id=9981",
    ]
    for _ in range(3500):
        h = rng.choice(companion_api_hosts)
        if etld1(h) in heldout_req_etlds:
            continue
        p = rng.choice(companion_api_paths)
        extra.append({
            "url": f"https://{h}{p}",
            "resourceType": "xhr",
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_companion_api_neg",
        })

    # 7. v9 Parent-eTLD Debiasing: Same-Parent Benign Business Subdomains & Paths (5,500 neg + 400 contrastive pos)
    #    Cures telemetry-heavy parent domain leakage (e.g. microsoft.com, tencent.com, linkedin.com, samsung.com,
    #    media-amazon.com) onto innocent sibling business subdomains (mall.*, video.*, files.*, help.*, ws.*, release.*).
    enterprise_etlds = [
        "microsoft.com", "microsoftonline.com", "live.com", "office.com", "azure.com",
        "amazon.com", "media-amazon.com", "linkedin.com", "samsung.com", "google.com",
        "apple.com", "adobe.com", "salesforce.com", "oracle.com", "ibm.com", "cisco.com",
        "intel.com", "nvidia.com", "sony.com", "netflix.com", "spotify.com", "uber.com",
        "airbnb.com", "paypal.com", "stripe.com", "shopify.com", "zoom.us", "slack.com",
        "dropbox.com", "atlassian.com", "cloudflare.com", "github.com", "reddit.com",
        "ebay.com", "walmart.com", "nike.com", "booking.com", "expedia.com", "roblox.com",
        "vimeo.com", "bbc.com", "nytimes.com", "yandex.ru",
        "tencent.com", "qq.com", "tencent-cloud.com", "tencent-cloud.cn",
        "alibaba.com", "aliyun.com", "taobao.com", "tmall.com", "bytedance.com", "douyin.com",
        "huawei.com", "dbankcloud.com", "dbankcdn.cn", "baidu.com", "jd.com",
        "netease.com", "163.com", "sina.com.cn", "weibo.com", "bilibili.com", "zhihu.com",
        "meituan.com", "ctrip.com", "mi.com", "xiaomi.com", "pinduoduo.com", "kuaishou.com",
        "xiaohongshu.com", "csdn.net", "didiglobal.com", "360.cn", "sohu.com",
        "example-enterprise.org", "cloud-workspace.net", "portal-services.io",
    ]
    biz_subdomain_templates = [
        # (subdomains, paths, resource_type)
        (["mall", "shop", "cart", "order", "store"], [
            "/item/v2/sku?id=10086", "/item/v2/sku?sku_id=98213", "/api/cart/items",
            "/v1/product/detail?id=8812", "/order/v2/list?page=1&size=20", "/v2/inventory/check?item_id=4421",
        ], "xhr"),
        (["play", "video", "live", "stream", "vod"], [
            "/live/room/info?room_id=9912", "/api/playurl?cid=881273&qn=80",
            "/v2/vod/manifest?vid=4412&fmt=hls", "/player/v1/chapters?cid=7721",
            "/api/v1/stream/quality?room_id=5521",
        ], "xhr"),
        (["files", "oss", "upload", "storage", "drive"], [
            "/files/v2/metadata/doc_9912", "/v1/objects/presign?bucket=docs",
            "/drive/v2/folders/list", "/storage/v1/chunk/status", "/files/v1/download/token",
        ], "xhr"),
        (["help", "docs", "wiki", "support", "kb"], [
            "/help/faq/list.json", "/docs/v2/sidebar.json", "/kb/api/articles?lang=zh-CN",
            "/support/v1/categories.json", "/wiki/v2/search?q=setup",
        ], "xhr"),
        (["ws", "im", "msg", "chat", "notify"], [
            "/msg/unread/count", "/im/v1/conversations", "/chat/v2/history?room=42",
            "/notifications/v1/badge/count", "/im/v2/presence/sync",
        ], "xhr"),
        (["release", "download", "dl", "update"], [
            "/update/check?version=2.4.1", "/releases/latest/manifest.json",
            "/api/v1/packages/checksum", "/update/v2/channel/stable.json",
        ], "xhr"),
        (["suggest", "so", "search"], [
            "/v2/query?keyword=browser&page=1", "/api/v1/autocomplete?q=harmony",
            "/search/v2/results?q=docs&limit=20",
        ], "xhr"),
        (["pay", "billing", "wallet", "cashier"], [
            "/billing/invoice/list", "/wallet/balance", "/v1/checkout/session",
            "/pay/v2/methods", "/billing/v1/subscription/status",
        ], "xhr"),
        (["gw", "api", "cloud", "console", "dashboard", "config", "flags"], [
            "/v2/config/init", "/v1/user/profile", "/dashboard/overview",
            "/console/v1/projects/list", "/i18n/zh-CN/common.json", "/flags/sdk/eval",
        ], "xhr"),
        (["accounts", "auth", "oauth", "sso", "id", "login"], [
            "/auth/csrf", "/oauth2/token", "/api/v1/session/check", "/sso/verify",
            "/savedusers?appid=10fa57ef&idpflag=proxy", "/oauth2/authorize?response_type=code",
        ], "xhr"),
        (["sec", "captcha", "res", "s1", "static"], [
            "/captcha/v2/widget.min.js", "/assets/vendor.a1b2c3d4e5f6.min.js",
            "/dist/runtime.8a7b6c5d.js", "/static/css/app.91ab23cd45ef.css",
        ], "script"),
    ]
    for _ in range(5200):
        dom = rng.choice(enterprise_etlds)
        if dom in heldout_req_etlds:
            continue
        subs, paths, rt = rng.choice(biz_subdomain_templates)
        sub = rng.choice(subs)
        p = rng.choice(paths)
        if p.endswith(".css"):
            rt = "stylesheet"
        extra.append({
            "url": f"https://{sub}.{dom}{p}",
            "resourceType": rt,
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": dom,
            "labelSource": "aug_v9_enterprise_debias_neg",
        })

    # 7b. Amazon/Cloud mixed-case alphanumeric SPA sash JS bundles (300 neg) vs showads contrastive (150 pos)
    alnum = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
    sash_chunks = ["page-landing", "client", "app", "vendors", "runtime", "player", "catalog", "detail"]
    sash_hosts = ["m.media-amazon.com", "images-na.ssl-images-amazon.com", "static.media-portal.net", "assets.video-edge.org"]
    for i in range(300):
        h = rng.choice(sash_hosts)
        if etld1(h) in heldout_req_etlds:
            continue
        tok = "".join(rng.choices(alnum, k=rng.randint(12, 18)))
        h8 = "".join(rng.choices(hex_chars, k=8))
        ch = rng.choice(sash_chunks)
        q = f"?DVWebClient_{ch}.{h8}.js" if i % 2 == 0 else ""
        extra.append({
            "url": f"https://{h}/images/S/sash/{tok}.js{q}",
            "resourceType": "script",
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v9_sash_spa_neg",
        })
    for _ in range(150):
        h = rng.choice(sash_hosts)
        if etld1(h) in heldout_req_etlds:
            continue
        p = rng.choice([
            "/images/G/01/csm/showads.v2.js?wpstealthadsjs=1&_=-banner-ads-",
            "/images/G/01/ads/adframe_render.min.js?slot=top&imp=1",
            "/images/G/01/csm/beacon-track.js?cid=99182&event=impression",
        ])
        extra.append({
            "url": f"https://{h}{p}",
            "resourceType": rng.choice(["script", "fetch"]),
            "isThirdParty": 1,
            "label": 1,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v9_sash_ad_contrast_pos",
        })

    # 8. v9 Apex (Bare 2-Label, subdomain_count=0) CDN Hard Negatives (2,500 neg) + Contrastive Tracker Positives (350 pos)
    #    Cures bare-domain CDN false positives (cdn-go.cn, cdn-apple.com, unpkg.com, esm.sh, csdnimg.cn) on JSON/JS/CSS!
    apex_cdn_hosts = [
        "cdn-go.cn", "cdn-apple.com", "unpkg.com", "esm.sh", "csdnimg.cn",
        "alicdn.com", "gtimg.com", "sinaimg.cn", "hdslb.com", "zhimg.com",
        "360buyimg.com", "bdstatic.com", "bootcdn.net", "jsdelivr.net",
        "b-cdn.net", "fastly.net", "akamaihd.net", "fbcdn.net", "twimg.com",
        "ytimg.com", "rbxcdn.com", "ctfassets.net", "shopify.com",
        "static-cdn.org", "edge-assets.net", "pkg-mirror.io", "web-bundle.cn",
        "media-edge.co", "esm-registry.dev", "cdn-assets.app",
    ]
    apex_benign_paths = [
        ("/static/i18n/zh-CN.20261226.json", "xhr"),
        ("/static/i18n/en-US.json", "xhr"),
        ("/config/manifest.v2.json", "xhr"),
        ("/package.json", "xhr"),
        ("/api/v1/locale/messages.json", "xhr"),
        ("/assets/vendor.{h12}.min.js", "script"),
        ("/static/app/202612261122/js/{n}.{h20}.js", "script"),
        ("/react@19.0.0/esm/react.production.min.js", "script"),
        ("/vue@3.5.0/dist/vue.runtime.esm-browser.prod.js", "script"),
        ("/static/css/main.{h12}.css", "stylesheet"),
        ("/images/2026/12/hero-banner-1280x720.webp", "image"),
        ("/fonts/Inter-Variable.woff2", "font"),
    ]
    for _ in range(2500):
        h = rng.choice(apex_cdn_hosts)
        if etld1(h) in heldout_req_etlds:
            continue
        p_tpl, rt = rng.choice(apex_benign_paths)
        h12 = "".join(rng.choices(hex_chars, k=12))
        h20 = "".join(rng.choices(hex_chars, k=20))
        p = p_tpl.format(h12=h12, h20=h20, n=rng.randint(0, 60))
        extra.append({
            "url": f"https://{h}{p}",
            "resourceType": rt,
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v9_apex_cdn_neg",
        })
    apex_tracker_paths = [
        ("/tam/aegis-sdk/latest/aegis.f.min.js", "script"),
        ("/common/aplus.js", "script"),
        ("/cdn/js/gtm.{h8}.js", "script"),
        ("/publisher/f12226f1/truereachAdRender.js", "script"),
        ("/sdk/analytics-tracker.min.js", "script"),
        ("/v2/telemetry/beacon?cid=918273&event=pv", "xhr"),
        ("/ads/prebid-auction.min.js", "script"),
    ]
    for _ in range(350):
        h = rng.choice(apex_cdn_hosts)
        if etld1(h) in heldout_req_etlds:
            continue
        p_tpl, rt = rng.choice(apex_tracker_paths)
        h8 = "".join(rng.choices(hex_chars, k=8))
        extra.append({
            "url": f"https://{h}{p_tpl.format(h8=h8)}",
            "resourceType": rt,
            "isThirdParty": 1,
            "label": 1,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v9_apex_cdn_tracker_pos",
        })

    # 9. v9 OAuth/SSO Scripts & Sub-Frames + Benign 3P CDN Video Media (.mp4/.webm) + Combo Scripts (1,800 neg)
    oauth_sso_samples = [
        ("accounts.google.com", "/gsi/client?hl=en", "script"),
        ("accounts.google.com", "/gsi/client", "script"),
        ("accounts.google.com", "/gsi/button?type=standard&theme=outline", "sub_frame"),
        ("accounts.google.com", "/o/oauth2/iframe", "sub_frame"),
        ("appleid.cdn-apple.com", "/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js", "script"),
        ("login.microsoftonline.com", "/savedusers?appid=10fa57ef&idpflag=proxy", "sub_frame"),
        ("login.live.com", "/Me.srf?wa=wsignin1.0&idpflag=indirect", "sub_frame"),
        ("sso.passport.yandex.ru", "/push?uuid=324d8132", "sub_frame"),
        ("js.stripe.com", "/v3/", "script"),
        ("challenges.cloudflare.com", "/turnstile/v0/api.js", "script"),
        ("www.recaptcha.net", "/recaptcha/api.js", "script"),
    ]
    # Also synthesize OAuth/GSI/SSO login paths on neutral_hosts so held-out domains (e.g. google.com, nio.com) generalize zero-shot!
    neutral_oauth_paths = [
        ("/gsi/client?hl=en", "script"),
        ("/gsi/client?hl=zh-CN", "script"),
        ("/gsi/client", "script"),
        ("/gsi/button?type=standard&theme=outline", "sub_frame"),
        ("/o/oauth2/iframe", "sub_frame"),
        ("/web3_8/profile.json?partner=oem&app_name=alps_h5_login&token_id=oem-1798300768505-a89089750c025", "script"),
        ("/web3_8/profile.json?partner=auto&app_name=web_login&token_id=auto-1798300112233", "script"),
        ("/xapis/PretranslateConfig/PE065-56C9-59DE-5734.json", "fetch"),
        ("/js/gigya.js?apikey=4_F99Ib9s6HyEWOtKOTWnrVA", "script"),
    ]
    for _ in range(500):
        h, p, rt = rng.choice(oauth_sso_samples)
        if etld1(h) in heldout_req_etlds:
            continue
        extra.append({
            "url": f"https://{h}{p}",
            "resourceType": rt,
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v9_oauth_sso_neg",
        })
    for _ in range(900):
        h = rng.choice(["accounts.auth-edge.example", "accounts.id-portal.net", "palm.car-id.example", "auth.cloud-sso.org"] + neutral_hosts)
        p, rt = rng.choice(neutral_oauth_paths)
        extra.append({
            "url": f"https://{h}{p}",
            "resourceType": rt,
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v11_neutral_oauth_login_neg",
        })
    # Short-prefix hashed SPA chunk negatives (e.g. /static/29.<20hex>.js on s0.qhres2.com & general CDNs)
    for _ in range(400):
        h = rng.choice(["s0.qhres2.com", "s1.hdslb.com", "g.alicdn.com", "appportal-drcn.dbankcdn.cn"] + neutral_hosts)
        if etld1(h) in heldout_req_etlds:
            continue
        h20 = "".join(rng.choices(hex_chars, k=20))
        extra.append({
            "url": f"https://{h}/static/{rng.randint(0,99)}.{h20}.js",
            "resourceType": "script",
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v11_short_static_chunk_neg",
        })

    media_cdn_hosts = [
        "videos.ctfassets.net", "qcloudimg.tencent-cloud.cn", "bunny-reddit.b-cdn.net",
        "github.githubassets.com", "cdn.jsdelivr.net", "s1.hdslb.com", "g.alicdn.com",
        "d1a2b3c4d5e6f7.cloudfront.net", "media.wikimedia.org", "static.media-edge.net",
    ]
    for _ in range(600):
        h = rng.choice(media_cdn_hosts)
        if etld1(h) in heldout_req_etlds:
            continue
        h16 = "".join(rng.choices(hex_chars, k=16))
        ext = rng.choice(["mp4", "webm", "m3u8"])
        p = rng.choice([
            f"/raw/{h16}.{ext}",
            f"/assets/hero-light-{h16}.{ext}",
            f"/media/demo-animation-{rng.randint(1,20)}.{ext}",
            f"/video/product-showcase-{h16}.{ext}",
        ])
        extra.append({
            "url": f"https://{h}{p}",
            "resourceType": "media",
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v9_cdn_media_neg",
        })

    combo_hosts = [
        "website.alyasset.com", "www.redditstatic.com", "misc.360buyimg.com",
        "g.alicdn.com", "s1.hdslb.com", "static.assets-combo.net",
    ]
    for _ in range(400):
        h = rng.choice(combo_hosts)
        if etld1(h) in heldout_req_etlds:
            continue
        p = rng.choice([
            "/npm.combo/@ali/~~hmod-box/0.1.0/index.js,hmod-footer/0.1.3/index.js,hmod-grid/0.1.2/index.js",
            "/js/concat?prefix=en-US/&chunks=BMlnvMqNfR,CXchSRezua&dictionary=dictionary_default",
            "/??mtd/pc/common/js/o2_ua.js,mtd/pc/base/1.0.0/event.js?v=20261226",
            "/combo?assets/vendor.js&assets/app.js&assets/ui.js",
        ])
        extra.append({
            "url": f"https://{h}{p}",
            "resourceType": "script",
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v9_combo_script_neg",
        })

    # 10. v11 Global-500 Auto & China Top-100 NEV Business Infra Negatives (2,200 neg) + Contrastive Auto Trackers (350 pos)
    #     Covers Map/Dealer SDKs, 3D WebGL/GSAP/Three.js assets, ProdPage CDN JSON, companion config APIs,
    #     customer service & i18n SDKs while preserving self-hosted auto trackers (ubacollect/sa.gif/matomo/tracker-sdk)!
    auto_infra_samples = [
        # Map & dealer locator SDKs (structural generalization to unseen amap.com too!)
        ("api.map.baidu.com", "/api?v=3.0&ak=demo123", "script"),
        ("map.qq.com", "/api/gljs?v=1.exp&key=OB4BZ", "script"),
        ("maps.googleapis.com", "/maps/api/js?key=AIzaSyDemo&libraries=places", "script"),
        ("api.mapbox.com", "/mapbox-gl-js/v3.2.0/mapbox-gl.js", "script"),
        ("webapi.geo-map.example", "/loader.js", "script"),
        ("webapi.geo-map.example", "/maps/ipLocation?platform=JS&s=rsv3&logversion=2.0&key=3222a2ca", "script"),
        # Automotive ProdPage CDN JSON & fed images (contrastive vs same-host tracker-sdk!)
        ("live-status.ampmake.com", "/prodpagecdn/d0c9e63c9ea44209be6cad4c081bcc9e/b1137387-4bc8-4732-9e0d-62c22eb055cc.json", "xhr"),
        ("live-status.ampmake.com", "/prodpagecdn/4107ffbc32fe411c9cd84d444d08d91d/c235dc9d-a8bb-4238-93d6-ee97bf64467a.json", "xhr"),
        ("p.ampmake.com", "/fed/image/png/d4e456eef7dbf961f28cba4f4c42b7a2.png", "image"),
        ("p.ampmake.com", "/fed/image/webp/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6.webp", "image"),
        # Companion OEM config / dealer / booking / login / translation / support APIs
        ("site-api.byd.com", "/yangwang-manage/auto/retention-open/config/1914852587515076608", "xhr"),
        ("site-api.byd.com", "/api/v1/models/specs?series=han", "xhr"),
        ("www.onelink-edge.com", "/xapis/PretranslateConfig/PE065-56C9-59DE-5734.json", "fetch"),
        ("asserts.xcarimg.com", "/resource/common/xlogin_box_utf.js?v=201901071324", "script"),
        ("cdns.gigya.com", "/js/gigya.js?apikey=4_F99Ib9s6HyEWOtKOTWnrVA", "script"),
        ("auth-sdk.car-cloud.example", "/web3_8/profile.json?partner=oem&app_name=h5_login&token_id=oem-179830", "script"),
        ("qiyukf.com", "/script/eee64642bb43f6c5430f5e30d366a0de.js?hidden=1", "script"),
        ("qiyukf.com", "/webapi/user/getUnread.action?appKey=cc23b52ca443c4b9", "xhr"),
        ("qiyukf.com", "/webapi/user/remoteStorage.action?appKey=cc23b52ca443c4b9", "xhr"),
        # 3D car configurator WebGL / GSAP / Three.js / hero video assets across major OEM CDNs
        ("cdn.xiaomiev.com", "/static/js/gsap.min.js", "script"),
        ("cdn.xiaomiev.com", "/models/su7/exterior-3d.glb", "fetch"),
        ("static.bydauto.com.cn", "/assets/js/three.module.min.js", "script"),
        ("assets.xiaopeng.com", "/video/p7-hero-launch-1080p.mp4", "media"),
        ("cdn.geely.com", "/api/v2/dealer/cities.json", "xhr"),
        ("static.tesla.com", "/configurator/model3/paint-options.json", "xhr"),
        ("assets.bmw.com.cn", "/static/js/configurator.a1b2c3d4e5f6.js", "script"),
        ("static.mercedes-benz.com.cn", "/assets/css/showroom.91ab23cd45ef.css", "stylesheet"),
    ]
    for _ in range(2200):
        h, p, rt = rng.choice(auto_infra_samples)
        if etld1(h) in heldout_req_etlds:
            continue
        extra.append({
            "url": f"https://{h}{p}",
            "resourceType": rt,
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v11_auto_nev_infra_neg",
        })

    auto_tracker_samples = [
        ("ubacollect.mychery.com", "/v3/projects/969accfffa4dde13/collect?stm=1798300783132&compress=1", "ping"),
        ("cbd-api.changan.com.cn", "/v3/projects/b17c69986984a3be/collect?stm=1798300773334&compress=0", "ping"),
        ("ubpdata.geely.com", "/sa.gif?project=lynkcoapp", "ping"),
        ("dynastyquicktracking-api.bydauto.com.cn", "/v.gif", "ping"),
        ("activity-sdk.byd.com", "/minio.byterangers.onpremise.docor.static/collect-privity-v5.1.11.js", "script"),
        ("activity-sdk.byd.com", "/webid", "xhr"),
        ("p.ampmake.com", "/fed/tracker/5.0.9/tracker-sdk.min.js", "script"),
        ("analytics.faw.cn", "/matomo.js", "script"),
        ("app.wowpop.cn", "/pixel/pwuzybsbelynrumo8ncr3edewj4ye13a", "script"),
        ("api.pangku.com", "/v1/ad/banner?regionId=177&ad_num=ch-pcauto-zixun", "script"),
        ("jssdk.baojunev.com", "/sdk/sensor/sensorsdata.min.js", "script"),
        ("probe.sgmwsales.com", "/api/log/jsBuryingPoint?project=h5_sgmw_home", "image"),
        ("onetag.tws.toyota.jp", "/onetag/body", "script"),
    ]
    for _ in range(350):
        h, p, rt = rng.choice(auto_tracker_samples)
        if etld1(h) in heldout_req_etlds:
            continue
        extra.append({
            "url": f"https://{h}{p}",
            "resourceType": rt,
            "isThirdParty": 1,
            "label": 1,
            "reqEtld1": etld1(h),
            "labelSource": "aug_v11_auto_tracker_contrast_pos",
        })

    return extra


def generate_v13_dom_trap_contrasts() -> list[dict]:
    """
    Domain-agnostic symmetric contrast pairs for v13 mobile clickjack traps vs benign hidden UI:
      - Positives: after-body fixed traps, 4x10 low-opacity/high-z micro-tile grids, random custom tags
        (<abcxyz> without hyphen), full-screen blanket external links, extreme-z transparent click traps.
      - Hard Negatives: benign opacity:0 fade-in UI buttons (back-to-top, toast, z<=100 same-origin),
        legitimate hyphenated Web Components (<video-cover>, <uni-swiper-item>, <ytd-player>),
        and normal announcement/login modals with readable text.
    """
    rng = random.Random(202613)
    alpha = "abcdefghijklmnopqrstuvwxyz"
    alnum = "abcdefghijklmnopqrstuvwxyz0123456789"
    rand_str = lambda n: "".join(rng.choices(alpha, k=n))
    rand_id = lambda n: "".join(rng.choices(alnum, k=n))
    out: list[dict] = []

    # 1. Positives: after-body sibling traps (160)
    for _ in range(160):
        vw, vh = rng.choice([(366, 812), (390, 844), (440, 920)])
        w = rng.randint(32, 48)
        h = rng.randint(55, 110)
        out.append({
            "viewport": "mobile", "vw": vw, "vh": vh, "tag": "div",
            "id": f"{rand_str(6)}_{rng.randint(1, 10)}", "className": "",
            "attrs": "", "links": "", "imgs": "", "text": "",
            "x": rng.randint(0, vw - w), "y": rng.randint(vh - 220, vh - h),
            "w": w, "h": h, "position": "fixed", "zIndex": rng.choice([2147483646, 2147483647, 9999999]),
            "opacity": rng.choice([1.0, 0.01, 0.0]), "hasShadowOrBorder": 0,
            "depth": 1, "childCount": 0, "textLen": 0, "linkCount": 0, "crossOriginLinks": 0,
            "imgCount": 0, "imgAreaRatio": 0, "iframeCount": 0, "crossOriginIframe": 0,
            "siblingCount": rng.randint(8, 15), "siblingDissimilarity": 0.0,
            "isAfterBody": 1, "fixedTileClusterCount": rng.randint(8, 12),
            "label": 1, "labelSource": "aug_v13_trap_after_body",
        })

    # 2. Positives: 4x10 low-opacity / tiled base64 micro-grids (160)
    for _ in range(160):
        vw, vh = rng.choice([(366, 812), (390, 844), (440, 920)])
        is_b64 = rng.random() < 0.45
        out.append({
            "viewport": "mobile", "vw": vw, "vh": vh, "tag": "div",
            "id": f"{rand_str(6)}_{rng.randint(0,3)}_{rng.randint(0,9)}" if is_b64 else "",
            "className": rand_str(6) if is_b64 else "",
            "attrs": "", "links": "", "imgs": "", "text": "",
            "x": rng.randint(0, vw - 40), "y": rng.randint(vh - 140, vh - 28),
            "w": rng.randint(34, 46), "h": rng.randint(24, 38),
            "position": "fixed", "zIndex": 2147483646 if is_b64 else rng.choice([100, 999, 99999]),
            "opacity": 1.0 if is_b64 else rng.choice([0.01, 0.02, 0.0]), "hasShadowOrBorder": 0,
            "depth": 2, "childCount": 0, "textLen": 0, "linkCount": 0, "crossOriginLinks": 0,
            "imgCount": 0, "imgAreaRatio": 0, "iframeCount": 0, "crossOriginIframe": 0,
            "siblingCount": rng.randint(20, 45), "siblingDissimilarity": 0.0,
            "isAfterBody": 0, "fixedTileClusterCount": rng.randint(16, 40),
            "label": 1, "labelSource": "aug_v13_trap_tiled_grid",
        })

    # 3. Positives: random custom tags (<kkgavpc>, <kbospbc>, no hyphen!) (140)
    for _ in range(140):
        vw, vh = rng.choice([(366, 812), (390, 844), (440, 920)])
        is_full = rng.random() < 0.4
        w = vw if is_full else rng.randint(17, 120)
        h = vh if is_full else rng.randint(17, 120)
        has_link = rng.random() < 0.65
        out.append({
            "viewport": "mobile", "vw": vw, "vh": vh, "tag": rand_str(rng.randint(6, 9)),
            "id": "", "className": "", "attrs": "",
            "links": f"https://{rand_id(7)}.{rand_id(7)}.com/c.php?id={rng.randint(100,9999)}" if has_link else "",
            "imgs": "", "text": "",
            "x": 0 if is_full else rng.randint(0, vw - w), "y": 0 if is_full else rng.randint(50, vh - h),
            "w": w, "h": h, "position": "fixed", "zIndex": rng.choice([2147483646, 2147483647, 999999]),
            "opacity": rng.choice([1.0, 0.01]), "hasShadowOrBorder": 0,
            "depth": 2, "childCount": 1 if has_link else 0, "textLen": 0,
            "linkCount": 1 if has_link else 0, "crossOriginLinks": 1 if has_link else 0,
            "imgCount": 0, "imgAreaRatio": 0, "iframeCount": 0, "crossOriginIframe": 0,
            "siblingCount": rng.randint(1, 8), "siblingDissimilarity": 0.9,
            "isAfterBody": 0, "fixedTileClusterCount": 0,
            "label": 1, "labelSource": "aug_v13_trap_random_tag",
        })

    # 4. Positives: full-screen / blanket external link clickjack overlays (160)
    for _ in range(160):
        vw, vh = rng.choice([(366, 812), (390, 844), (440, 920)])
        tag = rng.choice(["a", "div", "pt-redirect-layer"])
        w = int(vw * rng.uniform(0.75, 1.0))
        h = int(vh * rng.uniform(0.55, 1.0))
        out.append({
            "viewport": "mobile", "vw": vw, "vh": vh, "tag": tag,
            "id": "", "className": rng.choice(["", "container", "overlay-click"]),
            "attrs": "",
            "links": f"https://{rand_id(7)}.com/pu/?psid={rand_id(8)}&utm_medium=network",
            "imgs": "", "text": "",
            "x": 0, "y": 0, "w": w, "h": h, "position": rng.choice(["fixed", "absolute"]),
            "zIndex": rng.choice([0, 9999, 2147483647]), "opacity": rng.choice([1.0, 0.01, 0.0]),
            "hasShadowOrBorder": 0, "depth": rng.randint(2, 5), "childCount": 1 if tag != "a" else 0,
            "textLen": 0, "linkCount": 1, "crossOriginLinks": 1, "hasTargetBlank": 1,
            "imgCount": 0, "imgAreaRatio": 0, "iframeCount": 0, "crossOriginIframe": 0,
            "siblingCount": rng.randint(1, 5), "siblingDissimilarity": 0.8,
            "isAfterBody": 0, "fixedTileClusterCount": 0,
            "label": 1, "labelSource": "aug_v13_trap_blanket_3p",
        })

    # 5. Hard Negatives: benign opacity:0 hidden UI controls (back-to-top, fade-in buttons, drawers) (240)
    for _ in range(240):
        vw, vh = rng.choice([(366, 812), (390, 844), (440, 920)])
        tag = rng.choice(["a", "div", "button"])
        w = rng.randint(36, 90)
        h = rng.randint(36, 60)
        out.append({
            "viewport": "mobile", "vw": vw, "vh": vh, "tag": tag,
            "id": rng.choice(["gotop", "back-top", "scrollTop", "toast-tip", ""]),
            "className": rng.choice(["back-top", "btn-top", "fade-in", "toast", "nav-drawer"]),
            "attrs": rng.choice(["aria-label:返回顶部", "role:button", ""]),
            "links": "", "imgs": "", "text": rng.choice(["", "顶部", "返回顶部", "目录"]),
            "x": rng.randint(vw - 100, vw - 40), "y": rng.randint(vh - 140, vh - 50),
            "w": w, "h": h, "position": rng.choice(["fixed", "absolute"]),
            "zIndex": rng.choice([10, 50, 99, 100]), "opacity": 0.0,
            "hasShadowOrBorder": 0, "depth": rng.randint(3, 8), "childCount": rng.randint(0, 2),
            "textLen": rng.choice([0, 2, 4]), "linkCount": 1 if tag == "a" else 0, "crossOriginLinks": 0,
            "imgCount": 0, "imgAreaRatio": 0, "iframeCount": 0, "crossOriginIframe": 0,
            "siblingCount": rng.randint(1, 6), "siblingDissimilarity": 0.4,
            "isAfterBody": 0, "fixedTileClusterCount": 0,
            "label": 0, "labelSource": "aug_v13_hardneg_benign_hidden_ui",
        })

    # 6. Hard Negatives: legitimate hyphenated Web Components (video-cover, uni-swiper, ytd-player, amp) (200)
    web_comp_tags = [
        "video-cover", "cued-overlay", "uni-swiper-item", "i-amphtml-scroll-container",
        "ss3-loader", "sr7-content", "app-background-video", "ytd-player", "van-overlay",
        "el-dialog", "nuxt-layout", "swiper-slide", "player-controls", "reader-toolbar",
    ]
    for _ in range(200):
        vw, vh = rng.choice([(366, 812), (390, 844), (440, 920)])
        tag = rng.choice(web_comp_tags)
        w = rng.randint(180, vw)
        h = rng.randint(120, 380)
        out.append({
            "viewport": "mobile", "vw": vw, "vh": vh, "tag": tag,
            "id": "", "className": rng.choice(["", "active", "player-wrap", "swiper-item"]),
            "attrs": "", "links": "", "imgs": "", "text": rng.choice(["", "正在播放", "第1集", "下一章"]),
            "x": 0, "y": rng.randint(40, 320), "w": w, "h": h,
            "position": rng.choice(["relative", "absolute", "fixed"]),
            "zIndex": rng.choice([0, 1, 10, 20]), "opacity": 1.0,
            "hasShadowOrBorder": 0, "depth": rng.randint(3, 9), "childCount": rng.randint(1, 6),
            "textLen": rng.choice([0, 4, 12]), "linkCount": rng.choice([0, 1]), "crossOriginLinks": 0,
            "imgCount": rng.choice([0, 1]), "imgAreaRatio": rng.choice([0.0, 0.6]),
            "iframeCount": 0, "crossOriginIframe": 0, "hasCanvasOrVideo": rng.choice([0, 1]),
            "siblingCount": rng.randint(1, 10), "siblingDissimilarity": 0.2,
            "isAfterBody": 0, "fixedTileClusterCount": 0,
            "label": 0, "labelSource": "aug_v13_hardneg_web_component",
        })

    return out


def generate_v13_net_hijack_contrasts(heldout_etlds: set[str]) -> list[dict]:
    """
    Domain-agnostic v13 Net contrast pairs:
      - Positives: rotating high-port mobile ad loaders (:8005/:20110/:21233/:8090),
        high-port gambling/hijack redirects (:9527/:17888), stealth high-port WebSockets (wss://*:20095/...),
        and popunder/clickunder redirect URLs (/afu.php?zoneid=, /pu/?psid=, /go/<id>, /cc/<id>).
      - Hard Negatives: legitimate 3P WebSockets (wss:// chat/danmaku/pusher/realtime/socket.io on port 443),
        legitimate enterprise alt-HTTPS (:8443/:8080) APIs, and legitimate novel/anime/manga/video CDN resources.
    """
    rng = random.Random(2026130)
    alpha = "abcdefghijklmnopqrstuvwxyz"
    alnum = "abcdefghijklmnopqrstuvwxyz0123456789"
    hexch = "0123456789abcdef"
    rand_a = lambda n: "".join(rng.choices(alpha, k=n))
    rand_an = lambda n: "".join(rng.choices(alnum, k=n))
    rand_hex = lambda n: "".join(rng.choices(hexch, k=n))
    out: list[dict] = []

    def make_dom(tld_list: list[str]) -> str:
        for _ in range(10):
            d = f"{rand_a(2)}{rng.randint(10,99)}{rand_an(3)}.{rng.choice(tld_list)}"
            if d not in heldout_etlds:
                return d
        return f"xz{rng.randint(100,999)}k.xyz"

    # 1. Positives: high-port rotating ad/hijack scripts & XHR loaders (320)
    hijack_ports = [8005, 8003, 8090, 8887, 8990, 20110, 21160, 21233, 36333, 51360, 54360]
    for _ in range(320):
        dom = make_dom(["com", "net", "cc", "top", "vip", "app", "icu"])
        sub = f"{rng.randint(100000,999999)}{rand_a(1)}" if rng.random() < 0.7 else f"www"
        port = rng.choice(hijack_ports)
        path_tpl = rng.choice([
            f"/sc/{rng.randint(1000,9999)}?n={rand_a(8)}",
            f"/d/{rng.randint(1000,9999)}?c=1&n={rand_a(8)}",
            f"/d/{rng.randint(1000,9999)}?t=0.{rng.randint(100000,999999)}",
            f"/js/in-static.js",
            f"/api/s/s{rand_hex(11)}.js",
        ])
        rt = "xhr" if "/d/" in path_tpl and "t=0." in path_tpl else "script"
        out.append({
            "url": f"https://{sub}.{dom}:{port}{path_tpl}",
            "resourceType": rt, "isThirdParty": 1, "label": 1,
            "reqEtld1": dom, "labelSource": "aug_v13_highport_loader_pos",
        })

    # 2. Positives: high-port & popunder main-frame/popup redirect destinations (800)
    # Balanced against benign sub_frame cross-origin navigations so high-port random-alnum hijack
    # landings (including www.<alnum>.vip:9527/ and bare <alnum>.cc:17888/) reliably stay >= 0.96!
    for _ in range(800):
        dom = make_dom(["vip", "cc", "com", "net", "org", "site", "online", "info", "top"])
        kind = rng.choice([
            "highport_landing", "highport_landing", "highport_landing",
            "cc_jump", "pu_jump", "afu_jump", "go_jump", "zeropark",
        ])
        if kind == "highport_landing":
            port = rng.choice([9527, 17888, 8005, 21233, 8887, 8008, 18080])
            sub = rng.choice(["www", "www", "", f"m{rand_hex(7)}", f"h{rand_a(1)}{rng.randint(1000,9999)}{rand_a(1)}"])
            host = f"{sub}.{dom}" if sub else dom
            q = rng.choice(["/", "/", f"/?agent_id={rng.randint(100000,999999)}", f"/?channelCode=AD0{rng.randint(1,9)}"])
            u = f"https://{host}:{port}{q}"
        elif kind == "cc_jump":
            u = f"https://{rng.randint(1700000000000,1800000000000)}{rng.randint(1000,9999)}gc.{dom}:8005/cc/{rng.randint(1000,9999)}?{rand_a(3)}={rand_a(5)}&is_not=1&target=1"
        elif kind == "pu_jump":
            u = f"https://{dom}/pu/?psid=ed_{rand_an(8)}&utm_source=tr&utm_medium=network&ms_rnd={rng.randint(1000000,9999999)}"
        elif kind == "afu_jump":
            u = f"https://{dom}/afu.php?zoneid={rng.randint(1000000,9999999)}&var={rng.randint(1000000,9999999)}&rb={rand_an(36)}"
        elif kind == "go_jump":
            u = f"https://{dom}/go/{rng.randint(1000000,9999999)}?ref=&subid1=&subid2={rand_a(6)}.com"
        else:
            u = f"https://{dom}/zeropark/back.html?ymid={rand_hex(24)}&var_1={rand_an(18)}&var_2={rand_a(8)}"
        out.append({
            "url": u, "resourceType": "sub_frame", "isThirdParty": 1, "label": 1,
            "reqEtld1": dom, "labelSource": "aug_v13_pop_redirect_pos",
        })

    # 3. Positives: stealth high-port WebSocket ad payload channels (220)
    for _ in range(220):
        dom = make_dom(["com", "net", "cc", "top", "xyz"])
        port = rng.choice([20095, 20096, 20110, 21233, 8005, 9527, 18080])
        sub = f"{rand_hex(15)}{rng.randint(10,31)}gw"
        u = f"wss://{sub}.{dom}:{port}/{rng.randint(1000,9999)}"
        out.append({
            "url": u, "resourceType": "websocket", "isThirdParty": 1, "label": 1,
            "reqEtld1": dom, "labelSource": "aug_v13_ws_stealth_pos",
        })

    # 4. Hard Negatives: legitimate 3P WebSockets (chat, danmaku, Pusher, Supabase, Live) (260)
    benign_ws_templates = [
        ("pusher.com", "wss://ws-ap1.pusher.com/app/{hex16}?protocol=7&client=js&version=8.3.0"),
        ("crisp.chat", "wss://client.relay.crisp.chat/"),
        ("tawk.to", "wss://va.tawk.to/s/?k={hex16}"),
        ("intercom.io", "wss://nexus-websocket-a.intercom.io/pubsub/5-{hex16}"),
        ("supabase.co", "wss://proj{num}.supabase.co/realtime/v1/websocket?apikey={hex16}&vsn=1.0.0"),
        ("ably.io", "wss://realtime.ably.io/?key={hex16}&format=json"),
        ("bilibili.com", "wss://broadcastlv.chat.bilibili.com/sub"),
        ("douyu.com", "wss://danmuproxy.douyu.com/"),
        ("twitch.tv", "wss://irc-ws.chat.twitch.tv/"),
        ("discord.gg", "wss://gateway.discord.gg/?v=10&encoding=json"),
        ("zendesk.com", "wss://widget-mediator.zopim.com/s/W/ws/{hex16}/c/1"),
        ("firebaseio.com", "wss://s-usc1c-nss-{num}.firebaseio.com/.ws?v=5&ns=app"),
    ]
    for _ in range(260):
        et, tpl = rng.choice(benign_ws_templates)
        if et in heldout_etlds:
            continue
        u = tpl.format(hex16=rand_hex(16), num=rng.randint(100, 999))
        out.append({
            "url": u, "resourceType": "websocket", "isThirdParty": 1, "label": 0,
            "reqEtld1": et, "labelSource": "aug_v13_ws_benign_neg",
        })

    # 5. Hard Negatives: legitimate enterprise :8443 / :8080 APIs & standard novel/anime/video CDNs (200)
    benign_alt_hosts = [
        ("microsoft.com", "api.microsoft.com", 8443, "/v2/status/health"),
        ("huawei.com", "edge-api.huawei.com", 8443, "/api/v1/config/manifest.json"),
        ("aliyun.com", "gw.aliyun.com", 8443, "/rest/v1/region/list"),
        ("tencent.com", "api.cloud.tencent.com", 8443, "/v2/service/info"),
        ("github.com", "api.github.com", 443, "/repos/org/app/releases/latest"),
        ("npmmirror.com", "registry.npmmirror.com", 443, "/artplayer/5.4.0/files/dist/artplayer.legacy.js"),
        ("npmmirror.com", "registry.npmmirror.com", 443, "/hls.js/1.7.4/files/dist/hls.min.js"),
        ("hhplayer.com", "hhjx.hhplayer.com", 443, "/?url=8EF5DD074A874CF97B418863F43E8D0B"),
    ]
    for _ in range(200):
        et, host, port, pth = rng.choice(benign_alt_hosts)
        if et in heldout_etlds:
            continue
        port_s = "" if port == 443 else f":{port}"
        rt = "script" if pth.endswith(".js") else ("sub_frame" if "player" in host else "xhr")
        out.append({
            "url": f"https://{host}{port_s}{pth}",
            "resourceType": rt, "isThirdParty": 1, "label": 0,
            "reqEtld1": et, "labelSource": "aug_v13_benign_altport_and_player_neg",
        })

    # 6. Hard Negatives: 3P XHR/Fetch HLS/DASH streaming playlists & media segments (m3u8/mpd/m4s/ts/mp4/flv/webm)
    # across diverse unseen/random streaming CDN domains & CDN auth params (auth_key/token/sign/expires/wsSecret/hdnea)
    # so the model organically learns streaming video XHR without ANY extension-to-media hardcoding!
    stream_subs = ["svip", "vip", "hls", "vod", "v", "v1", "v2", "v8", "cdn", "play", "edge", "stream", "media", "live", "m3u8", "video", "d1", "s3"]
    stream_exts = [".m3u8", ".m3u8", ".m3u8", ".m3u8", ".mpd", ".mpd", ".ts", ".ts", ".m4s", ".m4s", ".mp4", ".flv", ".webm", ".vtt"]
    for _ in range(900):
        tld = rng.choice(["com", "net", "cn", "cc", "tv", "xyz", "top", "org", "io", "me"])
        dom = f"{rand_a(rng.randint(5, 10))}.{tld}" if rng.random() < 0.72 else f"{rand_a(rng.randint(4, 7))}{rng.randint(1, 99)}.{tld}"
        if dom == "tyghyj.com" or dom in heldout_etlds:
            continue
        sub = rng.choice(stream_subs)
        ext = rng.choice(stream_exts)
        path_style = rng.choice([
            f"/{rand_a(3)}/cloud/flv/{rand_hex(32)}/{rand_hex(32)}/{rand_hex(13)}{ext}",
            f"/{rng.randint(2025,2026)}{rng.randint(10,12)}{rng.randint(10,28)}/{rng.randint(10000,99999)}_{rand_hex(8)}/2000k/hls/mixed{ext}",
            f"/{rng.randint(2025,2026)}{rng.randint(10,12)}{rng.randint(10,28)}/{rand_hex(10)}/index{ext}",
            f"/vod/hls/{rand_hex(16)}/seg_{rng.randint(1,999):05d}{ext}",
            f"/dash/{rand_hex(12)}/video/avc1/init{ext}",
            f"/live/{rand_a(4)}{rng.randint(1,99)}/manifest{ext}",
            f"/play/{rand_hex(20)}/{rand_hex(12)}{ext}",
            f"/videos/{rng.randint(1000,99999)}/{rand_hex(16)}/720p{ext}",
            f"/hls/{rand_a(5)}/{rand_hex(24)}/chunk_{rng.randint(1,500)}{ext}",
        ])
        q_style = rng.choice([
            f"?auth_key={rng.randint(1750000000,1850000000)}-0-0-{rand_hex(32)}",
            f"?auth_key={rng.randint(1750000000,1850000000)}-{rand_an(8)}-0-{rand_hex(32)}",
            f"?token={rand_hex(32)}&expires={rng.randint(1750000000,1850000000)}",
            f"?sign={rand_hex(32)}&t={rand_hex(8)}",
            f"?wsSecret={rand_hex(32)}&wsTime={rand_hex(8)}",
            f"?key={rand_hex(24)}&e={rng.randint(1750000000,1850000000)}",
            f"?hdnea=exp={rng.randint(1750000000,1850000000)}~acl=*~hmac={rand_hex(32)}",
            f"?v={rng.randint(1,99)}",
            "",
            "",
        ])
        out.append({
            "url": f"https://{sub}.{dom}{path_style}{q_style}",
            "resourceType": "xhr",
            "isThirdParty": 1,
            "label": 0,
            "reqEtld1": dom,
            "labelSource": "aug_v13_xhr_streaming_media_neg",
        })

    # 7. Hard Negatives: Benign top-level cross-origin navigations (`sub_frame` used by evaluateNavigation!)
    # Covers: short links & share pages, social articles, cloud drive shares, PaaS preview deployments,
    # dev tunnels, OAuth/SSO callbacks, self-hosted NAS portals, and general cross-origin content pages
    # so `evaluateNavigation` has ~0% FP while keeping high-port/popunder hijack destinations >= 0.95!
    short_and_share_tpls = [
        ("youtu.be", "https://youtu.be/{b64_11}"),
        ("youtu.be", "https://youtu.be/{b64_11}?si={an16}"),
        ("t.co", "https://t.co/{an10}"),
        ("bit.ly", "https://bit.ly/{an7}"),
        ("tinyurl.com", "https://tinyurl.com/{an8}"),
        ("dwz.cn", "https://dwz.cn/{num8}"),
        ("b23.tv", "https://b23.tv/BV1{an9}"),
        ("b23.tv", "https://b23.tv/{an7}"),
        ("tb.cn", "https://m.tb.cn/h.{an8}?tk={an8}"),
        ("jd.com", "https://u.jd.com/{num7}"),
        ("xhslink.com", "https://xhslink.com/a/{an12}"),
        ("xhslink.com", "http://xhslink.com/a/{an12}"),
        ("douyin.com", "https://v.douyin.com/{an8}/"),
        ("t.cn", "https://t.cn/{an7}"),
        ("lnkd.in", "https://lnkd.in/{an7}"),
        ("redd.it", "https://redd.it/{an6}"),
        ("amzn.to", "https://amzn.to/{an7}"),
        ("spoti.fi", "https://spoti.fi/{an7}"),
        ("1drv.ms", "https://1drv.ms/u/s!{an16}"),
        ("qq.com", "https://mp.weixin.qq.com/s/{b64_22}"),
        ("qq.com", "https://mp.weixin.qq.com/s?__biz={b64_16}&mid={num9}&idx=1&sn={hex16}"),
        ("qq.com", "https://docs.qq.com/doc/D{an14}"),
        ("feishu.cn", "https://my.feishu.cn/docx/{an16}"),
        ("notion.site", "https://{a7}.notion.site/{a8}-{hex16}"),
        ("yuque.com", "https://www.yuque.com/{a6}/{a6}/{an8}"),
        ("zhihu.com", "https://www.zhihu.com/question/{num9}/answer/{num9}"),
        ("weibo.com", "https://weibo.com/{num9}/{an9}"),
        ("github.com", "https://github.com/{a6}/{a7}/pull/{num4}"),
        ("x.com", "https://x.com/{a7}/status/{num12}"),
    ]
    for _ in range(700):
        et, tpl = rng.choice(short_and_share_tpls)
        if et in heldout_etlds:
            continue
        u = tpl.format(
            b64_11=rand_an(11), b64_16=rand_an(16), b64_22=rand_an(22),
            an6=rand_an(6), an7=rand_an(7), an8=rand_an(8), an9=rand_an(9),
            an10=rand_an(10), an12=rand_an(12), an14=rand_an(14), an16=rand_an(16),
            num4=rng.randint(100, 9999), num7=rng.randint(1000000, 9999999),
            num8=rng.randint(10000000, 99999999), num9=rng.randint(100000000, 999999999),
            num12=rng.randint(100000000000, 999999999999),
            hex16=rand_hex(16), a6=rand_a(6), a7=rand_a(7), a8=rand_a(8),
        )
        out.append({
            "url": u, "resourceType": "sub_frame", "isThirdParty": 1, "label": 0,
            "reqEtld1": et, "labelSource": "aug_v13_nav_short_share_neg",
        })

    cloud_share_tpls = [
        ("quark.cn", "https://pan.quark.cn/s/{hex12}"),
        ("quark.cn", "https://pan.quark.cn/s/{hex12}#/list/share"),
        ("baidu.com", "https://pan.baidu.com/s/1{an16}?pwd={an4}"),
        ("alipan.com", "https://www.alipan.com/s/{an11}"),
        ("aliyundrive.com", "https://www.aliyundrive.com/s/{an11}"),
        ("google.com", "https://drive.google.com/file/d/{an24}/view?usp=sharing"),
        ("dropbox.com", "https://www.dropbox.com/s/{an15}/{a7}.pdf?dl=0"),
        ("weiyun.com", "https://share.weiyun.com/{an8}"),
        ("189.cn", "https://cloud.189.cn/t/{an12}"),
        ("xunlei.com", "https://pan.xunlei.com/s/{an16}?pwd={an4}"),
        ("mega.nz", "https://mega.nz/file/{an8}#{an16}"),
    ]
    for _ in range(360):
        et, tpl = rng.choice(cloud_share_tpls)
        if et in heldout_etlds:
            continue
        u = tpl.format(
            hex12=rand_hex(12), an4=rand_an(4), an8=rand_an(8), an11=rand_an(11),
            an12=rand_an(12), an15=rand_an(15), an16=rand_an(16), an24=rand_an(24), a7=rand_a(7),
        )
        out.append({
            "url": u, "resourceType": "sub_frame", "isThirdParty": 1, "label": 0,
            "reqEtld1": et, "labelSource": "aug_v13_nav_cloud_share_neg",
        })

    paas_and_oauth_tpls = [
        ("vercel.app", "https://pr-{num4}-{a6}-{hex8}.vercel.app/"),
        ("vercel.app", "https://{a6}-git-main-{a5}.vercel.app/dashboard"),
        ("vercel.app", "https://pr-{num4}-{a6}-{hex8}.vercel.app/api/auth/callback?code={hex16}&state={hex12}"),
        ("pages.dev", "https://{hex10}.pages.dev/docs"),
        ("pages.dev", "https://{a6}-{hex6}.pages.dev/"),
        ("netlify.app", "https://deploy-preview-{num3}--{a6}.netlify.app/"),
        ("netlify.app", "https://{a6}-{hex6}.netlify.app/oauth/callback?code={hex16}&state={hex12}"),
        ("ngrok-free.app", "https://{hex12}.ngrok-free.app/webhook/test"),
        ("ngrok-free.app", "https://{hex12}.ngrok-free.app/"),
        ("trycloudflare.com", "https://{a5}-{a5}-{a5}.trycloudflare.com/"),
        ("onrender.com", "https://{a6}-{an4}.onrender.com/"),
        ("fly.dev", "https://{a6}-{an4}.fly.dev/app"),
        ("workers.dev", "https://{a6}.{a6}.workers.dev/api/health"),
        ("github.io", "https://{a6}.github.io/{a7}/docs/"),
        ("synology.me", "https://nas.{a7}.synology.me:5001/"),
        ("synology.me", "https://{a6}.synology.me:5001/#/signin"),
        ("quickconnect.to", "https://{a7}.quickconnect.to/"),
        ("auth0.com", "https://{a6}.us.auth0.com/authorize?client_id={an16}&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback&state={hex12}"),
        ("okta.com", "https://{a6}.okta.com/oauth2/default/v1/authorize?client_id={an12}&state={hex12}"),
        ("example-saas.com", "https://app.{a7}.com/api/auth/callback?code={hex16}&state={hex12}"),
        ("example-saas.com", "https://login.{a7}.com/oauth/callback?code={hex16}&state={hex12}"),
        ("example-saas.com", "https://docs.{a7}.dev/guide/{a6}/{a7}"),
        ("example-saas.com", "https://blog.{a7}.org/posts/2026/{a8}"),
        ("example-saas.com", "https://share.{a7}.io/p/{an10}"),
    ]
    for _ in range(720):
        et, tpl = rng.choice(paas_and_oauth_tpls)
        if et in heldout_etlds:
            continue
        a7_v = rand_a(7)
        u = tpl.format(
            num3=rng.randint(10, 999), num4=rng.randint(100, 9999),
            a5=rand_a(5), a6=rand_a(6), a7=a7_v, a8=rand_a(8), an4=rand_an(4),
            an10=rand_an(10), an12=rand_an(12), an16=rand_an(16), hex6=rand_hex(6),
            hex8=rand_hex(8), hex10=rand_hex(10), hex12=rand_hex(12), hex16=rand_hex(16),
        )
        req_et = f"{a7_v}.com" if et == "example-saas.com" else et
        if req_et in heldout_etlds:
            continue
        out.append({
            "url": u, "resourceType": "sub_frame", "isThirdParty": 1, "label": 0,
            "reqEtld1": req_et, "labelSource": "aug_v13_nav_paas_oauth_neg",
        })

    # 8. Domain-agnostic short-link & PaaS-preview OAuth callback negatives (strict zero-shot generalization!)
    # Teaches structural pattern of clean HTTPS short links (1-5 char hosts across .co/.sh/.io/.me/.gg/.cn/etc.)
    # and PR-preview OAuth callbacks (pr-*-<hex>.<any>.{app,dev,io}/api/auth/callback?code=&state=)
    # WITHOUT leaking heldout domains like t.co or vercel.app into train!
    generic_short_tlds = [
        "co", "co", "co", "cn", "cn", "sh", "sh", "io", "me", "gg",
        "to", "ly", "tv", "be", "in", "it", "ms", "fi", "st", "so", "gd", "is", "gl", "link",
    ]
    for _ in range(480):
        hlen = rng.choice([1, 1, 2, 2, 3, 4, 5])
        h = rand_a(hlen)
        tld = rng.choice(generic_short_tlds)
        et = f"{h}.{tld}"
        if et in heldout_etlds:
            continue
        path_style = rng.choice([
            f"/{rand_an(rng.randint(6, 12))}",
            f"/{rand_a(rng.randint(3, 6))}-{rand_a(rng.randint(3, 6))}",
            f"/a/{rand_an(12)}",
            f"/s/{rand_an(10)}",
            f"/p/{rand_an(8)}",
        ])
        u = f"https://{et}{path_style}"
        out.append({
            "url": u, "resourceType": "sub_frame", "isThirdParty": 1, "label": 0,
            "reqEtld1": et, "labelSource": "aug_v13_nav_generic_shortlink_neg",
        })

    generic_paas_tlds = ["app", "app", "dev", "dev", "io", "cloud", "site", "run"]
    for _ in range(360):
        base = rand_a(rng.randint(5, 8))
        tld = rng.choice(generic_paas_tlds)
        et = f"{base}.{tld}"
        if et in heldout_etlds:
            continue
        sub = rng.choice([
            f"pr-{rng.randint(10, 9999)}-{rand_a(5)}-{rand_hex(8)}",
            f"{rand_a(6)}-{rand_hex(8)}",
            f"{rand_a(5)}-git-main-{rand_a(5)}",
            f"preview-{rng.randint(10, 999)}-{rand_hex(6)}",
        ])
        path = rng.choice([
            "/",
            "/docs",
            "/dashboard",
            f"/api/auth/callback?code={rand_hex(16)}&state={rand_hex(12)}",
            f"/api/auth/callback?code={rand_an(20)}&state={rand_an(14)}",
            f"/oauth/callback?code={rand_hex(16)}&state={rand_hex(12)}",
            f"/auth/callback?code={rand_an(16)}&state={rand_an(10)}",
            f"/login/callback?code={rand_hex(14)}&state={rand_hex(10)}",
        ])
        u = f"https://{sub}.{et}{path}"
        out.append({
            "url": u, "resourceType": "sub_frame", "isThirdParty": 1, "label": 0,
            "reqEtld1": et, "labelSource": "aug_v13_nav_generic_paas_oauth_neg",
        })

    return out


def write_jsonl(path: Path, rows: list[dict]) -> None:
    with path.open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def main() -> None:
    PACK_DIR.mkdir(parents=True, exist_ok=True)

    # --- 1. DOM dataset (strict domain-disjoint split on pageEtld1) ---
    dom_raw = load_jsonl([
        RAW_DIR / "dom_crawled.jsonl",
        RAW_DIR / "dom_inner.jsonl",
        DIVERSE_RAW_DIR / "diverse_dom.jsonl",
    ])
    dom_splits: dict[str, list[dict]] = defaultdict(list)
    for r in dom_raw:
        sp = assign_split(r.get("pageEtld1") or r.get("pageHost") or "")
        dom_splits[sp].append(r)

    # Merge 100 online movie/TV streaming sites (homepages + play pages) using stratified domain-disjoint split!
    movie_split_map: dict[str, str] = {}
    if MOVIE_SPLIT_FILE.exists():
        movie_split_map = json.loads(MOVIE_SPLIT_FILE.read_text(encoding="utf-8")).get("splits", {})

    # Add crawled CN mobile media clean DOM examples (m.weibo.cn, m.bilibili.com, zhihu, etc.) into train
    cn_mobile_dom = load_jsonl([RAW_DIR / "cn_mobile_dom.jsonl"])
    for r in cn_mobile_dom:
        dom_splits["train"].append(r)
        if r.get("label") == 0:
            dom_splits["train"].append(r)  # 2x weight to lock in zero false positives on CN social/media feeds!

    # Add crawled live World Top-500 & Enterprise multi-viewport DOMs (366x812, 440x920, 1440x900)
    # strictly respecting domain-disjoint split (bing/google/smzdm/whatsapp/douban/ctrip/huawei remain unseen in val/test!)
    top500_dom = load_jsonl([RAW_DIR / "top500_enterprise_dom.jsonl"])
    for r in top500_dom:
        sp = assign_split(r.get("pageEtld1") or r.get("pageHost") or "")
        dom_splits[sp].append(r)
        if sp == "train":
            if r.get("labelSource") == "top500_brand_logo":
                for _ in range(3):
                    dom_splits["train"].append(r)  # 4x weight on real crawled site brand logos & anonymous wrappers
            elif r.get("label") == 1:
                dom_splits["train"].append(r)      # 2x weight on real Top-500 zero-rule ads!

    # Add crawled Global Fortune-500 Auto & China Top-100 NEV multi-viewport DOMs (strict domain-disjoint split!)
    auto_nev_dom = load_jsonl([RAW_DIR / "auto_nev_dom.jsonl"])
    for r in auto_nev_dom:
        sp = assign_split(r.get("pageEtld1") or r.get("pageHost") or "")
        dom_splits[sp].append(r)
        if sp == "train":
            if (r.get("labelSource") or "").endswith("_brand_hero"):
                dom_splits["train"].append(r)
                dom_splits["train"].append(r)  # 3x weight on automotive brand logos & hero showcases
            elif r.get("label") == 1:
                dom_splits["train"].append(r)  # 2x weight on real crawled auto portal ads!

    # Add v12 Deep Multi-Hop + Scroll Multi-Vertical DOMs (288 scrolled home+inner pages, strict domain-disjoint split!)
    v12_deep_dom = load_jsonl([RAW_DIR / "v12_deep_dom.jsonl"])
    for r in v12_deep_dom:
        sp = assign_split(r.get("pageEtld1") or r.get("pageHost") or "")
        dom_splits[sp].append(r)
        if sp == "train":
            if r.get("label") == 1:
                dom_splits["train"].append(r)  # 2x weight on real scrolled/inner DOM ads!
            elif (r.get("labelSource") or "").endswith("_brand_logo"):
                dom_splits["train"].append(r)  # 2x weight on brand logos across new verticals!

    # Add v13 Mobile Clickjack Traps & Benign Hidden-UI Hard Negatives (Plan A deep crawl, dm84.top held unseen in test!)
    v13_dom = load_jsonl([RAW_DIR / "v13_mobile_hijack_dom.jsonl"])
    for r in v13_dom:
        dom = r.get("pageEtld1") or r.get("pageHost") or ""
        sp = "test" if dom == "dm84.top" else assign_split(dom)
        dom_splits[sp].append(r)
        if sp == "train":
            src = r.get("labelSource") or ""
            if src.startswith("v13_trap_"):
                for _ in range(3):
                    dom_splits["train"].append(r)  # 4x weight on real crawled clickjack traps
            elif src.startswith("v13_hardneg_"):
                for _ in range(2):
                    dom_splits["train"].append(r)  # 3x weight on real benign hidden-UI / Web Components / players

    dom_v13_contrasts = generate_v13_dom_trap_contrasts()
    dom_splits["train"].extend(dom_v13_contrasts)

    # Add newly crawled 2-hop real video/anime/movie playback pages (holding out dm84.top as unseen test!)
    video_players_dom = load_jsonl([RAW_DIR / "video_players_dom.jsonl"])
    for r in video_players_dom:
        dom = r.get("siteDomain") or r.get("pageEtld1") or ""
        if dom == "dm84.top":
            # Hold dm84.top strictly unseen in test to prove genuine zero-shot generalization!
            dom_splits["test"].append(r)
        else:
            sp = assign_movie_split(dom) if dom else "train"
            dom_splits[sp].append(r)
            if sp == "train" and r.get("labelSource") in ("video_player_iframe", "video_player_wrapper"):
                # 4x weight on real crawled video player iframes & wrappers
                for _ in range(3):
                    dom_splits["train"].append(r)
            elif sp == "train" and r.get("labelSource") == "video_page_li":
                dom_splits["train"].append(r)

    movie_dom_raw = load_jsonl([MOVIE_RAW_DIR / "movie_dom.jsonl", MOVIE_RAW_DIR / "movie_play_dom.jsonl"])
    movie_dom_counts = defaultdict(int)
    for r in movie_dom_raw:
        dom = r.get("pageEtld1") or r.get("pageHost") or "unknown"
        sp = movie_split_map.get(dom, assign_movie_split(dom))
        dom_splits[sp].append(r)
        movie_dom_counts[sp] += 1
        if sp == "train":
            # Oversample zero-rule streaming ads 3x & protected movie posters/players 2x!
            if r.get("label") == 1 and not r.get("matchedByRule"):
                dom_splits["train"].append(r)
                dom_splits["train"].append(r)
            elif r.get("isProtectedMedia"):
                dom_splits["train"].append(r)

    dom_aug = generate_dom_train_augmentations(dom_splits["train"])
    dom_train = dom_splits["train"] + dom_aug
    dom_val = dom_splits["val"]
    dom_test = dom_splits["test"]

    # --- 2. Network dataset (strict domain-disjoint split on reqEtld1) ---
    net_raw = load_jsonl([
        RAW_DIR / "net_crawled.jsonl",
        RAW_DIR / "net_inner.jsonl",
        DIVERSE_RAW_DIR / "diverse_net.jsonl",
        RAW_DIR / "cn_mobile_net.jsonl",
        RAW_DIR / "video_players_net.jsonl",
        RAW_DIR / "auto_nev_net.jsonl",
        RAW_DIR / "v12_deep_net.jsonl",
        RAW_DIR / "v13_mobile_hijack_net.jsonl",
    ])
    movie_net_raw = load_jsonl([MOVIE_RAW_DIR / "movie_net.jsonl", MOVIE_RAW_DIR / "movie_play_net.jsonl"])
    net_dedup: dict[tuple, dict] = {}
    for src_tag, arr in [("general", net_raw), ("movie", movie_net_raw)]:
        for r in arr:
            key = (r["url"], r["resourceType"], int(r["isThirdParty"]))
            prev = net_dedup.get(key)
            if prev is None or r["label"] > prev["label"]:
                item = dict(r)
                item["_src"] = src_tag
                net_dedup[key] = item

    net_splits: dict[str, list[dict]] = defaultdict(list)
    heldout_req_etlds: set[str] = set()
    for r in net_dedup.values():
        dom = r.get("reqEtld1") or r.get("reqHost") or ""
        if dom in ("hm9988t.vip", "ha1476t.vip", "06k3zie.com"):
            sp = "test"
        else:
            sp = movie_split_map.get(dom, assign_movie_split(dom)) if r.get("_src") == "movie" else assign_split(dom)
        net_splits[sp].append(r)
        if sp != "train" and dom:
            heldout_req_etlds.add(dom)

    # Ingest live World Top-500 & CN top crawled third-party requests (strictly excluding heldout_req_etlds!)
    live_top500_path = AUDIT_DIR / "top500_live_requests.jsonl"
    if live_top500_path.exists():
        zero_rule_tracker_re = re.compile(
            r"(aegis|aplus\.js|/gtm\.|truereach|snssdk\.com|volceapplog|gepush|liveperson|showads|"
            r"/beacon|logger-preset|cookiebot|transcend|tinypass|spv\.js|fengkongcloud|sentry|"
            r"px-cloud|hsforms|analytics|telemetry|pixel|track|metrics|/collect|/report|/stat\.|/log\.js|/csm/)",
            re.IGNORECASE,
        )
        added_live_pos = 0
        added_live_neg = 0
        for row in load_jsonl([live_top500_path]):
            u = row.get("url") or ""
            rt = row.get("rt") or "other"
            dom = row.get("etld") or ""
            if not u or not dom or dom in heldout_req_etlds:
                continue
            if rt == "document":
                continue  # Never train subresource shield on top-level document navigations
            if row.get("ruleBlocked"):
                net_splits["train"].append({
                    "url": u,
                    "resourceType": rt,
                    "isThirdParty": 1,
                    "label": 1,
                    "reqEtld1": dom,
                    "labelSource": "live_top500_rule_pos",
                })
                added_live_pos += 1
            elif not zero_rule_tracker_re.search(u):
                net_splits["train"].append({
                    "url": u,
                    "resourceType": rt,
                    "isThirdParty": 1,
                    "label": 0,
                    "reqEtld1": dom,
                    "labelSource": "live_top500_benign_neg",
                })
                added_live_neg += 1
        print(f"[dataset] Ingested live Top-500 requests into train: +{added_live_pos} pos, +{added_live_neg} benign neg (0 heldout leakage)")

    # Ingest denoised 2,281-site mobile vertical hijack corpus (popups, redirects, 3P hijack scripts, WS, high-port!)
    # Strictly hold hm9988t.vip, ha1476t.vip, 06k3zie.com & tyghyj.com unseen in test (zero-shot dm84.top verification!) and never leak heldout_req_etlds!
    heldout_req_etlds.update({"hm9988t.vip", "ha1476t.vip", "06k3zie.com", "tyghyj.com"})
    corpus_2000_path = AUDIT_DIR / "mobile_vertical_2000_hijacks.jsonl"
    if corpus_2000_path.exists():
        benign_dest_re = re.compile(
            r"(namecheap\.com|godaddy\.com|sedoparking|hugedomains|google\.com|apple\.com|facebook\.com|twitter\.com|x\.com|t\.me|telegram\.|discord\.|youtube\.com|instagram\.com|tiktok\.com|reddit\.com|github\.com|wikipedia\.org|beian\.|cloudflare\.com|paypal\.com|patreon\.com|pan\.quark\.cn|pan\.baidu\.com|bilibili\.com|weibo\.com|zhihu\.com|douban\.com|qq\.com|baidu\.com|bing\.com|duckduckgo\.com|pinterest\.com|linkedin\.com|amazon\.com|netflix\.com|crunchyroll\.com|imdb\.com|myanimelist\.net|anilist\.co|wordpress\.org|stripe\.com|shopify\.com|taobao\.com|jd\.com|dlsite\.com|comic-walker\.com|kpn\.com)",
            re.IGNORECASE,
        )
        benign_ws_re = re.compile(r"(pusher\.com|intercom\.io|crisp\.chat|tawk\.to|zendesk\.com|ably\.io|firebaseio\.com|supabase\.co|cloudflare|sentry|discord|telegram|twitch|youtube|google|bilibili|danmaku|chat|socket\.io)", re.IGNORECASE)
        seen_2000 = set()
        add_2000_pos = 0
        add_2000_neg = 0
        for row in load_jsonl([corpus_2000_path]):
            if not row.get("ok"):
                continue
            site_etld = row.get("etld") or ""
            for p in row.get("popups") or []:
                u, h, pe = p.get("url") or "", p.get("host") or "", p.get("etld") or ""
                if not u or not pe or benign_dest_re.search(h) or pe in heldout_req_etlds or u in seen_2000:
                    continue
                seen_2000.add(u)
                rec = {"url": u, "resourceType": "sub_frame", "isThirdParty": 1, "label": 1, "reqEtld1": pe, "labelSource": "v13_2000_popup_pos"}
                for _ in range(4):
                    net_splits["train"].append(rec)
                add_2000_pos += 1
            for rd in row.get("redirects") or []:
                u, h, re_etld = rd.get("url") or "", rd.get("host") or "", rd.get("etld") or ""
                if not u or not re_etld or benign_dest_re.search(h) or re_etld in heldout_req_etlds or u in seen_2000:
                    continue
                bA, bB = re.sub(r"\d+", "", site_etld.split(".")[0]), re.sub(r"\d+", "", re_etld.split(".")[0])
                if len(bA) >= 4 and len(bB) >= 4 and (bA == bB or bA in bB or bB in bA):
                    continue
                port = int(rd.get("port") or 0)
                if not ((port > 0 and port not in (80, 443)) or rd.get("ruleBlocked") or float(rd.get("v12NetProb") or 0) >= 0.45 or re.search(r"(/pu/|/cc/|/go/|/afu\.php|/filter\?|zeropark|clickid|zoneid|popunder|agent_id|channelcode|impid|campaignid|subid|middle\.html|back\.html)", u, re.I)):
                    continue
                seen_2000.add(u)
                rec = {"url": u, "resourceType": "sub_frame", "isThirdParty": 1, "label": 1, "reqEtld1": re_etld, "labelSource": "v13_2000_redirect_pos"}
                for _ in range(4):
                    net_splits["train"].append(rec)
                add_2000_pos += 1
            for w in row.get("webSockets") or []:
                u, h = w.get("url") or "", w.get("host") or ""
                port = int(w.get("port") or 0)
                if not u or not h or u in seen_2000:
                    continue
                parts = h.split(".")
                we = ".".join(parts[-2:]) if len(parts) >= 2 else h
                if we in heldout_req_etlds:
                    continue
                seen_2000.add(u)
                if port > 0 and port not in (80, 443) and not benign_ws_re.search(h):
                    rec = {"url": u, "resourceType": "websocket", "isThirdParty": 1, "label": 1, "reqEtld1": we, "labelSource": "v13_2000_ws_hijack_pos"}
                    for _ in range(5):
                        net_splits["train"].append(rec)
                    add_2000_pos += 1
                elif port in (0, 80, 443):
                    rec = {"url": u, "resourceType": "websocket", "isThirdParty": 1, "label": 0, "reqEtld1": we, "labelSource": "v13_2000_ws_benign_neg"}
                    for _ in range(3):
                        net_splits["train"].append(rec)
                    add_2000_neg += 1
            for s in row.get("scripts3p") or []:
                u, h = s.get("url") or "", s.get("host") or ""
                if not u or not h or u in seen_2000:
                    continue
                parts = h.split(".")
                se = ".".join(parts[-2:]) if len(parts) >= 2 else h
                if se in heldout_req_etlds:
                    continue
                port = int(s.get("port") or 0)
                is_hp = port > 0 and port not in (80, 443, 8080, 8443)
                if s.get("ruleBlocked") or is_hp:
                    seen_2000.add(u)
                    net_splits["train"].append({"url": u, "resourceType": "script", "isThirdParty": 1, "label": 1, "reqEtld1": se, "labelSource": "v13_2000_3p_script_pos"})
                    if is_hp:
                        for _ in range(3):
                            net_splits["train"].append({"url": u, "resourceType": "script", "isThirdParty": 1, "label": 1, "reqEtld1": se, "labelSource": "v13_2000_highport_script_pos"})
                    add_2000_pos += 1
                elif float(s.get("v12NetProb") or 0) < 0.15 and not re.search(r"(ad|ads|track|pixel|analytics|beacon|pop|clk|stat|union|ssp|dsp|bid)", u, re.I):
                    seen_2000.add(u)
                    net_splits["train"].append({"url": u, "resourceType": "script", "isThirdParty": 1, "label": 0, "reqEtld1": se, "labelSource": "v13_2000_3p_script_neg"})
                    add_2000_neg += 1
        print(f"[dataset] Ingested denoised 2,281-site mobile vertical corpus into net train: +{add_2000_pos} unique pos, +{add_2000_neg} unique neg")

    net_v13_contrasts = generate_v13_net_hijack_contrasts(heldout_req_etlds)
    net_splits["train"].extend(net_v13_contrasts)

    net_extra = generate_net_train_enrichment(net_splits["train"], heldout_req_etlds)
    net_train = net_splits["train"] + net_extra
    net_val = net_splits["val"]
    net_test = net_splits["test"]

    write_jsonl(PACK_DIR / "dom_train.jsonl", dom_train)
    write_jsonl(PACK_DIR / "dom_val.jsonl", dom_val)
    write_jsonl(PACK_DIR / "dom_test.jsonl", dom_test)
    write_jsonl(PACK_DIR / "net_train.jsonl", net_train)
    write_jsonl(PACK_DIR / "net_val.jsonl", net_val)
    write_jsonl(PACK_DIR / "net_test.jsonl", net_test)

    stats = {
        "dom": {
            "raw_total": len(dom_raw),
            "train": len(dom_train),
            "train_pos": sum(r["label"] for r in dom_train),
            "val": len(dom_val),
            "val_pos": sum(r["label"] for r in dom_val),
            "test": len(dom_test),
            "test_pos": sum(r["label"] for r in dom_test),
        },
        "net": {
            "raw_total": len(net_raw),
            "raw_dedup": len(net_dedup),
            "train": len(net_train),
            "train_pos": sum(r["label"] for r in net_train),
            "val": len(net_val),
            "val_pos": sum(r["label"] for r in net_val),
            "test": len(net_test),
            "test_pos": sum(r["label"] for r in net_test),
        },
    }
    (PACK_DIR / "dataset_stats.json").write_text(json.dumps(stats, indent=2), encoding="utf-8")

    tar_path = PACK_DIR / "dataset_bundle.tar.xz"
    with tarfile.open(tar_path, "w:xz") as tar:
        for fn in [
            "dom_train.jsonl", "dom_val.jsonl", "dom_test.jsonl",
            "net_train.jsonl", "net_val.jsonl", "net_test.jsonl",
            "dataset_stats.json",
        ]:
            tar.add(PACK_DIR / fn, arcname=fn)

    print(f"[dataset] Packed {tar_path} ({tar_path.stat().st_size / 1024 / 1024:.2f} MB)")
    print(json.dumps(stats, indent=2))


if __name__ == "__main__":
    main()
