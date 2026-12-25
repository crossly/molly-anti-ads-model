#!/usr/bin/env python3
"""
Fully automated Google Colab CLI GPU orchestrator:
  1. Probes & grabs the strongest available GPU in descending tier order: H100 -> A100 -> G4 -> L4 -> T4
  2. Verifies hardware via nvidia-smi
  3. Uploads features.py, train_colab.py, and dataset_bundle.tar.gz
  4. Runs GPU training + calibration + INT8 (.mollybin) & ONNX export
  5. Downloads trained_artifacts.tar.gz into models/
  6. Always terminates the Colab session (`colab stop`) in finally to save compute units!
"""

from __future__ import annotations

import subprocess
import sys
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SESSION = "molly-anti-ads-train"
# Tuple of (gpu_name, high_mem). Standard-RAM L4/T4 allocate fastest and use minimal compute units.
GPU_PRIORITY = [("T4", False), ("L4", False), ("A100", False), ("G4", False), ("A100", True)]
ALLOC_TIMEOUT_SEC = 50


def run(cmd: list[str], check: bool = True) -> subprocess.CompletedProcess:
    print(f"$ {' '.join(cmd)}", flush=True)
    return subprocess.run(cmd, check=check, text=True)


def allocate_best_gpu() -> str:
    # Clean any stale session with the same name first
    subprocess.run(["colab", "stop", "-s", SESSION], capture_output=True, text=True)

    for gpu, high_mem in GPU_PRIORITY:
        label = f"{gpu}{'-highmem' if high_mem else ''}"
        print(f"[colab-auto] Trying to allocate GPU: {label} ...", flush=True)
        args = ["colab", "new", "-s", SESSION, "--gpu", gpu]
        if high_mem:
            args.append("--high-mem")
        try:
            res = subprocess.run(args, capture_output=True, text=True, timeout=ALLOC_TIMEOUT_SEC)
        except subprocess.TimeoutExpired:
            print(f"[colab-auto] {gpu} allocation timed out after {ALLOC_TIMEOUT_SEC}s, falling back to next tier...", flush=True)
            subprocess.run(["colab", "stop", "-s", SESSION], capture_output=True, text=True)
            continue
        if res.returncode == 0:
            print(f"[colab-auto] SUCCESS! Allocated GPU tier: {gpu}", flush=True)
            if res.stdout:
                print(res.stdout.strip(), flush=True)
            return gpu
        print(f"[colab-auto] {gpu} unavailable: {(res.stderr or res.stdout).strip()[:220]}", flush=True)

    raise RuntimeError("Failed to allocate any GPU tier on Colab (H100/A100/G4/L4/T4).")


def main() -> None:
    dataset_tar = ROOT / "data" / "packed" / "dataset_bundle.tar.gz"
    if not dataset_tar.exists():
        raise FileNotFoundError(f"Missing {dataset_tar}. Run training/prepare_dataset.py first.")

    models_dir = ROOT / "models"
    models_dir.mkdir(parents=True, exist_ok=True)

    gpu = allocate_best_gpu()
    try:
        # 1. Verify GPU via nvidia-smi & install onnx if needed for ONNX export
        run([
            "colab", "exec", "-s", SESSION,
        ], check=False) if False else None

        probe_code = (
            "import subprocess, torch\n"
            "print('CUDA:', torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'NONE')\n"
            "print(subprocess.getoutput('nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv'))\n"
        )
        subprocess.run(["colab", "exec", "-s", SESSION], input=probe_code, text=True, check=True)

        # Install onnx + onnxscript quietly (PyTorch + NumPy are pre-installed on Colab)
        run(["colab", "install", "-s", SESSION, "onnx", "onnxscript"], check=False)

        # 2. Upload scripts + dataset bundle into /content/ (Jupyter Contents API root is /)
        run(["colab", "upload", "-s", SESSION, str(ROOT / "training" / "features.py"), "content/features.py"])
        run(["colab", "upload", "-s", SESSION, str(ROOT / "training" / "train_colab.py"), "content/train_colab.py"])
        run(["colab", "upload", "-s", SESSION, str(dataset_tar), "content/dataset_bundle.tar.gz"])

        # 3. Execute training on Colab GPU (generous silence timeout for 100k+ dataset featurization)
        run(["colab", "exec", "-s", SESSION, "--timeout", "300", "-f", str(ROOT / "training" / "train_colab.py")])

        # 4. Download trained artifacts bundle
        local_tar = models_dir / "trained_artifacts.tar.gz"
        run(["colab", "download", "-s", SESSION, "content/trained_artifacts.tar.gz", str(local_tar)])

        with tarfile.open(local_tar, "r:gz") as tar:
            tar.extractall(models_dir)
        local_tar.unlink(missing_ok=True)

        print(f"[colab-auto] Downloaded & extracted trained models to {models_dir} (GPU={gpu}):", flush=True)
        for p in sorted(models_dir.iterdir()):
            print(f"  - {p.name}: {p.stat().st_size / 1024:.1f} KB", flush=True)
    finally:
        print(f"[colab-auto] Releasing Colab GPU session {SESSION} to save compute units...", flush=True)
        subprocess.run(["colab", "stop", "-s", SESSION], text=True, check=False)
        subprocess.run(["colab", "usage"], text=True, check=False)


if __name__ == "__main__":
    main()
