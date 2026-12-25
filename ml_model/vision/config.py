"""Configuration for the ParkPulse vision pipeline.

This module must stay import-light (no cv2 / onnxruntime) so the Flask app can
load even when the optional vision dependencies are not installed yet.
"""

import os

VISION_DIR = os.path.dirname(os.path.abspath(__file__))
WEIGHTS_DIR = os.path.join(VISION_DIR, "weights")

DETECTOR_PATH = os.path.join(WEIGHTS_DIR, "yolox_nano.onnx")
PLATE_OCR_PATH = os.path.join(WEIGHTS_DIR, "plate_ocr.onnx")
PLATE_OCR_CONFIG = os.path.join(WEIGHTS_DIR, "plate_ocr.yaml")

# --- detector (YOLOX-Nano, COCO weights) ---------------------------------
DET_INPUT_SIZE = 416
DET_CONF_THRE = 0.35
DET_NMS_THRE = 0.45
COCO_VEHICLE_CLASSES = ("car", "truck", "bus")
# Used only when a fine-tuned 3-class model replaces the COCO one.
TYPE_CLASSES = ("hatchback", "sedan", "suv")

# --- camera ---------------------------------------------------------------
# "front": gate camera facing the car (measures width + height)
# "side":  camera perpendicular to the car (measures length + height)
CAMERA_VIEW = "front"
CAM_HFOV_DEG = 62.0  # horizontal field of view of the camera, in degrees

# Ground-plane calibration: 4 image points of a known rectangle on the ground
# mapped to world metres (X = right, Y = forward from the camera).
# The example below assumes a 1920x1080 frame and a 3.5 m wide lane running
# from 6 m to 10 m ahead of the camera. EDIT it for your own camera
# (see docs/AI_STACK.md -> Calibration).
CALIBRATION_ENABLED = True
IMAGE_POINTS = [[320.0, 1000.0], [960.0, 1000.0], [760.0, 700.0], [520.0, 700.0]]
WORLD_POINTS = [[-1.75, 6.0], [1.75, 6.0], [1.75, 10.0], [-1.75, 10.0]]

# --- category thresholds (metres) ----------------------------------------
SUV_MIN_HEIGHT = 1.58      # front view: taller than this -> SUV
SUV_MIN_WIDTH = 1.85       # front view: wider than this -> SUV
HATCH_MAX_HEIGHT = 1.50    # front view: shorter + narrower -> hatchback
HATCH_MAX_WIDTH = 1.74
SUV_MIN_LENGTH = 4.55      # side view: long + tallish -> SUV
HATCH_MAX_LENGTH = 4.30    # side view: short -> hatchback
HATCH_SIDE_MAX_HEIGHT = 1.55
SUV_SIDE_MIN_HEIGHT = 1.52

# --- plate localisation (fractions of the vehicle box) --------------------
PLATE_ROI_TOP = 0.45
PLATE_ROI_BOTTOM = 0.95
PLATE_ROI_LEFT = 0.10
PLATE_ROI_RIGHT = 0.90
PLATE_MIN_ASPECT = 1.4
PLATE_MAX_ASPECT = 8.0
PLATE_MIN_AREA_FRAC = 0.0004
PLATE_MIN_FILL = 0.55
PLATE_MAX_CANDIDATES = 3
PLATE_MIN_CONF = 0.50      # OCR confidence gate: below this = "plate not read"
PLATE_MIN_CHARS = 4


class VisionError(Exception):
    """The vision pipeline cannot run (missing weights or dependencies)."""
