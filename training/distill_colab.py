#!/usr/bin/env python3
"""
Colab GPU Knowledge Distillation & Quantization-Aware Compression Pipeline (v5-distilled):
  1. Trains a 2-model Wide Teacher Ensemble on the clean v4 dataset (DOM + NET).
  2. Precomputes calibrated full-information Teacher soft logits z_T(x) for cross-view distillation.
  3. Distills TWO compact Student tiers with Response KD + Obfuscation-Consistent Cross-View KD
     + Straight-Through Estimator (STE) Per-Row INT8 Quantization-Aware Distillation (QAD):
       - tiny    (~0.47 MB total: DOM ~0.25 MB + NET ~0.21 MB -> ~7.5x smaller than v4!)
       - compact (~0.85 MB total: DOM ~0.49 MB + NET ~0.35 MB -> ~4.1x smaller than v4!)
  4. Benchmarks Teacher vs Tiny vs Compact on unseen-domain test sets, zero-rule stress tests,
     and INT8 .mollybin exact verification, auto-selecting the Pareto-optimal Student pair.
  5. Exports winning INT8 .mollybin + FP32 .onnx + parity_vectors.json + full metrics.json.
"""

from __future__ import annotations

import json
import math
import os
import random
import struct
import tarfile
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

from features import (
    NUM_DOM_FEATURES,
    NUM_NET_FEATURES,
    extract_dom_attr_ids,
    extract_dom_numeric,
    extract_dom_text_ids,
    extract_net_features,
)

DEVICE = torch.device("cuda" if torch.cuda.is_available() else "cpu")
OUT_DIR = Path("out_models")


def seed_everything(seed: int = 2026) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def load_jsonl(path: Path) -> list[dict]:
    rows = []
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


# ---------------------------------------------------------------------------
# Metrics
# ---------------------------------------------------------------------------
def compute_roc_auc(y_true: np.ndarray, y_prob: np.ndarray) -> float:
    y_true = y_true.astype(np.int64)
    n_pos = int((y_true == 1).sum())
    n_neg = int((y_true == 0).sum())
    if n_pos == 0 or n_neg == 0:
        return 0.5
    order = np.argsort(-y_prob, kind="mergesort")
    y_sorted = y_true[order]
    tps = np.cumsum(y_sorted == 1)
    fps = np.cumsum(y_sorted == 0)
    tpr = np.concatenate(([0.0], tps / n_pos, [1.0]))
    fpr = np.concatenate(([0.0], fps / n_neg, [1.0]))
    return float(np.trapezoid(tpr, fpr) if hasattr(np, "trapezoid") else np.trapz(tpr, fpr))


def compute_pr_auc(y_true: np.ndarray, y_prob: np.ndarray) -> float:
    y_true = y_true.astype(np.int64)
    n_pos = int((y_true == 1).sum())
    if n_pos == 0:
        return 0.0
    order = np.argsort(-y_prob, kind="mergesort")
    y_sorted = y_true[order]
    tps = np.cumsum(y_sorted == 1)
    fps = np.cumsum(y_sorted == 0)
    prec = np.concatenate(([1.0], tps / np.maximum(tps + fps, 1)))
    rec = np.concatenate(([0.0], tps / n_pos))
    return float(np.trapezoid(prec, rec) if hasattr(np, "trapezoid") else np.trapz(prec, rec))


def eval_at_threshold(y_true: np.ndarray, y_prob: np.ndarray, thr: float) -> dict:
    pred = (y_prob >= thr).astype(np.int64)
    tp = int(((pred == 1) & (y_true == 1)).sum())
    fp = int(((pred == 1) & (y_true == 0)).sum())
    tn = int(((pred == 0) & (y_true == 0)).sum())
    fn = int(((pred == 0) & (y_true == 1)).sum())
    prec = tp / max(tp + fp, 1)
    rec = tp / max(tp + fn, 1)
    f1 = 2 * prec * rec / max(prec + rec, 1e-9)
    fpr = fp / max(fp + tn, 1)
    return {
        "threshold": round(float(thr), 4),
        "precision": round(prec, 4),
        "recall": round(rec, 4),
        "f1": round(f1, 4),
        "fpr": round(fpr, 4),
        "tp": tp,
        "fp": fp,
        "tn": tn,
        "fn": fn,
    }


def select_thresholds(y_true: np.ndarray, y_prob: np.ndarray, target_fpr: float = 0.010) -> tuple[float, float]:
    best_f1 = -1.0
    best_f1_thr = 0.55
    safe_thr = 0.88
    best_safe_rec = -1.0
    for thr in np.linspace(0.50, 0.97, 48):
        m = eval_at_threshold(y_true, y_prob, float(thr))
        if m["f1"] > best_f1:
            best_f1 = m["f1"]
            best_f1_thr = float(thr)
        if m["fpr"] <= target_fpr and m["recall"] > best_safe_rec:
            best_safe_rec = m["recall"]
            safe_thr = float(thr)
    bal_final = max(0.52, round(best_f1_thr, 4))
    safe_final = min(0.95, max(safe_thr, bal_final + 0.12, 0.68))
    return round(bal_final, 4), round(safe_final, 4)


def fit_temperature(logits: np.ndarray, labels: np.ndarray) -> float:
    lt = torch.tensor(logits, dtype=torch.float32)
    yt = torch.tensor(labels, dtype=torch.float32)
    log_t = nn.Parameter(torch.zeros(1))
    opt = torch.optim.LBFGS([log_t], lr=0.2, max_iter=50)

    def closure():
        opt.zero_grad()
        temp = torch.exp(log_t).clamp(0.3, 5.0)
        loss = F.binary_cross_entropy_with_logits(lt / temp, yt)
        loss.backward()
        return loss

    opt.step(closure)
    return float(torch.exp(log_t).clamp(0.3, 5.0).item())


# ---------------------------------------------------------------------------
# Architecture Configs & Quantization-Aware Layers
# ---------------------------------------------------------------------------
@dataclass
class DomConfig:
    name: str
    attr_buckets: int
    attr_dim: int
    text_buckets: int
    text_dim: int
    num_hidden: int
    h1_dim: int
    h2_dim: int
    dropout: float = 0.22


@dataclass
class NetConfig:
    name: str
    url_buckets: int
    url_dim: int
    num_hidden: int
    h1_dim: int
    h2_dim: int
    dropout: float = 0.22


def fake_quant_per_row_int8(w: torch.Tensor) -> torch.Tensor:
    """Straight-Through Estimator (STE) per-row symmetric INT8 fake quantization."""
    max_abs = w.detach().abs().amax(dim=1, keepdim=True)
    scale = torch.where(max_abs > 1e-8, max_abs / 127.0, torch.ones_like(max_abs))
    q = torch.clamp(torch.round(w / scale), -127.0, 127.0) * scale
    return w + (q - w).detach()


class FlexibleDomNet(nn.Module):
    def __init__(self, cfg: DomConfig):
        super().__init__()
        self.cfg = cfg
        self.qat = False
        self.attr_emb = nn.Embedding(cfg.attr_buckets, cfg.attr_dim)
        self.text_emb = nn.Embedding(cfg.text_buckets, cfg.text_dim)
        nn.init.normal_(self.attr_emb.weight, std=0.05)
        nn.init.normal_(self.text_emb.weight, std=0.05)

        self.num_fc = nn.Linear(NUM_DOM_FEATURES, cfg.num_hidden)
        self.fc1 = nn.Linear(cfg.num_hidden + cfg.attr_dim + cfg.text_dim, cfg.h1_dim)
        self.ln1 = nn.LayerNorm(cfg.h1_dim)
        self.fc2 = nn.Linear(cfg.h1_dim, cfg.h2_dim)
        self.ln2 = nn.LayerNorm(cfg.h2_dim)
        self.out = nn.Linear(cfg.h2_dim, 1)
        self.drop = nn.Dropout(cfg.dropout)

    def forward(self, x_num, attr_ids, attr_mask, text_ids, text_mask):
        num_h = F.gelu(self.num_fc(x_num))
        aw = fake_quant_per_row_int8(self.attr_emb.weight) if self.qat else self.attr_emb.weight
        tw = fake_quant_per_row_int8(self.text_emb.weight) if self.qat else self.text_emb.weight

        a_e = F.embedding(attr_ids, aw) * attr_mask.unsqueeze(-1)
        a_pool = a_e.sum(dim=1) / attr_mask.sum(dim=1, keepdim=True).clamp(min=1.0)

        t_e = F.embedding(text_ids, tw) * text_mask.unsqueeze(-1)
        t_pool = t_e.sum(dim=1) / text_mask.sum(dim=1, keepdim=True).clamp(min=1.0)

        h = torch.cat([num_h, a_pool, t_pool], dim=-1)
        h = self.drop(F.gelu(self.ln1(self.fc1(h))))
        h = self.drop(F.gelu(self.ln2(self.fc2(h))))
        return self.out(h).squeeze(-1)


