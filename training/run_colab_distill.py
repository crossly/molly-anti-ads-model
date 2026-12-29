#!/usr/bin/env python3
"""
Automated Google Colab CLI GPU orchestrator for Knowledge Distillation (v5-distilled):
  - Allocates GPU on Colab (standard T4 first -> L4 -> A100)
  - Uploads features.py, distill_colab.py, and clean v4 dataset_bundle.tar.gz
  - Runs 2-model Teacher Ensemble -> Tiny/Compact Student QAD Distillation
  - Downloads winning distilled INT8 .mollybin + .onnx + metrics.json + parity_vectors.json
  - Always terminates the Colab session cleanly in finally!
"""

from __future__ import annotations

import json
import subprocess
import sys
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SESSION = "molly-anti-ads-distill"
GPU_PRIORITY = [("T4", False), ("L4", False), ("A100", False), ("G4", False)]
ALLOC_TIMEOUT_SEC = 50


def run(cmd: list[str], check: bool = True) -> subprocess.CompletedProcess:
    print(f"$ {' '.join(cmd)}", flush=True)
    return subprocess.run(cmd, check=check, text=True)


def allocate_best_gpu() -> str:
    subprocess.run(["colab", "stop", "-s", SESSION], capture_output=True, text=True)
    for gpu, high_mem in GPU_PRIORITY:
        label = f"{gpu}{'-highmem' if high_mem else ''}"
        print(f"[colab-distill] Trying GPU: {label} ...", flush=True)
        args = ["colab", "new", "-s", SESSION, "--gpu", gpu]
        if high_mem:
            args.append("--high-mem")
        try:
            res = subprocess.run(args, capture_output=True, text=True, timeout=ALLOC_TIMEOUT_SEC)
        except subprocess.TimeoutExpired:
            print(f"[colab-distill] {gpu} timed out after {ALLOC_TIMEOUT_SEC}s, falling back...", flush=True)
            subprocess.run(["colab", "stop", "-s", SESSION], capture_output=True, text=True)
            continue
        if res.returncode == 0:
            print(f"[colab-distill] SUCCESS! Allocated GPU: {gpu}", flush=True)
            if res.stdout:
                print(res.stdout.strip(), flush=True)
            return gpu
        print(f"[colab-distill] {gpu} unavailable: {(res.stderr or res.stdout).strip()[:220]}", flush=True)
    raise RuntimeError("Failed to allocate any GPU tier on Colab.")


