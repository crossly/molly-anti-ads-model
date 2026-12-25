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

import subprocess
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
        run(["colab", "install", "-s", SESSION, "onnx", "onnxscript"], check=False)

        run(["colab", "upload", "-s", SESSION, str(ROOT / "training" / "features.py"), "content/features.py"])
        run(["colab", "upload", "-s", SESSION, str(ROOT / "training" / "distill_colab.py"), "content/distill_colab.py"])
        run(["colab", "upload", "-s", SESSION, str(dataset_tar), "content/dataset_bundle.tar.gz"])

        run(["colab", "exec", "-s", SESSION, "--timeout", "360", "-f", str(ROOT / "training" / "distill_colab.py")])

        local_tar = models_dir / "trained_artifacts.tar.gz"
        run(["colab", "download", "-s", SESSION, "content/trained_artifacts.tar.gz", str(local_tar)])

        # Remove stale onnx.data files so old larger teacher data doesn't linger
        for old in list(models_dir.glob("*.onnx*")):
            old.unlink(missing_ok=True)

        with tarfile.open(local_tar, "r:gz") as tar:
            tar.extractall(models_dir)
        local_tar.unlink(missing_ok=True)

        print(f"[colab-distill] Extracted distilled models to {models_dir} (GPU={gpu}):", flush=True)
        for p in sorted(models_dir.iterdir()):
            if p.name.startswith("molly-"):
                print(f"  - {p.name}: {p.stat().st_size / 1024:.1f} KB", flush=True)
    finally:
        print(f"[colab-distill] Releasing Colab GPU session {SESSION}...", flush=True)
        subprocess.run(["colab", "stop", "-s", SESSION], text=True, check=False)
        subprocess.run(["colab", "usage"], text=True, check=False)


if __name__ == "__main__":
    main()