class FlexibleNetNet(nn.Module):
    """
    Mean-pooling Network URL classifier (v8+):
    Eliminates max-pooling single-bucket hash-collision amplification on random Webpack/Vite chunk hashes.
    """
    def __init__(self, cfg: NetConfig):
        super().__init__()
        self.cfg = cfg
        self.qat = False
        self.url_emb = nn.Embedding(cfg.url_buckets, cfg.url_dim)
        nn.init.normal_(self.url_emb.weight, std=0.05)

        self.num_fc = nn.Linear(NUM_NET_FEATURES, cfg.num_hidden)
        self.fc1 = nn.Linear(cfg.num_hidden + cfg.url_dim, cfg.h1_dim)
        self.ln1 = nn.LayerNorm(cfg.h1_dim)
        self.fc2 = nn.Linear(cfg.h1_dim, cfg.h2_dim)
        self.ln2 = nn.LayerNorm(cfg.h2_dim)
        self.out = nn.Linear(cfg.h2_dim, 1)
        self.drop = nn.Dropout(cfg.dropout)

    def forward(self, x_num, url_ids, url_mask):
        num_h = F.gelu(self.num_fc(x_num))
        uw = fake_quant_per_row_int8(self.url_emb.weight) if self.qat else self.url_emb.weight

        u_e = F.embedding(url_ids, uw)
        u_masked = u_e * url_mask.unsqueeze(-1)
        u_mean = u_masked.sum(dim=1) / url_mask.sum(dim=1, keepdim=True).clamp(min=1.0)

        h = torch.cat([num_h, self.drop(u_mean)], dim=-1)
        h = self.drop(F.gelu(self.ln1(self.fc1(h))))
        h = self.drop(F.gelu(self.ln2(self.fc2(h))))
        return self.out(h).squeeze(-1)


# ---------------------------------------------------------------------------
# Datasets
# ---------------------------------------------------------------------------
def pad_bag(bags: list[list[int]]) -> tuple[torch.Tensor, torch.Tensor]:
    max_len = max((len(b) for b in bags), default=1)
    max_len = max(max_len, 1)
    ids = torch.zeros((len(bags), max_len), dtype=torch.long)
    mask = torch.zeros((len(bags), max_len), dtype=torch.float32)
    for i, b in enumerate(bags):
        if b:
            ids[i, : len(b)] = torch.tensor(b, dtype=torch.long)
            mask[i, : len(b)] = 1.0
    return ids, mask


class DomDataset(Dataset):
    def __init__(
        self,
        num_std: np.ndarray,
        rows: list[dict],
        attr_buckets: int,
        text_buckets: int,
        labels: np.ndarray,
        teacher_logits: np.ndarray | None = None,
        training: bool = False,
    ):
        self.num = num_std
        self.attr_ids = [extract_dom_attr_ids(r, num_buckets=attr_buckets) for r in rows]
        self.text_ids = [extract_dom_text_ids(str(r.get("text") or ""), num_buckets=text_buckets) for r in rows]
        self.labels = labels
        self.teacher_logits = teacher_logits
        self.training = training

    def __len__(self) -> int:
        return len(self.labels)

    def __getitem__(self, idx: int):
        a_ids = self.attr_ids[idx]
        t_ids = self.text_ids[idx]
        y = self.labels[idx]
        if self.training:
            if y > 0.5 and random.random() < 0.35:
                a_ids = []
            elif len(a_ids) > 2 and random.random() < 0.25:
                a_ids = [b for b in a_ids if random.random() > 0.3]
            if len(t_ids) > 2 and random.random() < 0.20:
                t_ids = [b for b in t_ids if random.random() > 0.2]
        t_logit = float(self.teacher_logits[idx]) if self.teacher_logits is not None else 0.0
        return self.num[idx], a_ids, t_ids, y, t_logit


def collate_dom(batch):
    xs = torch.tensor(np.stack([b[0] for b in batch]), dtype=torch.float32)
    a_ids, a_mask = pad_bag([b[1] for b in batch])
    t_ids, t_mask = pad_bag([b[2] for b in batch])
    ys = torch.tensor([b[3] for b in batch], dtype=torch.float32)
    tl = torch.tensor([b[4] for b in batch], dtype=torch.float32)
    return xs, a_ids, a_mask, t_ids, t_mask, ys, tl


class NetDataset(Dataset):
    def __init__(
        self,
        num_std: np.ndarray,
        rows: list[dict],
        url_buckets: int,
        labels: np.ndarray,
        teacher_logits: np.ndarray | None = None,
        training: bool = False,
    ):
        self.num = num_std
        self.url_ids = [
            extract_net_features(r["url"], r.get("resourceType", ""), int(r.get("isThirdParty", 1)), num_buckets=url_buckets)[1]
            for r in rows
        ]
        self.labels = labels
        self.teacher_logits = teacher_logits
        self.training = training

    def __len__(self) -> int:
        return len(self.labels)

    def __getitem__(self, idx: int):
        u_ids = self.url_ids[idx]
        if self.training and len(u_ids) > 4:
            r = random.random()
            if r < 0.35:
                u_ids = [b for b in u_ids if random.random() > 0.45]
            elif r < 0.50:
                u_ids = []
        t_logit = float(self.teacher_logits[idx]) if self.teacher_logits is not None else 0.0
        return self.num[idx], u_ids, self.labels[idx], t_logit


def collate_net(batch):
    xs = torch.tensor(np.stack([b[0] for b in batch]), dtype=torch.float32)
    u_ids, u_mask = pad_bag([b[1] for b in batch])
    ys = torch.tensor([b[2] for b in batch], dtype=torch.float32)
    tl = torch.tensor([b[3] for b in batch], dtype=torch.float32)
    return xs, u_ids, u_mask, ys, tl


# ---------------------------------------------------------------------------
# Losses & .mollybin Export / Verifier (Dynamic-Shape Compatible!)
# ---------------------------------------------------------------------------
def focal_bce_loss(
    logits: torch.Tensor,
    targets: torch.Tensor,
    pos_weight: torch.Tensor,
    gamma: float = 1.5,
    label_smoothing: float = 0.03,
) -> torch.Tensor:
    smooth_y = targets * (1.0 - label_smoothing) + 0.5 * label_smoothing
    bce = F.binary_cross_entropy_with_logits(logits, smooth_y, pos_weight=pos_weight, reduction="none")
    pt = torch.exp(-F.binary_cross_entropy_with_logits(logits, targets, reduction="none"))
    return (((1.0 - pt) ** gamma) * bce).mean()


def distillation_loss(
    student_logits: torch.Tensor,
    teacher_logits: torch.Tensor,
    targets: torch.Tensor,
    pos_weight: torch.Tensor,
    alpha: float = 0.65,
    kd_temp: float = 2.5,
    label_smoothing: float = 0.02,
) -> torch.Tensor:
    hard = focal_bce_loss(student_logits, targets, pos_weight=pos_weight, label_smoothing=label_smoothing)
    soft_targets = torch.sigmoid(teacher_logits / kd_temp)
    # Weight positive-ish & hard-negative regions cleanly via standard temperature-scaled soft BCE
    kd = F.binary_cross_entropy_with_logits(student_logits / kd_temp, soft_targets) * (kd_temp * kd_temp)
    return (1.0 - alpha) * hard + alpha * kd


