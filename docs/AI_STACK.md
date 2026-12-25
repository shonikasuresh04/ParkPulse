# ParkPulse AI Stack — lowest-weight open-source models for CPU / low-RAM devices

This document records the model search, why each model was chosen, and how to
run and calibrate the pipeline. The goal is narrow and deliberate: **use AI only
where it solves a dynamic, physical problem** — reading what the camera sees —
and keep everything else (allocation, booking, rules) as plain code. No AI slop.

## What the AI must do

1. Detect the vehicle in a camera frame (image processing).
2. Size the vehicle in real metres (width / height / length).
3. Categorise it: **SUV / sedan / hatchback**.
4. Read the number plate.
5. Feed the category to the slot allocator so the gate allocates instantly
   (reduces parking-in / parking-out time).

## Chosen stack (total model footprint: **6.68 MB**)

| Stage | Model | Params | ONNX size | Licence | Why |
|---|---|---|---|---|---|
| Vehicle detection | **YOLOX-Nano** @416 | **0.91 M** | **3.49 MB** | Apache-2.0 | Lightest model in its accuracy class with official ONNX weights; runs ~tens of ms/frame on any CPU; no GPU, no torch at runtime |
| Plate reading | **fast-plate-ocr `cct-xs-v2-global`** | tiny (XS) | **3.19 MB** | MIT | Sub-millisecond per plate on CPU (0.32–0.47 ms benchmarked by the authors); reads 60+ countries' plate layouts; output decoded with a 20-line CTC reader |
| Plate localisation | classic CV (contours) | — | **0 MB** | — | Plate candidates found inside the vehicle box with aspect/area/fill filters — no extra model weight; a learned detector can replace it later |
| Sizing + category | ground-plane homography + thresholds | — | **0 MB** | — | Real metres from 4 calibration points; SUV/sedan/hatchback from measured dimensions (the same signal a parking garage uses) |
| Slot allocation | plain rules (`ml_model/slot_allocation.py`) | — | **0 MB** | — | Category → slot tier with escalation; deterministic, testable, instant |

Runtime dependency: `onnxruntime` (CPU) + `opencv-python-headless` — **no
PyTorch, no TensorFlow, no GPU**. Peak RAM is dominated by onnxruntime (~100–200 MB), which fits low-RAM devices.

## Candidates considered and rejected