def main() -> None:
    net_only = "--net-only" in sys.argv
    dom_only = "--dom-only" in sys.argv
    dataset_tar = ROOT / "data" / "packed" / "dataset_bundle.tar.xz"
    if not dataset_tar.exists():
        dataset_tar = ROOT / "data" / "packed" / "dataset_bundle.tar.gz"
    if not dataset_tar.exists():
        raise FileNotFoundError(f"Missing {dataset_tar}")

    models_dir = ROOT / "models"
    models_dir.mkdir(parents=True, exist_ok=True)

    gpu = allocate_best_gpu()
    try:
        probe_code = (
            "import subprocess, torch\n"
            "print('CUDA:', torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'NONE')\n"
            "print(subprocess.getoutput('nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv'))\n"
        )
        subprocess.run(["colab", "exec", "-s", SESSION], input=probe_code, text=True, check=True)
        run(["colab", "install", "-s", SESSION, "onnx", "onnxscript", "lightgbm"], check=False)

        run(["colab", "upload", "-s", SESSION, str(ROOT / "training" / "features.py"), "content/features.py"])
        run(["colab", "upload", "-s", SESSION, str(ROOT / "training" / "distill_colab.py"), "content/distill_colab.py"])

        # Chunked upload safeguard (> 9 MB auto-splits into 7 MB chunks to bypass Colab's 15 MB PUT proxy cap!)
        raw_bytes = dataset_tar.read_bytes()
        chunk_size = 7 * 1024 * 1024
        if len(raw_bytes) <= 9 * 1024 * 1024:
            for attempt in range(1, 4):
                res = run(["colab", "upload", "-s", SESSION, str(dataset_tar), f"content/{dataset_tar.name}"], check=False)
                if res.returncode == 0:
                    break
                if attempt == 3:
                    raise RuntimeError(f"Failed to upload {dataset_tar.name} after 3 attempts")
                import time
                print(f"[colab-distill] Upload retry {attempt}/3 in 4s...", flush=True)
                time.sleep(4)
        else:
            import tempfile, time
            n_parts = (len(raw_bytes) + chunk_size - 1) // chunk_size
            print(f"[colab-distill] Chunked upload: {len(raw_bytes)/1048576:.2f} MB -> {n_parts} parts", flush=True)
            with tempfile.TemporaryDirectory() as td:
                for idx in range(n_parts):
                    part_path = Path(td) / f"{dataset_tar.name}.part{idx}"
                    part_path.write_bytes(raw_bytes[idx * chunk_size:(idx + 1) * chunk_size])
                    for attempt in range(1, 4):
                        res = run(["colab", "upload", "-s", SESSION, str(part_path), f"content/{part_path.name}"], check=False)
                        if res.returncode == 0:
                            break
                        if attempt == 3:
                            raise RuntimeError(f"Failed to upload {part_path.name}")
                        time.sleep(3)

        if net_only:
            exec_code = "import os, runpy; os.environ['MOLLY_NET_ONLY']='1'; runpy.run_path('/content/distill_colab.py', run_name='__main__')\n"
            subprocess.run(["colab", "exec", "-s", SESSION, "--timeout", "900"], input=exec_code, text=True, check=True)
        elif dom_only:
            exec_code = "import os, runpy; os.environ['MOLLY_DOM_ONLY']='1'; runpy.run_path('/content/distill_colab.py', run_name='__main__')\n"
            subprocess.run(["colab", "exec", "-s", SESSION, "--timeout", "900"], input=exec_code, text=True, check=True)
        else:
            run(["colab", "exec", "-s", SESSION, "--timeout", "1500", "-f", str(ROOT / "training" / "distill_colab.py")])

        local_tar = models_dir / "trained_artifacts.tar.gz"
        import time
        for attempt in range(1, 6):
            res = run(["colab", "download", "-s", SESSION, "content/trained_artifacts.tar.gz", str(local_tar)], check=False)
            if res.returncode == 0 and local_tar.exists() and local_tar.stat().st_size > 1024:
                break
            if attempt == 5:
                raise RuntimeError("Failed to download trained_artifacts.tar.gz after 5 attempts")
            print(f"[colab-distill] Download retry {attempt}/5 in 4s...", flush=True)
            time.sleep(4)

        # Remove only stale onnx files for models being replaced
        if net_only:
            for old in list(models_dir.glob("molly-net-v1.onnx*")):
                old.unlink(missing_ok=True)
        elif dom_only:
            for old in list(models_dir.glob("molly-dom-v1.onnx*")):
                old.unlink(missing_ok=True)
        else:
            for old in list(models_dir.glob("*.onnx*")):
                old.unlink(missing_ok=True)

        with tarfile.open(local_tar, "r:gz") as tar:
            tar.extractall(models_dir)
        local_tar.unlink(missing_ok=True)

        if dom_only:
            dom_m_path = models_dir / "dom_metrics.json"
            dom_p_path = models_dir / "dom_parity_vectors.json"
            if dom_m_path.exists() and (models_dir / "metrics.json").exists():
                cur_m = json.loads((models_dir / "metrics.json").read_text(encoding="utf-8"))
                new_m = json.loads(dom_m_path.read_text(encoding="utf-8"))
                cur_m["version"] = "13.0.0-distilled"
                cur_m["gpu"] = new_m["gpu"]
                cur_m["dom"] = new_m["dom"]
                comb = cur_m["dom"]["artifact"]["bytes"] + cur_m["net"]["artifact"]["bytes"]
                cur_m["combined_mollybin_bytes"] = comb
                cur_m["combined_mollybin_kb"] = round(comb / 1024.0, 1)
                cur_m["combined_mollybin_mb"] = round(comb / (1024.0 * 1024.0), 3)
                cur_m["compression_ratio_vs_v4"] = round(3668100 / max(comb, 1), 2)
                (models_dir / "metrics.json").write_text(json.dumps(cur_m, indent=2), encoding="utf-8")
                dom_m_path.unlink(missing_ok=True)
            if dom_p_path.exists() and (models_dir / "parity_vectors.json").exists():
                cur_p = json.loads((models_dir / "parity_vectors.json").read_text(encoding="utf-8"))
                cur_p["dom"] = json.loads(dom_p_path.read_text(encoding="utf-8"))
                (models_dir / "parity_vectors.json").write_text(json.dumps(cur_p, indent=2), encoding="utf-8")
                dom_p_path.unlink(missing_ok=True)

        if net_only:
            # Merge newly trained NET metrics & parity vectors cleanly into existing models/metrics.json & parity_vectors.json
            net_m_path = models_dir / "net_metrics.json"
            net_p_path = models_dir / "net_parity_vectors.json"
            if net_m_path.exists() and (models_dir / "metrics.json").exists():
                cur_m = json.loads((models_dir / "metrics.json").read_text(encoding="utf-8"))
                new_m = json.loads(net_m_path.read_text(encoding="utf-8"))
                cur_m["version"] = "13.0.0-distilled"
                cur_m["gpu"] = new_m["gpu"]
                cur_m["net"] = new_m["net"]
                comb = cur_m["dom"]["artifact"]["bytes"] + cur_m["net"]["artifact"]["bytes"]
                cur_m["combined_mollybin_bytes"] = comb
                cur_m["combined_mollybin_kb"] = round(comb / 1024.0, 1)
                cur_m["combined_mollybin_mb"] = round(comb / (1024.0 * 1024.0), 3)
                cur_m["compression_ratio_vs_v4"] = round(3668100 / max(comb, 1), 2)
                (models_dir / "metrics.json").write_text(json.dumps(cur_m, indent=2), encoding="utf-8")
                net_m_path.unlink(missing_ok=True)
            if net_p_path.exists() and (models_dir / "parity_vectors.json").exists():
                cur_p = json.loads((models_dir / "parity_vectors.json").read_text(encoding="utf-8"))
                cur_p["net"] = json.loads(net_p_path.read_text(encoding="utf-8"))
                (models_dir / "parity_vectors.json").write_text(json.dumps(cur_p, indent=2), encoding="utf-8")
                net_p_path.unlink(missing_ok=True)

        print(f"[colab-distill] Extracted distilled models to {models_dir} (GPU={gpu}, net_only={net_only}):", flush=True)
        for p in sorted(models_dir.iterdir()):
            if p.name.startswith("molly-"):
                print(f"  - {p.name}: {p.stat().st_size / 1024:.1f} KB", flush=True)
    finally:
        print(f"[colab-distill] Releasing Colab GPU session {SESSION}...", flush=True)
        subprocess.run(["colab", "stop", "-s", SESSION], text=True, check=False)
        subprocess.run(["colab", "usage"], text=True, check=False)


if __name__ == "__main__":
    main()