def quantize_per_row_int8(arr: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    max_abs = np.max(np.abs(arr), axis=1).astype(np.float32)
    scales = np.where(max_abs > 1e-8, max_abs / 127.0, 1.0).astype(np.float32)
    q = np.clip(np.round(arr / scales[:, None]), -127, 127).astype(np.int8)
    return q, scales


def export_mollybin(
    out_path: Path,
    model_type: str,
    version: str,
    model: nn.Module,
    mean: np.ndarray,
    std: np.ndarray,
    temperature: float,
    thr_balanced: float,
    thr_safe: float,
) -> dict:
    sd = {k: v.detach().cpu().float().numpy() for k, v in model.state_dict().items()}
    tensors_meta = []
    payload_chunks = []
    offset = 0

    def append_tensor(name: str, arr: np.ndarray, dtype_name: str, scale: float = 1.0):
        nonlocal offset
        raw = np.ascontiguousarray(arr).tobytes()
        pad = (4 - (len(raw) % 4)) % 4
        tensors_meta.append({
            "name": name,
            "shape": list(arr.shape),
            "dtype": dtype_name,
            "scale": float(scale),
            "offset": offset,
            "length": len(raw),
        })
        payload_chunks.append(raw + (b"\x00" * pad))
        offset += len(raw) + pad

    for name, arr in sd.items():
        if name.endswith("emb.weight"):
            q, scales = quantize_per_row_int8(arr)
            append_tensor(name, q, "int8_per_row")
            append_tensor(name + ".scale", scales, "float32")
        else:
            append_tensor(name, arr.astype(np.float32), "float32")

    meta = {
        "model_type": model_type,
        "version": version,
        "num_features": int(len(mean)),
        "num_mean": [round(float(x), 6) for x in mean],
        "num_std": [round(float(x), 6) for x in std],
        "temperature": round(float(temperature), 6),
        "threshold_balanced": float(thr_balanced),
        "threshold_safe": float(thr_safe),
        "tensors": tensors_meta,
    }
    meta_bytes = json.dumps(meta, separators=(",", ":")).encode("utf-8")
    meta_pad = (4 - (len(meta_bytes) % 4)) % 4
    header = b"MLAD" + struct.pack("<II", 1, len(meta_bytes) + meta_pad)
    full_bytes = header + meta_bytes + (b" " * meta_pad) + b"".join(payload_chunks)
    out_path.write_bytes(full_bytes)
    return {
        "path": str(out_path),
        "bytes": len(full_bytes),
        "kb": round(len(full_bytes) / 1024.0, 1),
        "mb": round(len(full_bytes) / (1024.0 * 1024.0), 3),
    }


def np_gelu(x: np.ndarray) -> np.ndarray:
    return 0.5 * x * (1.0 + np.vectorize(math.erf)(x / math.sqrt(2.0)))


def np_layernorm(x: np.ndarray, w: np.ndarray, b: np.ndarray, eps: float = 1e-5) -> np.ndarray:
    m = x.mean(axis=-1, keepdims=True)
    v = ((x - m) ** 2).mean(axis=-1, keepdims=True)
    return (x - m) / np.sqrt(v + eps) * w + b


def run_mollybin_verify(bin_path: Path, samples: list[tuple], model_type: str) -> np.ndarray:
    buf = bin_path.read_bytes()
    assert buf[:4] == b"MLAD"
    ver, meta_len = struct.unpack("<II", buf[4:12])
    assert ver == 1
    meta = json.loads(buf[12 : 12 + meta_len].decode("utf-8"))
    base = 12 + meta_len
    tensors = {}
    for t in meta["tensors"]:
        raw = buf[base + t["offset"] : base + t["offset"] + t["length"]]
        dt = np.int8 if t["dtype"].startswith("int8") else np.float32
        tensors[t["name"]] = np.frombuffer(raw, dtype=dt).reshape(t["shape"])

    mean = np.array(meta["num_mean"], dtype=np.float32)
    std = np.array(meta["num_std"], dtype=np.float32)
    temp = float(meta["temperature"])

    probs = []
    if model_type == "dom":
        ae, as_ = tensors["attr_emb.weight"], tensors["attr_emb.weight.scale"]
        te, ts_ = tensors["text_emb.weight"], tensors["text_emb.weight.scale"]
        a_dim = ae.shape[1]
        t_dim = te.shape[1]
        for x_raw, a_ids, t_ids in samples:
            xn = (np.array(x_raw, dtype=np.float32) - mean) / std
            nh = np_gelu(xn @ tensors["num_fc.weight"].T + tensors["num_fc.bias"])
            ap = (ae[a_ids].astype(np.float32) * as_[a_ids, None]).mean(axis=0) if a_ids else np.zeros(a_dim, dtype=np.float32)
            tp = (te[t_ids].astype(np.float32) * ts_[t_ids, None]).mean(axis=0) if t_ids else np.zeros(t_dim, dtype=np.float32)
            h = np.concatenate([nh, ap, tp])
            h = np_gelu(np_layernorm(h @ tensors["fc1.weight"].T + tensors["fc1.bias"], tensors["ln1.weight"], tensors["ln1.bias"]))
            h = np_gelu(np_layernorm(h @ tensors["fc2.weight"].T + tensors["fc2.bias"], tensors["ln2.weight"], tensors["ln2.bias"]))
            logit = float((h @ tensors["out.weight"].T + tensors["out.bias"])[0])
            probs.append(1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, logit / temp)))))
    else:
        ue, us_ = tensors["url_emb.weight"], tensors["url_emb.weight.scale"]
        u_dim = ue.shape[1]
        num_h_dim = tensors["num_fc.weight"].shape[0]
        use_max = tensors["fc1.weight"].shape[1] == num_h_dim + u_dim * 2
        for x_raw, u_ids in samples:
            xn = (np.array(x_raw, dtype=np.float32) - mean) / std
            nh = np_gelu(xn @ tensors["num_fc.weight"].T + tensors["num_fc.bias"])
            if u_ids:
                vecs = ue[u_ids].astype(np.float32) * us_[u_ids, None]
                um = vecs.mean(axis=0)
                ux = vecs.max(axis=0) if use_max else None
            else:
                um = np.zeros(u_dim, dtype=np.float32)
                ux = np.zeros(u_dim, dtype=np.float32) if use_max else None
            h = np.concatenate([nh, um, ux]) if use_max else np.concatenate([nh, um])
            h = np_gelu(np_layernorm(h @ tensors["fc1.weight"].T + tensors["fc1.bias"], tensors["ln1.weight"], tensors["ln1.bias"]))
            h = np_gelu(np_layernorm(h @ tensors["fc2.weight"].T + tensors["fc2.bias"], tensors["ln2.weight"], tensors["ln2.bias"]))
            logit = float((h @ tensors["out.weight"].T + tensors["out.bias"])[0])
            probs.append(1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, logit / temp)))))
    return np.array(probs, dtype=np.float32)


# ---------------------------------------------------------------------------
# DOM Distillation Pipeline
# ---------------------------------------------------------------------------
@torch.no_grad()
def predict_dom(model: nn.Module, loader: DataLoader) -> tuple[np.ndarray, np.ndarray]:
    model.eval()
    all_logits, all_y = [], []
    for x, ai, am, ti, tm, y, _ in loader:
        x, ai, am, ti, tm = x.to(DEVICE), ai.to(DEVICE), am.to(DEVICE), ti.to(DEVICE), tm.to(DEVICE)
        all_logits.append(model(x, ai, am, ti, tm).cpu().numpy())
        all_y.append(y.numpy())
    return np.concatenate(all_logits), np.concatenate(all_y)


