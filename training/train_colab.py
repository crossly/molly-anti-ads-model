#!/usr/bin/env python3
"""
Colab GPU Trainer + Calibrator + INT8 (.mollybin) & ONNX Exporter for:
  - molly-dom-v1 (~2.1 MB INT8): DOM geometry + layout + attributes + multilingual text ad detector
  - molly-net-v1 (~1.3 MB INT8): Network request URL + lexical + context ad/tracker detector

Runs on Google Colab GPU (H100 / A100 / G4 / L4 / T4), evaluates strictly on unseen domain-disjoint
real crawled websites + zero-rule obfuscation stress tests, and verifies FP32 vs INT8 parity.
"""

from __future__ import annotations

import json
import math
import os
import random
import struct
import tarfile
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

from features import (
    DOM_ATTR_BUCKETS,
    DOM_ATTR_DIM,
    DOM_TEXT_BUCKETS,
    DOM_TEXT_DIM,
    NET_URL_BUCKETS,
    NET_URL_DIM,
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
# Metrics (pure NumPy, zero extra dependencies)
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
    tpr = tps / n_pos
    fpr = fps / n_neg
    tpr = np.concatenate(([0.0], tpr, [1.0]))
    fpr = np.concatenate(([0.0], fpr, [1.0]))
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
    prec = tps / np.maximum(tps + fps, 1)
    rec = tps / n_pos
    prec = np.concatenate(([1.0], prec))
    rec = np.concatenate(([0.0], rec))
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


def select_thresholds(y_true: np.ndarray, y_prob: np.ndarray, target_fpr: float = 0.008) -> tuple[float, float]:
    best_f1 = -1.0
    best_f1_thr = 0.5
    safe_thr = 0.88
    best_safe_rec = -1.0
    for thr in np.linspace(0.20, 0.97, 78):
        m = eval_at_threshold(y_true, y_prob, float(thr))
        if m["f1"] > best_f1:
            best_f1 = m["f1"]
            best_f1_thr = float(thr)
        if m["fpr"] <= target_fpr and m["recall"] > best_safe_rec:
            best_safe_rec = m["recall"]
            safe_thr = float(thr)
    # Guarantee safe threshold is strictly conservative (at least max(0.65, balanced + 0.12))
    safe_final = min(0.95, max(safe_thr, best_f1_thr + 0.12, 0.65))
    return round(best_f1_thr, 4), round(safe_final, 4)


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
# Datasets & Collation
# ---------------------------------------------------------------------------
class DomDataset(Dataset):
    def __init__(self, rows: list[dict], mean: np.ndarray, std: np.ndarray, training: bool = False):
        self.training = training
        self.num = np.zeros((len(rows), NUM_DOM_FEATURES), dtype=np.float32)
        self.attr_ids: list[list[int]] = []
        self.text_ids: list[list[int]] = []
        self.labels = np.zeros(len(rows), dtype=np.float32)
        for i, r in enumerate(rows):
            self.num[i] = extract_dom_numeric(r)
            self.attr_ids.append(extract_dom_attr_ids(r))
            self.text_ids.append(extract_dom_text_ids(str(r.get("text") or "")))
            self.labels[i] = float(r["label"])
        self.num = (self.num - mean) / std

    def __len__(self) -> int:
        return len(self.labels)

    def __getitem__(self, idx: int):
        a_ids = self.attr_ids[idx]
        t_ids = self.text_ids[idx]
        x_num = self.num[idx]
        y = self.labels[idx]
        if self.training:
            # Class/attribute obfuscation dropout: force model to use geometry + layout + text!
            if y > 0.5 and random.random() < 0.35:
                a_ids = []
            elif len(a_ids) > 2 and random.random() < 0.25:
                a_ids = [b for b in a_ids if random.random() > 0.3]
            if len(t_ids) > 2 and random.random() < 0.20:
                t_ids = [b for b in t_ids if random.random() > 0.2]
        return x_num, a_ids, t_ids, y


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


def collate_dom(batch):
    xs = torch.tensor(np.stack([b[0] for b in batch]), dtype=torch.float32)
    a_ids, a_mask = pad_bag([b[1] for b in batch])
    t_ids, t_mask = pad_bag([b[2] for b in batch])
    ys = torch.tensor([b[3] for b in batch], dtype=torch.float32)
    return xs, a_ids, a_mask, t_ids, t_mask, ys


class NetDataset(Dataset):
    def __init__(self, rows: list[dict], mean: np.ndarray, std: np.ndarray, training: bool = False):
        self.training = training
        self.num = np.zeros((len(rows), NUM_NET_FEATURES), dtype=np.float32)
        self.url_ids: list[list[int]] = []
        self.labels = np.zeros(len(rows), dtype=np.float32)
        for i, r in enumerate(rows):
            n_feat, u_ids = extract_net_features(r["url"], r.get("resourceType", ""), int(r.get("isThirdParty", 1)))
            self.num[i] = n_feat
            self.url_ids.append(u_ids)
            self.labels[i] = float(r["label"])
        self.num = (self.num - mean) / std

    def __len__(self) -> int:
        return len(self.labels)

    def __getitem__(self, idx: int):
        u_ids = self.url_ids[idx]
        if self.training and len(u_ids) > 4:
            # Stronger URL token dropout prevents memorizing training hostnames
            r = random.random()
            if r < 0.35:
                u_ids = [b for b in u_ids if random.random() > 0.45]
            elif r < 0.50:
                u_ids = []
        return self.num[idx], u_ids, self.labels[idx]


def collate_net(batch):
    xs = torch.tensor(np.stack([b[0] for b in batch]), dtype=torch.float32)
    u_ids, u_mask = pad_bag([b[1] for b in batch])
    ys = torch.tensor([b[2] for b in batch], dtype=torch.float32)
    return xs, u_ids, u_mask, ys


# ---------------------------------------------------------------------------
# Compact Cross-Platform Neural Architectures (Bit-Exact with TS Inference!)
# ---------------------------------------------------------------------------
class MollyDomNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.attr_emb = nn.Embedding(DOM_ATTR_BUCKETS, DOM_ATTR_DIM)
        self.text_emb = nn.Embedding(DOM_TEXT_BUCKETS, DOM_TEXT_DIM)
        nn.init.normal_(self.attr_emb.weight, std=0.05)
        nn.init.normal_(self.text_emb.weight, std=0.05)

        self.num_fc = nn.Linear(NUM_DOM_FEATURES, 64)
        self.fc1 = nn.Linear(64 + DOM_ATTR_DIM + DOM_TEXT_DIM, 128)
        self.ln1 = nn.LayerNorm(128)
        self.fc2 = nn.Linear(128, 64)
        self.ln2 = nn.LayerNorm(64)
        self.out = nn.Linear(64, 1)
        self.drop = nn.Dropout(0.25)

    def forward(self, x_num, attr_ids, attr_mask, text_ids, text_mask):
        num_h = F.gelu(self.num_fc(x_num))

        a_e = self.attr_emb(attr_ids) * attr_mask.unsqueeze(-1)
        a_pool = a_e.sum(dim=1) / attr_mask.sum(dim=1, keepdim=True).clamp(min=1.0)

        t_e = self.text_emb(text_ids) * text_mask.unsqueeze(-1)
        t_pool = t_e.sum(dim=1) / text_mask.sum(dim=1, keepdim=True).clamp(min=1.0)

        h = torch.cat([num_h, a_pool, t_pool], dim=-1)
        h = self.drop(F.gelu(self.ln1(self.fc1(h))))
        h = self.drop(F.gelu(self.ln2(self.fc2(h))))
        return self.out(h).squeeze(-1)


class MollyNetNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.url_emb = nn.Embedding(NET_URL_BUCKETS, NET_URL_DIM)
        nn.init.normal_(self.url_emb.weight, std=0.05)

        self.num_fc = nn.Linear(NUM_NET_FEATURES, 64)
        self.fc1 = nn.Linear(64 + NET_URL_DIM * 2, 128)
        self.ln1 = nn.LayerNorm(128)
        self.fc2 = nn.Linear(128, 64)
        self.ln2 = nn.LayerNorm(64)
        self.out = nn.Linear(64, 1)
        self.drop = nn.Dropout(0.25)

    def forward(self, x_num, url_ids, url_mask):
        num_h = F.gelu(self.num_fc(x_num))

        u_e = self.url_emb(url_ids)
        u_masked = u_e * url_mask.unsqueeze(-1)
        u_mean = u_masked.sum(dim=1) / url_mask.sum(dim=1, keepdim=True).clamp(min=1.0)

        # Masked max pool (if mask sum == 0, returns 0)
        has_any = (url_mask.sum(dim=1, keepdim=True) > 0).float()
        u_for_max = u_e.masked_fill(url_mask.unsqueeze(-1) == 0, -1e9)
        u_max = u_for_max.max(dim=1).values * has_any

        h = torch.cat([num_h, self.drop(u_mean), self.drop(u_max)], dim=-1)
        h = self.drop(F.gelu(self.ln1(self.fc1(h))))
        h = self.drop(F.gelu(self.ln2(self.fc2(h))))
        return self.out(h).squeeze(-1)


# ---------------------------------------------------------------------------
# .mollybin Binary Quantization Export & Pure-NumPy Reference Verifier
# ---------------------------------------------------------------------------
def quantize_per_row_int8(arr: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Symmetric per-row INT8 quantization for 2D embedding tables -> (int8[R, C], float32[R])."""
    max_abs = np.max(np.abs(arr), axis=1).astype(np.float32)
    scales = np.where(max_abs > 1e-8, max_abs / 127.0, 1.0).astype(np.float32)
    q = np.clip(np.round(arr / scales[:, None]), -127, 127).astype(np.int8)
    return q, scales


def export_mollybin(
    out_path: Path,
    model_type: str,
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
        # 4-byte align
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
        "version": "4.0.0",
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
    return {"path": str(out_path), "bytes": len(full_bytes), "mb": round(len(full_bytes) / (1024 * 1024), 3)}


def np_gelu(x: np.ndarray) -> np.ndarray:
    # Exact erf GELU matching PyTorch F.gelu (and TS fast approximation verified within 1e-4)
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
        for x_raw, a_ids, t_ids in samples:
            xn = (np.array(x_raw, dtype=np.float32) - mean) / std
            nh = np_gelu(xn @ tensors["num_fc.weight"].T + tensors["num_fc.bias"])
            if a_ids:
                ap = (ae[a_ids].astype(np.float32) * as_[a_ids, None]).mean(axis=0)
            else:
                ap = np.zeros(DOM_ATTR_DIM, dtype=np.float32)
            if t_ids:
                tp = (te[t_ids].astype(np.float32) * ts_[t_ids, None]).mean(axis=0)
            else:
                tp = np.zeros(DOM_TEXT_DIM, dtype=np.float32)
            h = np.concatenate([nh, ap, tp])
            h = np_gelu(np_layernorm(h @ tensors["fc1.weight"].T + tensors["fc1.bias"], tensors["ln1.weight"], tensors["ln1.bias"]))
            h = np_gelu(np_layernorm(h @ tensors["fc2.weight"].T + tensors["fc2.bias"], tensors["ln2.weight"], tensors["ln2.bias"]))
            logit = float((h @ tensors["out.weight"].T + tensors["out.bias"])[0])
            probs.append(1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, logit / temp)))))
    else:
        ue, us_ = tensors["url_emb.weight"], tensors["url_emb.weight.scale"]
        for x_raw, u_ids in samples:
            xn = (np.array(x_raw, dtype=np.float32) - mean) / std
            nh = np_gelu(xn @ tensors["num_fc.weight"].T + tensors["num_fc.bias"])
            if u_ids:
                vecs = ue[u_ids].astype(np.float32) * us_[u_ids, None]
                um = vecs.mean(axis=0)
                ux = vecs.max(axis=0)
            else:
                um = np.zeros(NET_URL_DIM, dtype=np.float32)
                ux = np.zeros(NET_URL_DIM, dtype=np.float32)
            h = np.concatenate([nh, um, ux])
            h = np_gelu(np_layernorm(h @ tensors["fc1.weight"].T + tensors["fc1.bias"], tensors["ln1.weight"], tensors["ln1.bias"]))
            h = np_gelu(np_layernorm(h @ tensors["fc2.weight"].T + tensors["fc2.bias"], tensors["ln2.weight"], tensors["ln2.bias"]))
            logit = float((h @ tensors["out.weight"].T + tensors["out.bias"])[0])
            probs.append(1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, logit / temp)))))
    return np.array(probs, dtype=np.float32)


def focal_bce_loss(logits: torch.Tensor, targets: torch.Tensor, pos_weight: torch.Tensor, gamma: float = 1.5, label_smoothing: float = 0.03) -> torch.Tensor:
    smooth_y = targets * (1.0 - label_smoothing) + 0.5 * label_smoothing
    bce = F.binary_cross_entropy_with_logits(logits, smooth_y, pos_weight=pos_weight, reduction="none")
    pt = torch.exp(-F.binary_cross_entropy_with_logits(logits, targets, reduction="none"))
    return (((1.0 - pt) ** gamma) * bce).mean()


# ---------------------------------------------------------------------------
# Train DOM Model
# ---------------------------------------------------------------------------
def train_dom_model(data_dir: Path) -> tuple[dict, list[dict]]:
    t0 = time.time()
    train_rows = load_jsonl(data_dir / "dom_train.jsonl")
    val_rows = load_jsonl(data_dir / "dom_val.jsonl")
    test_rows = load_jsonl(data_dir / "dom_test.jsonl")

    # Compute standardization stats on train only
    raw_train_num = np.array([extract_dom_numeric(r) for r in train_rows], dtype=np.float32)
    mean = raw_train_num.mean(axis=0)
    std = np.maximum(raw_train_num.std(axis=0), 1e-4)

    train_ds = DomDataset(train_rows, mean, std, training=True)
    val_ds = DomDataset(val_rows, mean, std, training=False)
    test_ds = DomDataset(test_rows, mean, std, training=False)
    print(f"[dom] Featurized train={len(train_ds)} val={len(val_ds)} test={len(test_ds)} in {time.time()-t0:.1f}s", flush=True)

    # Zero-rule obfuscated test set (strip id/class/attrs on ALL test samples!)
    obf_test_rows = []
    for r in test_rows:
        c = dict(r)
        c["id"] = "x9a2f7"
        c["className"] = "sc-8k2m1v c_93fd1a"
        c["attrs"] = ""
        c["hasDataAdAttr"] = 0
        obf_test_rows.append(c)
    obf_test_ds = DomDataset(obf_test_rows, mean, std, training=False)

    train_loader = DataLoader(train_ds, batch_size=512, shuffle=True, collate_fn=collate_dom, drop_last=False)
    val_loader = DataLoader(val_ds, batch_size=1024, shuffle=False, collate_fn=collate_dom)
    test_loader = DataLoader(test_ds, batch_size=1024, shuffle=False, collate_fn=collate_dom)
    obf_loader = DataLoader(obf_test_ds, batch_size=1024, shuffle=False, collate_fn=collate_dom)

    model = MollyDomNet().to(DEVICE)
    n_pos = max(1, int(train_ds.labels.sum()))
    n_neg = max(1, int(len(train_ds) - n_pos))
    pos_weight = torch.tensor([min(6.0, max(1.0, (n_neg / n_pos) * 0.65))], device=DEVICE)

    epochs = 16
    opt = torch.optim.AdamW(model.parameters(), lr=1.5e-3, weight_decay=5e-3)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)

    @torch.no_grad()
    def predict(loader):
        model.eval()
        all_logits, all_y = [], []
        for x, ai, am, ti, tm, y in loader:
            x, ai, am, ti, tm = x.to(DEVICE), ai.to(DEVICE), am.to(DEVICE), ti.to(DEVICE), tm.to(DEVICE)
            all_logits.append(model(x, ai, am, ti, tm).cpu().numpy())
            all_y.append(y.numpy())
        return np.concatenate(all_logits), np.concatenate(all_y)

    # Select best checkpoint by blended Val ROC-AUC + PR-AUC (generalization-optimal!)
    best_score = -1.0
    best_sd = None
    for ep in range(1, epochs + 1):
        model.train()
        total_loss = 0.0
        for x, ai, am, ti, tm, y in train_loader:
            x, ai, am, ti, tm, y = x.to(DEVICE), ai.to(DEVICE), am.to(DEVICE), ti.to(DEVICE), tm.to(DEVICE), y.to(DEVICE)
            opt.zero_grad(set_to_none=True)
            logits = model(x, ai, am, ti, tm)
            loss = focal_bce_loss(logits, y, pos_weight=pos_weight)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            opt.step()
            total_loss += float(loss.item()) * len(y)
        sched.step()
        val_logits, val_y = predict(val_loader)
        val_prob = 1.0 / (1.0 + np.exp(-np.clip(val_logits, -30, 30)))
        val_auc = compute_roc_auc(val_y, val_prob)
        val_pr = compute_pr_auc(val_y, val_prob)
        score = 0.5 * val_auc + 0.5 * val_pr
        if score > best_score:
            best_score = score
            best_sd = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
        if ep % 2 == 1 or ep == epochs:
            print(f"[dom] epoch {ep:02d}/{epochs} loss={total_loss/len(train_ds):.4f} val_roc_auc={val_auc:.4f} val_pr_auc={val_pr:.4f}", flush=True)

    model.load_state_dict(best_sd)
    val_logits, val_y = predict(val_loader)
    temp = fit_temperature(val_logits, val_y)
    val_prob = 1.0 / (1.0 + np.exp(-np.clip(val_logits / temp, -30, 30)))
    thr_bal, thr_safe = select_thresholds(val_y, val_prob, target_fpr=0.015)

    test_logits, test_y = predict(test_loader)
    test_prob = 1.0 / (1.0 + np.exp(-np.clip(test_logits / temp, -30, 30)))

    obf_logits, obf_y = predict(obf_loader)
    obf_prob = 1.0 / (1.0 + np.exp(-np.clip(obf_logits / temp, -30, 30)))

    bin_path = OUT_DIR / "molly-dom-v1.mollybin"
    export_info = export_mollybin(bin_path, "dom", model, mean, std, temp, thr_bal, thr_safe)

    # Verify INT8 .mollybin accuracy & max drift against FP32 on test set!
    test_samples = [(extract_dom_numeric(r), extract_dom_attr_ids(r), extract_dom_text_ids(str(r.get("text") or ""))) for r in test_rows]
    int8_probs = run_mollybin_verify(bin_path, test_samples, "dom")
    max_drift = float(np.max(np.abs(int8_probs - test_prob))) if len(test_prob) else 0.0
    int8_auc = compute_roc_auc(test_y, int8_probs)

    # Export ONNX too (for MindSpore Lite / ONNX Runtime compatibility)
    onnx_path = OUT_DIR / "molly-dom-v1.onnx"
    try:
        model_cpu = model.cpu().eval()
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

    # Save 12 parity test vectors (6 pos + 6 neg from real unseen test set) for TS <-> Python bit-exact verification
    pos_idx = [i for i, r in enumerate(test_rows) if r["label"] == 1][:6]
    neg_idx = [i for i, r in enumerate(test_rows) if r["label"] == 0][:6]
    parity = []
    for idx in pos_idx + neg_idx:
        r = test_rows[idx]
        parity.append({
            "input": r,
            "numeric": [round(float(v), 6) for v in test_samples[idx][0]],
            "attr_ids": test_samples[idx][1],
            "text_ids": test_samples[idx][2],
            "expected_prob": round(float(int8_probs[idx]), 6),
        })

    metrics = {
        "train_seconds": round(time.time() - t0, 1),
        "samples": {"train": len(train_rows), "val": len(val_rows), "test": len(test_rows)},
        "temperature": round(temp, 4),
        "thresholds": {"balanced": thr_bal, "safe": thr_safe},
        "test_fp32": {
            "roc_auc": round(compute_roc_auc(test_y, test_prob), 4),
            "pr_auc": round(compute_pr_auc(test_y, test_prob), 4),
            "at_balanced": eval_at_threshold(test_y, test_prob, thr_bal),
            "at_safe": eval_at_threshold(test_y, test_prob, thr_safe),
        },
        "test_int8_mollybin": {
            "roc_auc": round(int8_auc, 4),
            "max_prob_drift_vs_fp32": round(max_drift, 5),
            "at_balanced": eval_at_threshold(test_y, int8_probs, thr_bal),
            "at_safe": eval_at_threshold(test_y, int8_probs, thr_safe),
        },
        "obfuscated_zero_rule_stress_test": {
            "roc_auc": round(compute_roc_auc(obf_y, obf_prob), 4),
            "pr_auc": round(compute_pr_auc(obf_y, obf_prob), 4),
            "at_balanced": eval_at_threshold(obf_y, obf_prob, thr_bal),
        },
        "artifact": export_info,
        "onnx_exported": onnx_ok,
    }
    print("[dom] FINAL METRICS:", json.dumps(metrics, indent=2), flush=True)
    return metrics, parity


# ---------------------------------------------------------------------------
# Train Network Model
# ---------------------------------------------------------------------------
def train_net_model(data_dir: Path) -> tuple[dict, list[dict]]:
    t0 = time.time()
    train_rows = load_jsonl(data_dir / "net_train.jsonl")
    val_rows = load_jsonl(data_dir / "net_val.jsonl")
    test_rows = load_jsonl(data_dir / "net_test.jsonl")

    raw_train_num = np.array(
        [extract_net_features(r["url"], r.get("resourceType", ""), int(r.get("isThirdParty", 1)))[0] for r in train_rows],
        dtype=np.float32,
    )
    mean = raw_train_num.mean(axis=0)
    std = np.maximum(raw_train_num.std(axis=0), 1e-4)

    train_ds = NetDataset(train_rows, mean, std, training=True)
    val_ds = NetDataset(val_rows, mean, std, training=False)
    test_ds = NetDataset(test_rows, mean, std, training=False)
    print(f"[net] Featurized train={len(train_ds)} val={len(val_ds)} test={len(test_ds)} in {time.time()-t0:.1f}s", flush=True)

    # Zero-rule unseen-domain stress test (mask every test URL host to neutral domain!)
    masked_test_rows = []
    for r in test_rows:
        c = dict(r)
        parts = c["url"].split("/", 3)
        if len(parts) >= 4:
            c["url"] = f"https://cdn.alpha-web.net/{parts[3]}"
        masked_test_rows.append(c)
    masked_ds = NetDataset(masked_test_rows, mean, std, training=False)

    train_loader = DataLoader(train_ds, batch_size=1024, shuffle=True, collate_fn=collate_net)
    val_loader = DataLoader(val_ds, batch_size=2048, shuffle=False, collate_fn=collate_net)
    test_loader = DataLoader(test_ds, batch_size=2048, shuffle=False, collate_fn=collate_net)
    masked_loader = DataLoader(masked_ds, batch_size=2048, shuffle=False, collate_fn=collate_net)

    model = MollyNetNet().to(DEVICE)
    n_pos = max(1, int(train_ds.labels.sum()))
    n_neg = max(1, int(len(train_ds) - n_pos))
    pos_weight = torch.tensor([min(3.0, max(0.6, (n_neg / n_pos) * 0.8))], device=DEVICE)

    epochs = 14
    opt = torch.optim.AdamW(model.parameters(), lr=1.2e-3, weight_decay=6e-3)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)

    @torch.no_grad()
    def predict(loader):
        model.eval()
        all_logits, all_y = [], []
        for x, ui, um, y in loader:
            x, ui, um = x.to(DEVICE), ui.to(DEVICE), um.to(DEVICE)
            all_logits.append(model(x, ui, um).cpu().numpy())
            all_y.append(y.numpy())
        return np.concatenate(all_logits), np.concatenate(all_y)

    best_score = -1.0
    best_sd = None
    for ep in range(1, epochs + 1):
        model.train()
        total_loss = 0.0
        for x, ui, um, y in train_loader:
            x, ui, um, y = x.to(DEVICE), ui.to(DEVICE), um.to(DEVICE), y.to(DEVICE)
            opt.zero_grad(set_to_none=True)
            logits = model(x, ui, um)
            loss = focal_bce_loss(logits, y, pos_weight=pos_weight, label_smoothing=0.04)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            opt.step()
            total_loss += float(loss.item()) * len(y)
        sched.step()
        val_logits, val_y = predict(val_loader)
        val_prob = 1.0 / (1.0 + np.exp(-np.clip(val_logits, -30, 30)))
        val_auc = compute_roc_auc(val_y, val_prob)
        val_pr = compute_pr_auc(val_y, val_prob)
        score = 0.5 * val_auc + 0.5 * val_pr
        if score > best_score:
            best_score = score
            best_sd = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
        if ep % 2 == 1 or ep == epochs:
            print(f"[net] epoch {ep:02d}/{epochs} loss={total_loss/len(train_ds):.4f} val_roc_auc={val_auc:.4f} val_pr_auc={val_pr:.4f}", flush=True)

    model.load_state_dict(best_sd)
    val_logits, val_y = predict(val_loader)
    temp = fit_temperature(val_logits, val_y)
    val_prob = 1.0 / (1.0 + np.exp(-np.clip(val_logits / temp, -30, 30)))
    thr_bal, thr_safe = select_thresholds(val_y, val_prob, target_fpr=0.012)

    test_logits, test_y = predict(test_loader)
    test_prob = 1.0 / (1.0 + np.exp(-np.clip(test_logits / temp, -30, 30)))

    masked_logits, masked_y = predict(masked_loader)
    masked_prob = 1.0 / (1.0 + np.exp(-np.clip(masked_logits / temp, -30, 30)))

    bin_path = OUT_DIR / "molly-net-v1.mollybin"
    export_info = export_mollybin(bin_path, "net", model, mean, std, temp, thr_bal, thr_safe)

    test_samples = [
        extract_net_features(r["url"], r.get("resourceType", ""), int(r.get("isThirdParty", 1)))
        for r in test_rows
    ]
    int8_probs = run_mollybin_verify(bin_path, test_samples, "net")
    max_drift = float(np.max(np.abs(int8_probs - test_prob))) if len(test_prob) else 0.0
    int8_auc = compute_roc_auc(test_y, int8_probs)

    onnx_path = OUT_DIR / "molly-net-v1.onnx"
    try:
        model_cpu = model.cpu().eval()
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
            "numeric": [round(float(v), 6) for v in test_samples[idx][0]],
            "url_ids": test_samples[idx][1],
            "expected_prob": round(float(int8_probs[idx]), 6),
        })

    metrics = {
        "train_seconds": round(time.time() - t0, 1),
        "samples": {"train": len(train_rows), "val": len(val_rows), "test": len(test_rows)},
        "temperature": round(temp, 4),
        "thresholds": {"balanced": thr_bal, "safe": thr_safe},
        "test_fp32": {
            "roc_auc": round(compute_roc_auc(test_y, test_prob), 4),
            "pr_auc": round(compute_pr_auc(test_y, test_prob), 4),
            "at_balanced": eval_at_threshold(test_y, test_prob, thr_bal),
            "at_safe": eval_at_threshold(test_y, test_prob, thr_safe),
        },
        "test_int8_mollybin": {
            "roc_auc": round(int8_auc, 4),
            "max_prob_drift_vs_fp32": round(max_drift, 5),
            "at_balanced": eval_at_threshold(test_y, int8_probs, thr_bal),
            "at_safe": eval_at_threshold(test_y, int8_probs, thr_safe),
        },
        "domain_masked_cname_stress_test": {
            "roc_auc": round(compute_roc_auc(masked_y, masked_prob), 4),
            "pr_auc": round(compute_pr_auc(masked_y, masked_prob), 4),
            "at_balanced": eval_at_threshold(masked_y, masked_prob, thr_bal),
        },
        "artifact": export_info,
        "onnx_exported": onnx_ok,
    }
    print("[net] FINAL METRICS:", json.dumps(metrics, indent=2), flush=True)
    return metrics, parity


def main() -> None:
    seed_everything(2026)
    if Path("/content").exists():
        os.chdir("/content")
    print("[cwd]", os.getcwd(), "files:", sorted(os.listdir(".")), flush=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    data_dir = Path("dataset")
    bundle_candidates = [
        Path("dataset_bundle.tar.gz"),
        Path("/content/dataset_bundle.tar.gz"),
        Path("/root/dataset_bundle.tar.gz"),
    ]
    bundle_path = next((p for p in bundle_candidates if p.exists()), None)
    if bundle_path is None:
        raise FileNotFoundError(f"dataset_bundle.tar.gz not found in {bundle_candidates}; cwd={os.getcwd()}")
    data_dir.mkdir(parents=True, exist_ok=True)
    with tarfile.open(bundle_path, "r:gz") as tar:
        tar.extractall(data_dir)
    print("[dataset] Extracted:", sorted(p.name for p in data_dir.iterdir()), flush=True)

    gpu_info = {
        "cuda_available": torch.cuda.is_available(),
        "device": torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU",
        "vram_gb": round(torch.cuda.get_device_properties(0).total_memory / 1e9, 2) if torch.cuda.is_available() else 0.0,
        "torch_version": torch.__version__,
    }
    print("[gpu]", json.dumps(gpu_info), flush=True)

    dom_metrics, dom_parity = train_dom_model(data_dir)
    net_metrics, net_parity = train_net_model(data_dir)

    total_bytes = dom_metrics["artifact"]["bytes"] + net_metrics["artifact"]["bytes"]
    summary = {
        "gpu": gpu_info,
        "combined_mollybin_bytes": total_bytes,
        "combined_mollybin_mb": round(total_bytes / (1024 * 1024), 3),
        "dom": dom_metrics,
        "net": net_metrics,
    }
    (OUT_DIR / "metrics.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
    (OUT_DIR / "parity_vectors.json").write_text(
        json.dumps({"dom": dom_parity, "net": net_parity}, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )

    # Pack all outputs into one tarball for fast single-command download
    out_tar = Path("trained_artifacts.tar.gz")
    with tarfile.open(out_tar, "w:gz") as tar:
        for p in sorted(OUT_DIR.iterdir()):
            tar.add(p, arcname=p.name)
    print(f"[done] Combined .mollybin = {summary['combined_mollybin_mb']} MB | Bundle = {out_tar.stat().st_size / 1024 / 1024:.2f} MB", flush=True)


if __name__ == "__main__":
    main()
