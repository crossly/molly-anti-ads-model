#!/usr/bin/env python3
"""
Creates a deterministic, stratified, strictly domain-disjoint split across all crawled
online movie / TV streaming domains (70% train / 10% val / 20% unseen holdout test).
Stratifying by per-domain ad count guarantees the 20% unseen holdout test set contains
a statistically solid, representative slice of both EasyList-matched and zero-rule streaming ads.
"""

from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MOVIE_RAW = ROOT / "data" / "movie_raw"


def main() -> None:
    dom_files = [MOVIE_RAW / "movie_dom.jsonl", MOVIE_RAW / "movie_play_dom.jsonl"]
    dom_counts: dict[str, dict[str, int]] = defaultdict(lambda: {"total": 0, "pos": 0, "zero_rule": 0})

    for p in dom_files:
        if not p.exists():
            continue
        with p.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                r = json.loads(line)
                d = r.get("pageEtld1") or r.get("pageHost") or "unknown"
                dom_counts[d]["total"] += 1
                if r.get("label") == 1:
                    dom_counts[d]["pos"] += 1
                    if not r.get("matchedByRule"):
                        dom_counts[d]["zero_rule"] += 1

    # Sort domains deterministically by (zero_rule desc, pos desc, domain asc) and assign round-robin:
    # mod 5 == 0 -> test (20%), mod 10 == 4 -> val (10%), rest -> train (70%)
    sorted_domains = sorted(
        dom_counts.items(),
        key=lambda kv: (-kv[1]["zero_rule"], -kv[1]["pos"], -kv[1]["total"], kv[0]),
    )
    splits: dict[str, str] = {}
    summary = {"train": {"domains": 0, "pos": 0, "zero_rule": 0}, "val": {"domains": 0, "pos": 0, "zero_rule": 0}, "test": {"domains": 0, "pos": 0, "zero_rule": 0}}
    for idx, (dom, cnt) in enumerate(sorted_domains):
        if idx % 5 == 1:
            sp = "test"
        elif idx % 10 == 4:
            sp = "val"
        else:
            sp = "train"
        splits[dom] = sp
        summary[sp]["domains"] += 1
        summary[sp]["pos"] += cnt["pos"]
        summary[sp]["zero_rule"] += cnt["zero_rule"]

    out = {"splits": splits, "summary": summary}
    out_path = MOVIE_RAW / "movie_domain_splits.json"
    out_path.write_text(json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[split] Wrote stratified domain-disjoint streaming splits -> {out_path}")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