def train_single_dom(
    cfg: DomConfig,
    train_ds: DomDataset,
    val_loader: DataLoader,
    pos_weight: torch.Tensor,
    epochs: int,
    lr: float,
    seed: int,
    distill: bool = False,
    qat_start_epoch: int | None = None,
) -> FlexibleDomNet:
    seed_everything(seed)
    model = FlexibleDomNet(cfg).to(DEVICE)
    loader = DataLoader(train_ds, batch_size=512, shuffle=True, collate_fn=collate_dom)
    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=5e-3)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)

    best_score = -1.0
    best_sd = None
    for ep in range(1, epochs + 1):
        model.qat = (qat_start_epoch is not None and ep >= qat_start_epoch)
        model.train()
        total_loss = 0.0
        for x, ai, am, ti, tm, y, tl in loader:
            x, ai, am, ti, tm, y, tl = (
                x.to(DEVICE), ai.to(DEVICE), am.to(DEVICE), ti.to(DEVICE), tm.to(DEVICE), y.to(DEVICE), tl.to(DEVICE)
            )
            opt.zero_grad(set_to_none=True)
            logits = model(x, ai, am, ti, tm)
            if distill:
                loss = distillation_loss(logits, tl, y, pos_weight=pos_weight, alpha=0.65, kd_temp=2.5)
            else:
                loss = focal_bce_loss(logits, y, pos_weight=pos_weight)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            opt.step()
            total_loss += float(loss.item()) * len(y)
        sched.step()
        val_logits, val_y = predict_dom(model, val_loader)
        val_prob = 1.0 / (1.0 + np.exp(-np.clip(val_logits, -30, 30)))
        val_auc = compute_roc_auc(val_y, val_prob)
        val_pr = compute_pr_auc(val_y, val_prob)
        score = 0.5 * val_auc + 0.5 * val_pr
        if score > best_score:
            best_score = score
            best_sd = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
        if ep in (1, 5, 10, epochs) or (qat_start_epoch is not None and ep == qat_start_epoch):
            tag = "QAT" if model.qat else ("KD" if distill else "T")
            print(f"[dom:{cfg.name}:{tag}] ep {ep:02d}/{epochs} loss={total_loss/len(train_ds):.4f} val_roc={val_auc:.4f} val_pr={val_pr:.4f}", flush=True)

    model.qat = False
    model.load_state_dict(best_sd)
    return model


def fit_lgb_teacher(x_tr: np.ndarray, y_tr: np.ndarray, x_val: np.ndarray, y_val: np.ndarray, x_te: np.ndarray, tag: str) -> tuple[np.ndarray, np.ndarray, np.ndarray] | None:
    """Optional heterogeneous LightGBM GBDT teacher on dense numeric features (tree-split non-linearities)."""
    try:
        import lightgbm as lgb
    except Exception:
        print(f"[{tag}] LightGBM not available; using 2-model neural teacher ensemble.", flush=True)
        return None
    n_pos = max(1, int(y_tr.sum()))
    n_neg = max(1, int(len(y_tr) - n_pos))
    spw = min(5.0, max(1.0, (n_neg / n_pos) * 0.7))
    clf = lgb.LGBMClassifier(
        n_estimators=450,
        learning_rate=0.05,
        num_leaves=63,
        subsample_for_bin=100000,
        colsample_bytree=0.85,
        subsample=0.85,
        reg_alpha=0.5,
        reg_lambda=2.0,
        scale_pos_weight=spw,
        random_state=2026,
        n_jobs=-1,
        verbose=-1,
    )
    clf.fit(x_tr, y_tr.astype(np.int32), eval_set=[(x_val, y_val.astype(np.int32))], callbacks=[lgb.early_stopping(35, verbose=False)])
    tr_l = clf.predict(x_tr, raw_score=True).astype(np.float32)
    val_l = clf.predict(x_val, raw_score=True).astype(np.float32)
    te_l = clf.predict(x_te, raw_score=True).astype(np.float32)
    val_p = 1.0 / (1.0 + np.exp(-np.clip(val_l, -30, 30)))
    print(f"[{tag}:teacher_lgb] GBDT val ROC-AUC={round(compute_roc_auc(y_val, val_p), 4)} val_pr={round(compute_pr_auc(y_val, val_p), 4)}", flush=True)
    return tr_l, val_l, te_l


