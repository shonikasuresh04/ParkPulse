"""Number-plate localisation (classic CV, zero model weight) + OCR reading.

Localisation: search the lower half of the vehicle box for rectangular
high-contrast regions with plate-like aspect ratio, plus one fixed fallback
crop at the plate's usual position. Reading: a lightweight CTC model
(fast-plate-ocr, MIT licence, ~3 MB ONNX) run through onnxruntime.
"""

import os

import cv2
import numpy as np

from . import config


def _parse_flat_yaml(path):
    """Parse the top-level scalar keys we need from a plate config yaml."""
    out = {}
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or ":" not in line:
                continue
            key, val = line.split(":", 1)
            out[key.strip()] = val.strip().strip("'\"")
    return out


class PlateOCR:
    """CTC plate reader: crop (BGR) -> {"text", "confidence"}."""

    def __init__(self, model_path=None, config_path=None):
        model = model_path or config.PLATE_OCR_PATH
        cfg_path = config_path or config.PLATE_OCR_CONFIG
        missing = [p for p in (model, cfg_path) if not os.path.isfile(p)]
        if missing:
            raise config.VisionError(
                "Plate OCR weights/config missing: "
                + ", ".join(missing)
                + " | Run: python -m ml_model.vision.download_models"
            )
        import onnxruntime as ort

        self.session = ort.InferenceSession(model, providers=["CPUExecutionProvider"])
        self.input_name = self.session.get_inputs()[0].name
        out_names = [o.name for o in self.session.get_outputs()]
        self.output_name = "plate" if "plate" in out_names else out_names[0]

        cfg = _parse_flat_yaml(cfg_path)
        try:
            self.slots = int(cfg["max_plate_slots"])
            self.alphabet = cfg["alphabet"]
            self.pad_char = cfg.get("pad_char", "")
            self.img_h = int(cfg["img_height"])
            self.img_w = int(cfg["img_width"])
        except (KeyError, ValueError) as exc:
            raise config.VisionError(f"Invalid plate config {cfg_path}: {exc}") from exc
        self.color_mode = cfg.get("image_color_mode", "grayscale").lower()
        if len(self.alphabet) < 2:
            raise config.VisionError(f"Invalid alphabet in {cfg_path}")

    def read(self, crop_bgr):
        """Read one plate crop. Returns {"text", "confidence"}."""
        img = cv2.resize(crop_bgr, (self.img_w, self.img_h),
                         interpolation=cv2.INTER_LINEAR)
        if self.color_mode == "rgb":
            img = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        else:
            img = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)[..., None]
        x = np.ascontiguousarray(img[None], dtype=np.uint8)  # (1, H, W, C) uint8

        out = self.session.run([self.output_name], {self.input_name: x})[0]
        logits = np.asarray(out).reshape(-1, self.slots, len(self.alphabet))[0]

        idx = logits.argmax(axis=-1)
        text = "".join(self.alphabet[i] for i in idx)
        if self.pad_char:
            text = text.rstrip(self.pad_char)

        e = np.exp(logits - logits.max(axis=-1, keepdims=True))
        probs = e / e.sum(axis=-1, keepdims=True)
        confidence = float(probs.max(axis=-1).mean())
        return {"text": text, "confidence": round(confidence, 3)}


def locate_candidates(vehicle_box, img, max_n=None):
    """Candidate plate boxes inside the vehicle box (last one = fixed fallback)."""
    max_n = max_n or config.PLATE_MAX_CANDIDATES
    ih, iw = img.shape[:2]
    x1 = max(0, int(vehicle_box[0]))
    y1 = max(0, int(vehicle_box[1]))
    x2 = min(iw, int(vehicle_box[2]))
    y2 = min(ih, int(vehicle_box[3]))
    if x2 - x1 < 24 or y2 - y1 < 24:
        return []

    bw, bh = x2 - x1, y2 - y1
    rx1 = x1 + int(config.PLATE_ROI_LEFT * bw)
    rx2 = x1 + int(config.PLATE_ROI_RIGHT * bw)
    ry1 = y1 + int(config.PLATE_ROI_TOP * bh)
    ry2 = y1 + int(config.PLATE_ROI_BOTTOM * bh)
    roi = img[ry1:ry2, rx1:rx2]
    if roi.size == 0:
        return []

    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
    gray = cv2.bilateralFilter(gray, 5, 50, 50)
    thresh = cv2.adaptiveThreshold(gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
                                   cv2.THRESH_BINARY_INV, 31, 10)
    contours, _ = cv2.findContours(thresh, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)

    roi_area = float(roi.shape[0] * roi.shape[1])
    cands = []
    for cnt in contours:
        cx, cy, cw, ch = cv2.boundingRect(cnt)
        if cw < 24 or ch < 12:
            continue
        frac = (cw * ch) / roi_area
        if frac < config.PLATE_MIN_AREA_FRAC or frac > 0.35:
            continue
        aspect = cw / float(ch)
        if not config.PLATE_MIN_ASPECT <= aspect <= config.PLATE_MAX_ASPECT:
            continue
        fill = cv2.contourArea(cnt) / (cw * ch)
        if fill < config.PLATE_MIN_FILL:
            continue
        score = frac * fill * (1.0 - min(abs(aspect - 4.0) / 4.0, 1.0))
        cands.append((score, (rx1 + cx, ry1 + cy, rx1 + cx + cw, ry1 + cy + ch)))

    cands.sort(key=lambda t: -t[0])
    boxes = [c[1] for c in cands[:max_n]]

    # Fixed fallback: centre of the usual plate zone on the vehicle.
    boxes.append((
        x1 + int(0.30 * bw), y1 + int(0.62 * bh),
        x1 + int(0.70 * bw), y1 + int(0.85 * bh),
    ))
    return boxes


def read_vehicle_plate(vehicle_box, img, ocr):
    """Try candidate crops, keep the most confident reading.

    Returns {"text", "confidence", "box"} or None when nothing clears the gate.
    """
    best = None
    for box in locate_candidates(vehicle_box, img):
        bx1, by1, bx2, by2 = box
        crop = img[by1:by2, bx1:bx2]
        if crop.size == 0:
            continue
        try:
            res = ocr.read(crop)
        except Exception:  # noqa: BLE001 - a bad crop must not kill the scan
            continue
        if not res["text"] or len(res["text"]) < config.PLATE_MIN_CHARS:
            continue
        res["box"] = [int(v) for v in box]
        if best is None or res["confidence"] > best["confidence"]:
            best = res
        if best["confidence"] >= 0.9:
            break

    if best is None or best["confidence"] < config.PLATE_MIN_CONF:
        return None
    return best