| Model | Size | Licence / reason rejected |
|---|---|---|
| YOLO26-n ([Ultralytics blog](https://www.ultralytics.com/blog/best-object-detection-models-edge-devices)) | 2.4 M params, 38.9 ms CPU | Fastest, but Ultralytics AGPL/enterprise licensing applies to products that keep their models closed |
| YOLOv8n / YOLOv5n ([YOLOv5 v6.0 release](https://github.com/ultralytics/yolov5/releases/tag/v6.0), [YOLO26 vs YOLOv8](https://docs.ultralytics.com/compare/yolov8-vs-yolo26)) | 3.2 M / 1.9 M params | AGPL-3.0 — same licensing problem as above |
| NanoDet-Plus ([repo](https://github.com/RangiLyu/nanodet)) | ~2.5 M params | Apache-2.0 and a fine option, but heavier and slower than YOLOX-Nano for the same job |
| YOLOX-Tiny | 5.06 M params | 5× the weight of Nano with no benefit for large, close-range gate images |
| Tesseract OCR | ~15 MB+ language data | Whole-image OCR, slow, poor on plates at an angle; a plate-specific CTC model is smaller *and* more accurate |
| EasyOCR / PaddleOCR | 10–100+ MB, torch/paddle runtime | Far beyond a low-RAM CPU budget |
| FAKMAT plate OCR ([repo](https://github.com/uldgAli/fakmat)) | 5.3 MB | GPL-3.0 and Turkish plates only |
| fast-alpr plate detector ([repo](https://github.com/ankandrew/fast-alpr)) | 7.8 MB extra | Optional upgrade; the CV localiser keeps the default footprint at 6.68 MB |
| Unified multi-task vehicle models (e.g. DINOv2-based, [example](https://huggingface.co/wms2537/VehicleDINO)) | 139–450 MB | Two orders of magnitude too heavy for the target devices |

## How it maps to the code

```
ml_model/vision/
├── config.py            # all thresholds, calibration points, paths (import-light)
├── detector.py          # YOLOX-Nano ONNX session → vehicle boxes
├── yolo.py              # letterbox + grid decode + NMS (numpy only)
├── sizing.py            # homography → span_m / height_m / depth_m
├── category.py          # geometry → suv | sedan | hatchback (or model class)
├── plate.py             # CV plate localiser + CTC OCR reader
├── pipeline.py          # process_frame(): detect → size → categorise → plate
├── download_models.py   # one-time fetch of the two ONNX models (~6.7 MB)
└── weights/             # downloaded models (git-ignored)
ml_model/slot_allocation.py   # category → slot tier (large/medium/small)
POST /api/scan           # camera photo in → plate + category + slot out
```

Category rules (all thresholds live in `config.py`, tune for your region):

- **front view**: SUV if height ≥ 1.58 m or width ≥ 1.85 m; hatchback if
  height < 1.50 m and width < 1.74 m; else sedan.
- **side view**: SUV if height ≥ 1.58 m, or length ≥ 4.55 m with height ≥ 1.52 m;
  hatchback if length < 4.30 m and height < 1.55 m; else sedan.
- If a **fine-tuned 3-class detector** is installed (below), its class wins.

Slot tiers: large = 1–4 (SUV/truck/bus), medium = 5–8 (sedan), small = 9–12
(hatchback). Smaller cars escalate to bigger tiers when their tier is full;
big cars never take a smaller slot.

## Setup

```bash
pip install -r requirements.txt
python -m ml_model.vision.download_models     # one-time, ~6.7 MB from GitHub
python app.py
```

Then use the **Camera Scan** panel on the dashboard: pick a photo (mobile
cameras use `capture="environment"`), choose Entry or Exit, and the API
returns the plate, category, measured dimensions and the allocated/freed slot.

## Calibration (required for accurate sizing)

`config.py` maps four image points of a known ground rectangle to metres:

```python
IMAGE_POINTS = [[320, 1000], [960, 1000], [760, 700], [520, 700]]  # your frame
WORLD_POINTS = [[-1.75, 6.0], [1.75, 6.0], [1.75, 10.0], [-1.75, 10.0]]  # metres
```

Stand in front of the camera, mark a rectangle on the ground whose width and
distance you know (e.g. a 3.5 m lane between 6 m and 10 m away), read its four
corner pixels off a frame, and enter them. Also set `CAM_HFOV_DEG` (horizontal
field of view) and `CAMERA_VIEW` (`"front"` for a gate camera, `"side"` for a
perpendicular view). With `CALIBRATION_ENABLED = False` the pipeline still
detects and reads plates; categories become `unknown` and any free slot is used.

## Accuracy upgrade path (still tiny)

- **Body-type classes**: fine-tune YOLOX-Nano on your own gate photos labelled
  `hatchback / sedan / suv` (3-class head). Drop the exported ONNX over
  `weights/yolox_nano.onnx` — `detector.py` detects the class count
  automatically and uses the model's classes instead of geometry.
- **Plate detection under night/glare**: swap the CV localiser for a small
  plate detector such as [fast-alpr's YOLOv9-t](https://github.com/ankandrew/fast-alpr)
  (7.8 MB), or add a `plate` class to the detector fine-tune.
- **Higher OCR accuracy**: `python -m ml_model.vision.download_models --ocr s`
  (5.02 MB instead of 3.19 MB).

## Tests

```bash
python -m pytest tests/ -q
```

20 tests cover letterbox/decode/NMS, sizing, category rules, plate decoding,
slot allocation, an end-to-end frame scan with fake constant-output ONNX
models, and the `/api/scan` entry/exit flow against a temp database — none of
them need the downloaded weights.