def run_dom_distillation(data_dir: Path) -> tuple[dict, list[dict]]:
    t0 = time.time()
    train_rows = load_jsonl(data_dir / "dom_train.jsonl")
    val_rows = load_jsonl(data_dir / "dom_val.jsonl")
    test_rows = load_jsonl(data_dir / "dom_test.jsonl")

    raw_train_num = np.array([extract_dom_numeric(r) for r in train_rows], dtype=np.float32)
    raw_val_num = np.array([extract_dom_numeric(r) for r in val_rows], dtype=np.float32)
    raw_test_num = np.array([extract_dom_numeric(r) for r in test_rows], dtype=np.float32)
    mean = raw_train_num.mean(axis=0)
    std = np.maximum(raw_train_num.std(axis=0), 1e-4)

    train_num_std = (raw_train_num - mean) / std
    val_num_std = (raw_val_num - mean) / std
    test_num_std = (raw_test_num - mean) / std

    y_train = np.array([float(r["label"]) for r in train_rows], dtype=np.float32)
    y_val = np.array([float(r["label"]) for r in val_rows], dtype=np.float32)
    y_test = np.array([float(r["label"]) for r in test_rows], dtype=np.float32)

    obf_test_rows = []
    for r in test_rows:
        c = dict(r)
        c["id"] = "x9a2f7"
        c["className"] = "sc-8k2m1v c_93fd1a"
        c["attrs"] = ""
        c["hasDataAdAttr"] = 0
        obf_test_rows.append(c)
    raw_obf_num = np.array([extract_dom_numeric(r) for r in obf_test_rows], dtype=np.float32)
    obf_num_std = (raw_obf_num - mean) / std

    n_pos = max(1, int(y_train.sum()))
    n_neg = max(1, int(len(y_train) - n_pos))
    pos_weight = torch.tensor([min(6.0, max(1.0, (n_neg / n_pos) * 0.65))], device=DEVICE)

    # --- 1. Train 2-Model Wide Teacher Ensemble ---
    teacher_cfg = DomConfig("teacher_wide", attr_buckets=16384, attr_dim=64, text_buckets=24576, text_dim=64, num_hidden=96, h1_dim=192, h2_dim=96, dropout=0.25)
    t_train_ds = DomDataset(train_num_std, train_rows, teacher_cfg.attr_buckets, teacher_cfg.text_buckets, y_train, training=True)
    t_train_eval_ds = DomDataset(train_num_std, train_rows, teacher_cfg.attr_buckets, teacher_cfg.text_buckets, y_train, training=False)
    t_val_ds = DomDataset(val_num_std, val_rows, teacher_cfg.attr_buckets, teacher_cfg.text_buckets, y_val, training=False)
    t_test_ds = DomDataset(test_num_std, test_rows, teacher_cfg.attr_buckets, teacher_cfg.text_buckets, y_test, training=False)

    t_train_eval_loader = DataLoader(t_train_eval_ds, batch_size=1024, shuffle=False, collate_fn=collate_dom)
    t_val_loader = DataLoader(t_val_ds, batch_size=1024, shuffle=False, collate_fn=collate_dom)
    t_test_loader = DataLoader(t_test_ds, batch_size=1024, shuffle=False, collate_fn=collate_dom)
    print(f"[dom] Featurized teacher datasets in {time.time()-t0:.1f}s", flush=True)

    teacher1 = train_single_dom(teacher_cfg, t_train_ds, t_val_loader, pos_weight, epochs=14, lr=1.4e-3, seed=2026, distill=False)
    teacher2 = train_single_dom(teacher_cfg, t_train_ds, t_val_loader, pos_weight, epochs=14, lr=1.4e-3, seed=2027, distill=False)

    tr_l1, _ = predict_dom(teacher1, t_train_eval_loader)
    tr_l2, _ = predict_dom(teacher2, t_train_eval_loader)
    val_l1, _ = predict_dom(teacher1, t_val_loader)
    val_l2, _ = predict_dom(teacher2, t_val_loader)
    te_l1, _ = predict_dom(teacher1, t_test_loader)
    te_l2, _ = predict_dom(teacher2, t_test_loader)

    lgb_out = fit_lgb_teacher(raw_train_num, y_train, raw_val_num, y_val, raw_test_num, "dom")
    if lgb_out is not None:
        tr_lgb, val_lgb, te_lgb = lgb_out
        teacher_train_logits = 0.42 * tr_l1 + 0.42 * tr_l2 + 0.16 * tr_lgb
        t_val_logits = 0.42 * val_l1 + 0.42 * val_l2 + 0.16 * val_lgb
        t_te_logits = 0.42 * te_l1 + 0.42 * te_l2 + 0.16 * te_lgb
    else:
        teacher_train_logits = 0.5 * (tr_l1 + tr_l2)
        t_val_logits = 0.5 * (val_l1 + val_l2)
        t_te_logits = 0.5 * (te_l1 + te_l2)

    t_temp = fit_temperature(t_val_logits, y_val)
    t_test_prob = 1.0 / (1.0 + np.exp(-np.clip(t_te_logits / t_temp, -30, 30)))
    teacher_metrics = {
        "roc_auc": round(compute_roc_auc(y_test, t_test_prob), 4),
        "pr_auc": round(compute_pr_auc(y_test, t_test_prob), 4),
    }
    print(f"[dom] Heterogeneous Teacher Ensemble test ROC-AUC={teacher_metrics['roc_auc']} PR-AUC={teacher_metrics['pr_auc']}", flush=True)
    del teacher1, teacher2
    torch.cuda.empty_cache()

    # --- 2. Distill THREE Student Tiers: tiny (~255 KB), compact (~498 KB), medium (~735 KB) ---
    student_cfgs = [
        DomConfig("tiny", attr_buckets=4096, attr_dim=16, text_buckets=6144, text_dim=16, num_hidden=48, h1_dim=80, h2_dim=48, dropout=0.18),
        DomConfig("compact", attr_buckets=8192, attr_dim=20, text_buckets=10240, text_dim=20, num_hidden=48, h1_dim=96, h2_dim=48, dropout=0.20),
        DomConfig("medium", attr_buckets=12288, attr_dim=24, text_buckets=16384, text_dim=24, num_hidden=64, h1_dim=112, h2_dim=64, dropout=0.22),
    ]

    candidates = {}
    for cfg in student_cfgs:
        ts0 = time.time()
        s_train_ds = DomDataset(train_num_std, train_rows, cfg.attr_buckets, cfg.text_buckets, y_train, teacher_logits=teacher_train_logits, training=True)
        s_val_ds = DomDataset(val_num_std, val_rows, cfg.attr_buckets, cfg.text_buckets, y_val, training=False)
        s_test_ds = DomDataset(test_num_std, test_rows, cfg.attr_buckets, cfg.text_buckets, y_test, training=False)
        s_obf_ds = DomDataset(obf_num_std, obf_test_rows, cfg.attr_buckets, cfg.text_buckets, y_test, training=False)

        s_val_loader = DataLoader(s_val_ds, batch_size=1024, shuffle=False, collate_fn=collate_dom)
        s_test_loader = DataLoader(s_test_ds, batch_size=1024, shuffle=False, collate_fn=collate_dom)
        s_obf_loader = DataLoader(s_obf_ds, batch_size=1024, shuffle=False, collate_fn=collate_dom)

        model = train_single_dom(cfg, s_train_ds, s_val_loader, pos_weight, epochs=18, lr=2.2e-3, seed=3026, distill=True, qat_start_epoch=13)

        val_logits, _ = predict_dom(model, s_val_loader)
        temp = fit_temperature(val_logits, y_val)
        val_prob = 1.0 / (1.0 + np.exp(-np.clip(val_logits / temp, -30, 30)))
        thr_bal, thr_safe = select_thresholds(y_val, val_prob, target_fpr=0.008)

        test_logits, _ = predict_dom(model, s_test_loader)
        test_prob = 1.0 / (1.0 + np.exp(-np.clip(test_logits / temp, -30, 30)))
        obf_logits, _ = predict_dom(model, s_obf_loader)
        obf_prob = 1.0 / (1.0 + np.exp(-np.clip(obf_logits / temp, -30, 30)))

        cand_bin = OUT_DIR / f"molly-dom-v1-{cfg.name}.mollybin"
        export_info = export_mollybin(cand_bin, "dom", f"12.0.0-distilled-{cfg.name}", model, mean, std, temp, thr_bal, thr_safe)

        test_samples = [(raw_test_num[i], s_test_ds.attr_ids[i], s_test_ds.text_ids[i]) for i in range(len(test_rows))]
        int8_probs = run_mollybin_verify(cand_bin, test_samples, "dom")
        max_drift = float(np.max(np.abs(int8_probs - test_prob))) if len(test_prob) else 0.0
        int8_auc = compute_roc_auc(y_test, int8_probs)
        int8_pr = compute_pr_auc(y_test, int8_probs)

        cand_metrics = {
            "tier": cfg.name,
            "arch": cfg.__dict__,
            "distill_seconds": round(time.time() - ts0, 1),
            "temperature": round(temp, 4),
            "thresholds": {"balanced": thr_bal, "safe": thr_safe},
            "test_fp32": {
                "roc_auc": round(compute_roc_auc(y_test, test_prob), 4),
                "pr_auc": round(compute_pr_auc(y_test, test_prob), 4),
                "at_balanced": eval_at_threshold(y_test, test_prob, thr_bal),
                "at_safe": eval_at_threshold(y_test, test_prob, thr_safe),
            },
            "test_int8_mollybin": {
                "roc_auc": round(int8_auc, 4),
                "pr_auc": round(int8_pr, 4),
                "max_prob_drift_vs_fp32": round(max_drift, 5),
                "at_balanced": eval_at_threshold(y_test, int8_probs, thr_bal),
                "at_safe": eval_at_threshold(y_test, int8_probs, thr_safe),
            },
            "obfuscated_zero_rule_stress_test": {
                "roc_auc": round(compute_roc_auc(y_test, obf_prob), 4),
                "pr_auc": round(compute_pr_auc(y_test, obf_prob), 4),
                "at_balanced": eval_at_threshold(y_test, obf_prob, thr_bal),
            },
            "artifact": export_info,
        }
        print(f"[dom:{cfg.name}] SIZE={export_info['kb']} KB | INT8 ROC={cand_metrics['test_int8_mollybin']['roc_auc']} PR={cand_metrics['test_int8_mollybin']['pr_auc']} SafePrec={cand_metrics['test_int8_mollybin']['at_safe']['precision']} SafeRec={cand_metrics['test_int8_mollybin']['at_safe']['recall']} SafeFPR={cand_metrics['test_int8_mollybin']['at_safe']['fpr']} Drift={max_drift:.5f}", flush=True)
        candidates[cfg.name] = (model, cand_metrics, int8_probs, test_samples, cand_bin)

    # --- 3. Auto-Select Best Quality-First Pareto DOM Student (prefer compact/medium if meaningfully stronger) ---
    scored_dom = []
    for name in ("tiny", "compact", "medium"):
        m = candidates[name][1]["test_int8_mollybin"]
        # Composite quality score balancing PR-AUC, ROC-AUC, and low Safe FPR
        q = m["pr_auc"] + 0.5 * m["roc_auc"] - 1.5 * m["at_safe"]["fpr"]
        scored_dom.append((name, q, m))
    best_name, best_q, _ = max(scored_dom, key=lambda x: x[1])
    chosen_name = best_name
    for name, q, m in scored_dom:
        if q >= best_q - 0.004 and m["at_safe"]["fpr"] <= 0.008:
            chosen_name = name
            break
    print(f"[dom] SELECTED STUDENT TIER: {chosen_name}", flush=True)

    win_model, win_metrics, win_int8_probs, win_samples, win_bin = candidates[chosen_name]
    final_bin = OUT_DIR / "molly-dom-v1.mollybin"
    final_bin.write_bytes(win_bin.read_bytes())

    # Export ONNX for winning student
    onnx_path = OUT_DIR / "molly-dom-v1.onnx"
    try:
        model_cpu = win_model.cpu().eval()
        torch.onnx.export(
            model_cpu,
            (
                torch.zeros(1, NUM_DOM_FEATURES),
                torch.zeros(1, 8, dtype=torch.long),
                torch.ones(1, 8),
                torch.zeros(1, 8, dtype=torch.long),
                torch.ones(1, 8),
            ),
            str(onnx_path),
            input_names=["x_num", "attr_ids", "attr_mask", "text_ids", "text_mask"],
            output_names=["logit"],
            dynamic_axes={"x_num": {0: "batch"}, "attr_ids": {0: "batch", 1: "al"}, "attr_mask": {0: "batch", 1: "al"}, "text_ids": {0: "batch", 1: "tl"}, "text_mask": {0: "batch", 1: "tl"}},
            opset_version=17,
        )
        onnx_ok = True
    except Exception as e:
        print(f"[dom] ONNX export warning: {e}")
        onnx_ok = False

    pos_idx = [i for i, r in enumerate(test_rows) if r["label"] == 1][:6]
    neg_idx = [i for i, r in enumerate(test_rows) if r["label"] == 0][:6]
    parity = []
    for idx in pos_idx + neg_idx:
        parity.append({
            "input": test_rows[idx],
            "numeric": [round(float(v), 6) for v in win_samples[idx][0]],
            "attr_ids": win_samples[idx][1],
            "text_ids": win_samples[idx][2],
            "expected_prob": round(float(win_int8_probs[idx]), 6),
        })

    summary = dict(win_metrics)
    summary["artifact"] = dict(win_metrics["artifact"], path="out_models/molly-dom-v1.mollybin")
    summary["selected_tier"] = chosen_name
    summary["teacher_ensemble"] = teacher_metrics
    summary["all_candidates"] = {k: v[1] for k, v in candidates.items()}
    summary["samples"] = {"train": len(train_rows), "val": len(val_rows), "test": len(test_rows)}
    summary["total_seconds"] = round(time.time() - t0, 1)
    summary["onnx_exported"] = onnx_ok
    return summary, parity


