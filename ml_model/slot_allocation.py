"""Allocate parking slots by vehicle category - plain rules, no AI.

Slots are grouped in size tiers:
    large  = 1..4   (SUV, truck, bus)
    medium = 5..8   (sedan)
    small  = 9..12  (hatchback)

A smaller car may escalate to a bigger tier when its own tier is full; a big
car never goes into a smaller slot. "unknown" takes any free slot, preferring
medium. This is what cuts queue time: the camera reads the car, the rules pick
the slot instantly.
"""

TOTAL_SLOTS = 12

SLOT_TIERS = {
    "large": frozenset(range(1, 5)),
    "medium": frozenset(range(5, 9)),
    "small": frozenset(range(9, 13)),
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


def allocate(category, occupied):
    """Return a free slot number for `category`, or None.

    `occupied` is an iterable of slot numbers currently taken.
    """
    occupied = set(occupied)
    free = [s for s in range(1, TOTAL_SLOTS + 1) if s not in occupied]
    if not free:
        return None

    tier = CATEGORY_TIER.get(category)
    if tier is None:  # unknown category: any slot, prefer medium
        for pref in ("medium", "large", "small"):
            hit = [s for s in free if s in SLOT_TIERS[pref]]
            if hit:
                return hit[0]
        return free[0]

    for t in (tier,) + ESCALATION[tier]:
        hit = [s for s in free if s in SLOT_TIERS[t]]
        if hit:
            return hit[0]
    return None
