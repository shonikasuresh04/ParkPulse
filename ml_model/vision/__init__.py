"""ParkPulse vision: CPU-only vehicle detection, sizing, categorisation, plate reading.

Heavy imports (cv2, onnxruntime) live in the submodules so importing this
package stays cheap; import ml_model.vision.pipeline only when scanning.
"""

from .config import VisionError

__all__ = ["VisionError"]