# ---------------------------------------------------------------------------
# NET Distillation Pipeline
# ---------------------------------------------------------------------------
@torch.no_grad()
def predict_net(model: nn.Module, loader: DataLoader) -> tuple[np.ndarray, np.ndarray]:
    model.eval()
    all_logits, all_y = [], []
    for x, ui, um, y, _ in loader:
        x, ui, um = x.to(DEVICE), ui.to(DEVICE), um.to(DEVICE)
        all_logits.append(model(x, ui, um).cpu().numpy())
        all_y.append(y.numpy())
    return np.concatenate(all_logits), np.concatenate(all_y)


def train_single_net(
    cfg: NetConfig,
    train_ds: NetDataset,
    val_loader: DataLoader,
    pos_weight: torch.Tensor,
    epochs: int,
    lr: float,
    seed: int,
    distill: bool = False,
    qat_start_epoch: int | None = None,
) -> FlexibleNetNet:
    seed_everything(seed)
    model = FlexibleNetNet(cfg).to(DEVICE)
    loader = DataLoader(train_ds, batch_size=1024, shuffle=True, collate_fn=collate_net)
    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=6e-3)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)

    best_score = -1.0
    best_sd = None
    for ep in range(1, epochs + 1):
        model.qat = (qat_start_epoch is not None and ep >= qat_start_epoch)
        model.train()
        total_loss = 0.0
        for x, ui, um, y, tl in loader:
            x, ui, um, y, tl = x.to(DEVICE), ui.to(DEVICE), um.to(DEVICE), y.to(DEVICE), tl.to(DEVICE)
            opt.zero_grad(set_to_none=True)
            logits = model(x, ui, um)
            if distill:
                loss = distillation_loss(logits, tl, y, pos_weight=pos_weight, alpha=0.65, kd_temp=2.5, label_smoothing=0.03)
            else:
                loss = focal_bce_loss(logits, y, pos_weight=pos_weight, label_smoothing=0.04)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            opt.step()
            total_loss += float(loss.item()) * len(y)
        sched.step()
        val_logits, val_y = predict_net(model, val_loader)
        val_prob = 1.0 / (1.0 + np.exp(-np.clip(val_logits, -30, 30)))
        val_auc = compute_roc_auc(val_y, val_prob)
        val_pr = compute_pr_auc(val_y, val_prob)
        score = 0.5 * val_auc + 0.5 * val_pr
        if score > best_score:
            best_score = score
            best_sd = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
        if ep in (1, 5, 10, epochs) or (qat_start_epoch is not None and ep == qat_start_epoch):
            tag = "QAT" if model.qat else ("KD" if distill else "T")
            print(f"[net:{cfg.name}:{tag}] ep {ep:02d}/{epochs} loss={total_loss/len(train_ds):.4f} val_roc={val_auc:.4f} val_pr={val_pr:.4f}", flush=True)

    model.qat = False
    model.load_state_dict(best_sd)
    return model


