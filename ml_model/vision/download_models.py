"""Download the two open-source models the pipeline needs (one-time, ~6.7 MB).

  python -m ml_model.vision.download_models

Sources (GitHub releases, verified):
- yolox_nano.onnx      3,659,407 bytes, Apache-2.0, Megvii-BaseDetection/YOLOX
- plate_ocr.onnx       3,344,292 bytes, MIT, ankandrew/fast-plate-ocr (cct-xs-v2)
- plate_ocr.yaml         1,725 bytes, MIT, ankandrew/fast-plate-ocr
"""

import argparse
import os
import sys
import urllib.request

from . import config

GITHUB = "https://github.com"

OCR_VARIANTS = {
    "xs": {  # lightest, ~0.3 ms/plate on CPU - default
        "plate_ocr.onnx": (
            GITHUB + "/ankandrew/fast-plate-ocr/releases/download/arg-plates/"
            "cct_xs_v2_global.onnx",
            3344292,
        ),
        "plate_ocr.yaml": (
            GITHUB + "/ankandrew/fast-plate-ocr/releases/download/arg-plates/"
            "cct_xs_v2_global_plate_config.yaml",
            1725,
        ),
    },
    "s": {  # a bit larger, higher accuracy
        "plate_ocr.onnx": (
            GITHUB + "/ankandrew/fast-plate-ocr/releases/download/arg-plates/"
            "cct_s_v2_global.onnx",
            5262230,
        ),
        "plate_ocr.yaml": (
            GITHUB + "/ankandrew/fast-plate-ocr/releases/download/arg-plates/"
            "cct_s_v2_global_plate_config.yaml",
            1725,
        ),
    },
}

DETECTOR = (
    "yolox_nano.onnx",
    GITHUB + "/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_nano.onnx",
    3659407,
)


def _fetch(url, dest, expected):
    tmp = dest + ".part"
    req = urllib.request.Request(url, headers={"User-Agent": "ParkPulse/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as fh:
            total = int(resp.headers.get("Content-Length") or 0)
            done = 0
            while True:
                chunk = resp.read(1 << 16)
                if not chunk:
                    break
                fh.write(chunk)
                done += len(chunk)
                if total:
                    print(f"\r  {done / 1e6:.1f} / {total / 1e6:.1f} MB", end="")
        print()

        with open(tmp, "rb") as fh:
            head = fh.read(64)
        if head.lstrip().startswith(b"<"):
            raise RuntimeError(f"{url} returned HTML instead of a file")
        size = os.path.getsize(tmp)
        if expected and abs(size - expected) > max(16, int(expected * 0.01)):
            raise RuntimeError(
                f"size mismatch for {os.path.basename(dest)}: {size} != {expected}")
        os.replace(tmp, dest)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def download(ocr_variant="xs", force=False):
    os.makedirs(config.WEIGHTS_DIR, exist_ok=True)
    jobs = [DETECTOR] + [
        (name, url, size)
        for name, (url, size) in OCR_VARIANTS[ocr_variant].items()
    ]
    for name, url, size in jobs:
        dest = os.path.join(config.WEIGHTS_DIR, name)
        if not force and os.path.isfile(dest) and os.path.getsize(dest) == size:
            print(f"[ok] {name} already present ({size} bytes)")
            continue
        print(f"[get] {name}  <-  {url}")
        _fetch(url, dest, size)
        print(f"[ok] {name} ({os.path.getsize(dest)} bytes)")
    print("\nAll models ready. Start the app: python app.py")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ocr", choices=sorted(OCR_VARIANTS), default="xs",
                        help="plate OCR variant (default: xs = smallest)")
    parser.add_argument("--force", action="store_true",
                        help="re-download even if files exist")
    args = parser.parse_args(argv)
    try:
        download(args.ocr, args.force)
    except Exception as exc:  # noqa: BLE001 - friendly CLI output
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
