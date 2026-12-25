"""Real-world sizing of a detected vehicle via ground-plane homography.

The homography maps 4 calibrated image points of a known ground rectangle to
metric world coordinates (X right, Y forward). From it we get:
- span_m : metric length of the vehicle's ground contact edge (width at a
           front-facing gate camera, length at a side-view camera)
- height_m: pinhole estimate of vehicle height
- depth_m : distance from the camera

All values are estimates used only for category thresholds (docs/AI_STACK.md).
"""

import cv2
import numpy as np

from . import config

_H = None
_H_computed = False


def reset_calibration():
    """Forget the cached homography (used by tests after config changes)."""
    global _H, _H_computed
    _H = None
    _H_computed = False


def _homography():
    global _H, _H_computed
    if _H_computed:
        return _H
    _H_computed = True
    _H = None
    if not config.CALIBRATION_ENABLED:
        return None
    src = np.asarray(config.IMAGE_POINTS, dtype=np.float32)
    dst = np.asarray(config.WORLD_POINTS, dtype=np.float32)
    if src.shape != (4, 2) or dst.shape != (4, 2):
        return None
    try:
        _H = cv2.getPerspectiveTransform(src, dst)
    except cv2.error:
        _H = None
    return _H


def measure(box, image_shape):
    """Return {"span_m", "height_m", "depth_m"} or None when uncalibrated."""
    H = _homography()
    if H is None:
        return None

    x1, y1, x2, y2 = box
    ih, iw = image_shape[:2]

    p1 = np.array([[[x1, y2]]], dtype=np.float32)  # bottom-left of the box
    p2 = np.array([[[x2, y2]]], dtype=np.float32)  # bottom-right of the box
    w1 = cv2.perspectiveTransform(p1, H).reshape(2)
    w2 = cv2.perspectiveTransform(p2, H).reshape(2)

    span = float(np.linalg.norm(w1 - w2))
    if not np.isfinite(span) or span <= 0.01:
        return None

    mid = (w1 + w2) / 2.0
    depth = float(np.hypot(mid[0], mid[1]))
    if depth < 0.2:
        return None

    # Pinhole height estimate: angular size of the box x depth / focal.
    f_px = (iw / 2.0) / np.tan(np.radians(config.CAM_HFOV_DEG) / 2.0)
    height = float((y2 - y1) * depth / f_px)
    if not np.isfinite(height) or height <= 0:
        return None

    return {
        "span_m": round(span, 2),
        "height_m": round(height, 2),
        "depth_m": round(depth, 2),
    }