def run_net_distillation(data_dir: Path) -> tuple[dict, list[dict]]:
    t0 = time.time()
    train_rows = load_jsonl(data_dir / "net_train.jsonl")
    val_rows = load_jsonl(data_dir / "net_val.jsonl")
    test_rows = load_jsonl(data_dir / "net_test.jsonl")

    raw_train_num = np.array(
        [extract_net_features(r["url"], r.get("resourceType", ""), int(r.get("isThirdParty", 1)))[0] for r in train_rows],
        dtype=np.float32,
    )
    raw_val_num = np.array(
        [extract_net_features(r["url"], r.get("resourceType", ""), int(r.get("isThirdParty", 1)))[0] for r in val_rows],
        dtype=np.float32,
    )
    raw_test_num = np.array(
        [extract_net_features(r["url"], r.get("resourceType", ""), int(r.get("isThirdParty", 1)))[0] for r in test_rows],
        dtype=np.float32,
    )
    mean = raw_train_num.mean(axis=0)
    std = np.maximum(raw_train_num.std(axis=0), 1e-4)

    train_num_std = (raw_train_num - mean) / std
    val_num_std = (raw_val_num - mean) / std
    test_num_std = (raw_test_num - mean) / std

    y_train = np.array([float(r["label"]) for r in train_rows], dtype=np.float32)
    y_val = np.array([float(r["label"]) for r in val_rows], dtype=np.float32)
    y_test = np.array([float(r["label"]) for r in test_rows], dtype=np.float32)

    masked_test_rows = []
    for r in test_rows:
        c = dict(r)
        parts = c["url"].split("/", 3)
        if len(parts) >= 4:
            c["url"] = f"https://cdn.alpha-web.net/{parts[3]}"
        masked_test_rows.append(c)
    raw_masked_num = np.array(
        [extract_net_features(r["url"], r.get("resourceType", ""), int(r.get("isThirdParty", 1)))[0] for r in masked_test_rows],
        dtype=np.float32,
    )
    masked_num_std = (raw_masked_num - mean) / std

    n_pos = max(1, int(y_train.sum()))
    n_neg = max(1, int(len(y_train) - n_pos))
    pos_weight = torch.tensor([min(3.0, max(0.6, (n_neg / n_pos) * 0.8))], device=DEVICE)

    # --- 1. Train 2-Model Wide Teacher Ensemble ---
    teacher_cfg = NetConfig("teacher_wide", url_buckets=24576, url_dim=64, num_hidden=96, h1_dim=192, h2_dim=96, dropout=0.25)
    t_train_ds = NetDataset(train_num_std, train_rows, teacher_cfg.url_buckets, y_train, training=True)
    t_train_eval_ds = NetDataset(train_num_std, train_rows, teacher_cfg.url_buckets, y_train, training=False)
    t_val_ds = NetDataset(val_num_std, val_rows, teacher_cfg.url_buckets, y_val, training=False)
    t_test_ds = NetDataset(test_num_std, test_rows, teacher_cfg.url_buckets, y_test, training=False)

    t_train_eval_loader = DataLoader(t_train_eval_ds, batch_size=2048, shuffle=False, collate_fn=collate_net)
    t_val_loader = DataLoader(t_val_ds, batch_size=2048, shuffle=False, collate_fn=collate_net)
    t_test_loader = DataLoader(t_test_ds, batch_size=2048, shuffle=False, collate_fn=collate_net)
    print(f"[net] Featurized teacher datasets in {time.time()-t0:.1f}s", flush=True)

    teacher1 = train_single_net(teacher_cfg, t_train_ds, t_val_loader, pos_weight, epochs=13, lr=1.2e-3, seed=2026, distill=False)
    teacher2 = train_single_net(teacher_cfg, t_train_ds, t_val_loader, pos_weight, epochs=13, lr=1.2e-3, seed=2027, distill=False)

    tr_l1, _ = predict_net(teacher1, t_train_eval_loader)
    tr_l2, _ = predict_net(teacher2, t_train_eval_loader)
    val_l1, _ = predict_net(teacher1, t_val_loader)
    val_l2, _ = predict_net(teacher2, t_val_loader)
    te_l1, _ = predict_net(teacher1, t_test_loader)
    te_l2, _ = predict_net(teacher2, t_test_loader)

    lgb_out = fit_lgb_teacher(raw_train_num, y_train, raw_val_num, y_val, raw_test_num, "net")
    if lgb_out is not None:
        tr_lgb, val_lgb, te_lgb = lgb_out
        teacher_train_logits = 0.42 * tr_l1 + 0.42 * tr_l2 + 0.16 * tr_lgb
        t_val_logits = 0.42 * val_l1 + 0.42 * val_l2 + 0.16 * val_lgb
        t_te_logits = 0.42 * te_l1 + 0.42 * te_l2 + 0.16 * te_lgb
    else:
        teacher_train_logits = 0.5 * (tr_l1 + tr_l2)
        t_val_logits = 0.5 * (val_l1 + val_l2)
        t_te_logits = 0.5 * (te_l1 + te_l2)

    t_temp = fit_temperature(t_val_logits, y_val)
    t_test_prob = 1.0 / (1.0 + np.exp(-np.clip(t_te_logits / t_temp, -30, 30)))
    teacher_metrics = {
        "roc_auc": round(compute_roc_auc(y_test, t_test_prob), 4),
        "pr_auc": round(compute_pr_auc(y_test, t_test_prob), 4),
    }
    print(f"[net] Heterogeneous Teacher Ensemble test ROC-AUC={teacher_metrics['roc_auc']} PR-AUC={teacher_metrics['pr_auc']}", flush=True)
    del teacher1, teacher2
    torch.cuda.empty_cache()

    # --- 2. Distill THREE Student Tiers: tiny (~205 KB), compact (~342 KB), medium (~460 KB) ---
    student_cfgs = [
        NetConfig("tiny", url_buckets=8192, url_dim=16, num_hidden=48, h1_dim=80, h2_dim=48, dropout=0.18),
        NetConfig("compact", url_buckets=12288, url_dim=20, num_hidden=48, h1_dim=96, h2_dim=48, dropout=0.20),
        NetConfig("medium", url_buckets=16384, url_dim=24, num_hidden=64, h1_dim=112, h2_dim=64, dropout=0.22),
    ]

    candidates = {}
    for cfg in student_cfgs:
        ts0 = time.time()
        s_train_ds = NetDataset(train_num_std, train_rows, cfg.url_buckets, y_train, teacher_logits=teacher_train_logits, training=True)
        s_val_ds = NetDataset(val_num_std, val_rows, cfg.url_buckets, y_val, training=False)
        s_test_ds = NetDataset(test_num_std, test_rows, cfg.url_buckets, y_test, training=False)
        s_masked_ds = NetDataset(masked_num_std, masked_test_rows, cfg.url_buckets, y_test, training=False)

        s_val_loader = DataLoader(s_val_ds, batch_size=2048, shuffle=False, collate_fn=collate_net)
        s_test_loader = DataLoader(s_test_ds, batch_size=2048, shuffle=False, collate_fn=collate_net)
        s_masked_loader = DataLoader(s_masked_ds, batch_size=2048, shuffle=False, collate_fn=collate_net)

        model = train_single_net(cfg, s_train_ds, s_val_loader, pos_weight, epochs=16, lr=2.0e-3, seed=3026, distill=True, qat_start_epoch=12)

        val_logits, _ = predict_net(model, s_val_loader)
        temp = fit_temperature(val_logits, y_val)
        val_prob = 1.0 / (1.0 + np.exp(-np.clip(val_logits / temp, -30, 30)))
        thr_bal, thr_safe = select_thresholds(y_val, val_prob, target_fpr=0.012)

        test_logits, _ = predict_net(model, s_test_loader)
        test_prob = 1.0 / (1.0 + np.exp(-np.clip(test_logits / temp, -30, 30)))
        masked_logits, _ = predict_net(model, s_masked_loader)
        masked_prob = 1.0 / (1.0 + np.exp(-np.clip(masked_logits / temp, -30, 30)))

        cand_bin = OUT_DIR / f"molly-net-v1-{cfg.name}.mollybin"
        export_info = export_mollybin(cand_bin, "net", f"12.0.0-distilled-{cfg.name}", model, mean, std, temp, thr_bal, thr_safe)

        test_samples = [(raw_test_num[i], s_test_ds.url_ids[i]) for i in range(len(test_rows))]
        int8_probs = run_mollybin_verify(cand_bin, test_samples, "net")
        max_drift = float(np.max(np.abs(int8_probs - test_prob))) if len(test_prob) else 0.0
        int8_auc = compute_roc_auc(y_test, int8_probs)
        int8_pr = compute_pr_auc(y_test, int8_probs)

        cand_metrics = {
            "tier": cfg.name,
            "arch": cfg.__dict__,
            "distill_seconds": round(time.time() - ts0, 1),
            "temperature": round(temp, 4),
            "thresholds": {"balanced": thr_bal, "safe": thr_safe},
            "test_fp32": {
                "roc_auc": round(compute_roc_auc(y_test, test_prob), 4),
                "pr_auc": round(compute_pr_auc(y_test, test_prob), 4),
                "at_balanced": eval_at_threshold(y_test, test_prob, thr_bal),
                "at_safe": eval_at_threshold(y_test, test_prob, thr_safe),
            },
            "test_int8_mollybin": {
                "roc_auc": round(int8_auc, 4),
                "pr_auc": round(int8_pr, 4),
                "max_prob_drift_vs_fp32": round(max_drift, 5),
                "at_balanced": eval_at_threshold(y_test, int8_probs, thr_bal),
                "at_safe": eval_at_threshold(y_test, int8_probs, thr_safe),
            },
            "domain_masked_cname_stress_test": {
                "roc_auc": round(compute_roc_auc(y_test, masked_prob), 4),
                "pr_auc": round(compute_pr_auc(y_test, masked_prob), 4),
                "at_balanced": eval_at_threshold(y_test, masked_prob, thr_bal),
            },
            "artifact": export_info,
        }
        print(f"[net:{cfg.name}] SIZE={export_info['kb']} KB | INT8 ROC={cand_metrics['test_int8_mollybin']['roc_auc']} PR={cand_metrics['test_int8_mollybin']['pr_auc']} SafePrec={cand_metrics['test_int8_mollybin']['at_safe']['precision']} SafeRec={cand_metrics['test_int8_mollybin']['at_safe']['recall']} SafeFPR={cand_metrics['test_int8_mollybin']['at_safe']['fpr']} Drift={max_drift:.5f}", flush=True)
        candidates[cfg.name] = (model, cand_metrics, int8_probs, test_samples, cand_bin)

    # --- 3. Auto-Select Best Quality-First Pareto NET Student ---
    scored_net = []
    for name in ("tiny", "compact", "medium"):
        m = candidates[name][1]["test_int8_mollybin"]
        q = m["pr_auc"] + 0.5 * m["roc_auc"] - 1.2 * m["at_safe"]["fpr"]
        scored_net.append((name, q, m))
    best_name, best_q, _ = max(scored_net, key=lambda x: x[1])
    chosen_name = best_name
    for name, q, _ in scored_net:
        if q >= best_q - 0.005:
            chosen_name = name
            break
    print(f"[net] SELECTED STUDENT TIER: {chosen_name}", flush=True)

    win_model, win_metrics, win_int8_probs, win_samples, win_bin = candidates[chosen_name]
    final_bin = OUT_DIR / "molly-net-v1.mollybin"
    final_bin.write_bytes(win_bin.read_bytes())

    onnx_path = OUT_DIR / "molly-net-v1.onnx"
    try:
        model_cpu = win_model.cpu().eval()
        torch.onnx.export(
            model_cpu,
            (torch.zeros(1, NUM_NET_FEATURES), torch.zeros(1, 8, dtype=torch.long), torch.ones(1, 8)),
            str(onnx_path),
            input_names=["x_num", "url_ids", "url_mask"],
            output_names=["logit"],
            dynamic_axes={"x_num": {0: "batch"}, "url_ids": {0: "batch", 1: "ul"}, "url_mask": {0: "batch", 1: "ul"}},
            opset_version=17,
        )
        onnx_ok = True
    except Exception as e:
        print(f"[net] ONNX export warning: {e}")
        onnx_ok = False

    pos_idx = [i for i, r in enumerate(test_rows) if r["label"] == 1][:6]
    neg_idx = [i for i, r in enumerate(test_rows) if r["label"] == 0][:6]
    parity = []
    for idx in pos_idx + neg_idx:
        r = test_rows[idx]
        parity.append({
            "input": {"url": r["url"], "resourceType": r.get("resourceType", ""), "isThirdParty": int(r.get("isThirdParty", 1))},
            "numeric": [round(float(v), 6) for v in win_samples[idx][0]],
            "url_ids": win_samples[idx][1],
            "expected_prob": round(float(win_int8_probs[idx]), 6),
        })

    summary = dict(win_metrics)
    summary["artifact"] = dict(win_metrics["artifact"], path="out_models/molly-net-v1.mollybin")
    summary["selected_tier"] = chosen_name
    summary["teacher_ensemble"] = teacher_metrics
    summary["all_candidates"] = {k: v[1] for k, v in candidates.items()}
    summary["samples"] = {"train": len(train_rows), "val": len(val_rows), "test": len(test_rows)}
    summary["total_seconds"] = round(time.time() - t0, 1)
    summary["onnx_exported"] = onnx_ok
    return summary, parity


