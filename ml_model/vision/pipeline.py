"""End-to-end frame processing: detect -> size -> categorise -> read plate."""

import time

from . import category, config, plate as plate_mod, sizing
from .detector import VehicleDetector

_detector = None
_ocr = None


def get_detector():
    global _detector
    if _detector is None:
        _detector = VehicleDetector()
    return _detector


def get_ocr():
    global _ocr
    if _ocr is None:
        _ocr = plate_mod.PlateOCR()
    return _ocr


def process_frame(img, detector=None, ocr=None):
    """Process one BGR frame.

    Returns {"vehicles": [...], "timing_ms": {"total": ms}} where each vehicle
    has box, score, class, dims, category, category_source, plate.
    Raises VisionError when weights are missing.
    """
    t0 = time.perf_counter()
    det = detector or get_detector()

    vehicles = []
    for v in det.detect(img):
        dims = sizing.measure(v["box"], img.shape)
        model_class = v["class"] if v["class"] in config.TYPE_CLASSES else None
        cat, source = category.classify(dims, model_class=model_class)

        try:
            o = ocr or get_ocr()
            plate_info = plate_mod.read_vehicle_plate(v["box"], img, o)
        except config.VisionError:
            raise
        except Exception:  # noqa: BLE001 - plate failure must not kill the scan
            plate_info = None

        vehicles.append({
            "box": [round(b, 1) for b in v["box"]],
            "score": round(v["score"], 3),
            "class": v["class"],
            "dims": dims,
            "category": cat,
            "category_source": source,
            "plate": plate_info,
        })

    # Largest vehicle first (the one at the gate).
    vehicles.sort(key=lambda d: -((d["box"][2] - d["box"][0]) * (d["box"][3] - d["box"][1])))

    return {
        "vehicles": vehicles,
        "timing_ms": {"total": round((time.perf_counter() - t0) * 1000, 1)},
    }
