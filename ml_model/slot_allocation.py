"""Allocate parking bays by vehicle category — plain rules, no AI.

Bay tiers are no longer hardcoded here. The caller passes the tier map that
lives in SQLite (``lot_config``), so a lot can have any number of bays with any
tier distribution. The defaults below exist only so this module stays usable
standalone (tests, notebooks) when no lot is supplied.

A smaller car may escalate to a bigger tier when its own tier is full; a big
car never goes into a smaller bay. "unknown" takes any free bay, preferring
medium. This is what cuts queue time: the camera reads the car, the rules pick
the bay instantly.
"""

from __future__ import annotations

DEFAULT_TOTAL_SLOTS = 12

DEFAULT_TIERS: dict[int, str] = {
    **{slot: "large" for slot in range(1, 5)},
    **{slot: "medium" for slot in range(5, 9)},
    **{slot: "small" for slot in range(9, 13)},
}

CATEGORY_TIER = {
    "suv": "large",
    "truck": "large",
    "bus": "large",
    "sedan": "medium",
    "hatchback": "small",
}

ESCALATION = {
    "small": ("medium", "large"),
    "medium": ("large",),
    "large": (),
}


def _tier_map(tiers: dict[int, str] | None, total_slots: int | None):
    mapping = tiers if tiers else DEFAULT_TIERS
    total = int(total_slots or (max(mapping) if mapping else DEFAULT_TOTAL_SLOTS))

    by_tier: dict[str, list[int]] = {"large": [], "medium": [], "small": []}
    for slot, tier in mapping.items():
        if 1 <= int(slot) <= total:
            by_tier.setdefault(tier, []).append(int(slot))

    for slots in by_tier.values():
        slots.sort()

    return by_tier, total


def allocate(
    category: str,
    occupied,
    *,
    tiers: dict[int, str] | None = None,
    total_slots: int | None = None,
):
    """Return a free bay for ``category``, or None when nothing fits.

    ``occupied`` is an iterable of bay numbers currently taken.
    """
    by_tier, total = _tier_map(tiers, total_slots)
    taken = {int(slot) for slot in occupied}
    free = {slot for slot in range(1, total + 1) if slot not in taken}

    if not free:
        return None

    def first_free(tier: str):
        for slot in by_tier.get(tier, []):
            if slot in free:
                return slot
        return None

    tier = CATEGORY_TIER.get(category)

    if tier is None:  # unknown category: any bay, prefer medium
        for preferred in ("medium", "large", "small"):
            hit = first_free(preferred)
            if hit is not None:
                return hit
        return min(free)

    for candidate in (tier,) + ESCALATION[tier]:
        hit = first_free(candidate)
        if hit is not None:
            return hit
    return None


def tier_for(slot: int, tiers: dict[int, str] | None = None) -> str:
    mapping = tiers if tiers else DEFAULT_TIERS
    return mapping.get(int(slot), "small")