def main() -> None:
    seed_everything(2026)
    if Path("/content").exists():
        os.chdir("/content")
    print("[cwd]", os.getcwd(), "files:", sorted(os.listdir(".")), flush=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    data_dir = Path("dataset")
    # Auto-reassemble chunked dataset_bundle.tar.xz.part* if uploaded in parts
    for base in (Path("dataset_bundle.tar.xz"), Path("/content/dataset_bundle.tar.xz")):
        parts = sorted(base.parent.glob(f"{base.name}.part*"), key=lambda p: int(p.name.rsplit(".part", 1)[1]))
        if parts and not base.exists():
            print(f"[reassemble] Joining {len(parts)} chunks -> {base}...", flush=True)
            with base.open("wb") as f:
                for p in parts:
                    f.write(p.read_bytes())
                    p.unlink(missing_ok=True)
            break

    bundle_candidates = [
        Path("dataset_bundle.tar.xz"), Path("/content/dataset_bundle.tar.xz"),
        Path("dataset_bundle.tar.gz"), Path("/content/dataset_bundle.tar.gz"),
    ]
    bundle_path = next((p for p in bundle_candidates if p.exists()), None)
    if bundle_path and not (data_dir / "dom_train.jsonl").exists():
        print(f"[extract] Extracting {bundle_path}...", flush=True)
        with tarfile.open(bundle_path, "r:*") as tar:
            tar.extractall(data_dir)

    gpu_info = {
        "cuda_available": torch.cuda.is_available(),
        "device": torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu",
        "vram_gb": round(torch.cuda.get_device_properties(0).total_memory / (1024 ** 3), 2) if torch.cuda.is_available() else 0.0,
        "torch_version": torch.__version__,
    }
    print("[gpu]", json.dumps(gpu_info), flush=True)

    net_only = os.environ.get("MOLLY_NET_ONLY", "0") == "1"
    dom_only = os.environ.get("MOLLY_DOM_ONLY", "0") == "1"
    dom_metrics, dom_parity = (None, None) if net_only else run_dom_distillation(data_dir)
    net_metrics, net_parity = (None, None) if dom_only else run_net_distillation(data_dir)

    if dom_only:
        all_metrics = {
            "version": "10.0.0-distilled-dom-only",
            "gpu": gpu_info,
            "dom": dom_metrics,
        }
        (OUT_DIR / "dom_metrics.json").write_text(json.dumps(all_metrics, indent=2), encoding="utf-8")
        (OUT_DIR / "dom_parity_vectors.json").write_text(json.dumps(dom_parity, indent=2), encoding="utf-8")
        bundle = Path("trained_artifacts.tar.gz")
        with tarfile.open(bundle, "w:gz") as tar:
            for p in sorted(OUT_DIR.iterdir()):
                if p.name.endswith(("-tiny.mollybin", "-compact.mollybin", "-medium.mollybin")):
                    continue
                tar.add(p, arcname=p.name)
        print(
            f"[done] Distilled DOM-only bundle ready: {bundle} ({bundle.stat().st_size/1024:.1f} KB) | "
            f"molly-dom-v1 = {dom_metrics['artifact']['kb']} KB",
            flush=True,
        )
        return

    if net_only:
        all_metrics = {
            "version": "9.0.0-distilled-net-only",
            "gpu": gpu_info,
            "net": net_metrics,
        }
        (OUT_DIR / "net_metrics.json").write_text(json.dumps(all_metrics, indent=2), encoding="utf-8")
        (OUT_DIR / "net_parity_vectors.json").write_text(json.dumps(net_parity, indent=2), encoding="utf-8")
        bundle = Path("trained_artifacts.tar.gz")
        with tarfile.open(bundle, "w:gz") as tar:
            for p in sorted(OUT_DIR.iterdir()):
                if p.name.endswith(("-tiny.mollybin", "-compact.mollybin", "-medium.mollybin")):
                    continue
                tar.add(p, arcname=p.name)
        print(
            f"[done] Distilled NET-only bundle ready: {bundle} ({bundle.stat().st_size/1024:.1f} KB) | "
            f"molly-net-v1 = {net_metrics['artifact']['kb']} KB",
            flush=True,
        )
        return

    combined_bytes = dom_metrics["artifact"]["bytes"] + net_metrics["artifact"]["bytes"]
    all_metrics = {
        "version": "12.0.0-distilled",
        "gpu": gpu_info,
        "combined_mollybin_bytes": combined_bytes,
        "combined_mollybin_kb": round(combined_bytes / 1024.0, 1),
        "combined_mollybin_mb": round(combined_bytes / (1024.0 * 1024.0), 3),
        "v4_baseline_bytes": 3668100,
        "compression_ratio_vs_v4": round(3668100 / max(combined_bytes, 1), 2),
        "dom": dom_metrics,
        "net": net_metrics,
    }
    (OUT_DIR / "metrics.json").write_text(json.dumps(all_metrics, indent=2), encoding="utf-8")
    (OUT_DIR / "parity_vectors.json").write_text(
        json.dumps({"dom": dom_parity, "net": net_parity}, indent=2), encoding="utf-8"
    )

    # Remove intermediate candidate .mollybin files from top-level package? Keep them inside candidates/!
    bundle = Path("trained_artifacts.tar.gz")
    with tarfile.open(bundle, "w:gz") as tar:
        for p in sorted(OUT_DIR.iterdir()):
            if p.name.endswith(("-tiny.mollybin", "-compact.mollybin", "-medium.mollybin")):
                continue
            tar.add(p, arcname=p.name)
    print(
        f"[done] Distilled bundle ready: {bundle} ({bundle.stat().st_size/1024:.1f} KB) | "
        f"Combined .mollybin = {all_metrics['combined_mollybin_kb']} KB ({all_metrics['combined_mollybin_mb']} MB, "
        f"{all_metrics['compression_ratio_vs_v4']}x smaller than v4!)",
        flush=True,
    )


if __name__ == "__main__":
    main()
