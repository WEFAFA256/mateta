#!/usr/bin/env python3
"""Regenerate server/generated/table.json from server/table.json.

Ladder rule: M_k = floor_2((1-h)/F_k) with F_k the cumulative survival of the zones
up to checkpoint k, and the per-landing hazard of a zone derived so that surviving all
`ledges` landings of that zone has probability `survival`.
"""
import json
import math
from fractions import Fraction
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "server" / "table.json"
OUT = ROOT / "server" / "generated" / "table.json"


def main() -> None:
    src = json.loads(SRC.read_text())
    h = Fraction(str(src["houseEdge"]))
    F = Fraction(1)
    zones, checkpoints = [], []
    cum = 0
    for z in src["zones"]:
        q = Fraction(str(z["survival"]))
        n = int(z["ledges"])
        F *= q
        cum += n
        mh = math.floor(100 * (1 - h) / F)          # hundredths of the multiplier
        haz = 1 - float(q) ** (1 / n)               # per-landing kill probability
        zones.append({
            "key": z["key"], "tier": z["tier"], "ledges": n, "color": z["color"],
            "hazardNano": round(haz * 10 ** 9), "survival": z["survival"],
            "F": float(F), "multHundredths": mh, "mult": mh / 100,
            "payoutEdge": float(F) * mh / 100,
        })
        checkpoints.append({
            "cp": len(checkpoints) + 1, "zone": z["key"], "atLanding": cum,
            "multHundredths": mh, "name": z["key"],
        })

    out = {"version": src["version"], "houseEdge": str(src["houseEdge"]),
           "scale": 10 ** 9, "zones": zones, "checkpoints": checkpoints}
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, indent=2) + "\n")

    worst = max(z["payoutEdge"] for z in zones)
    print(f"wrote {OUT.relative_to(ROOT)}")
    for z in zones:
        print(f"  {z['key']:<9} n={z['ledges']:<2} hazard={z['hazardNano']/1e7:5.2f}%  "
              f"F={z['F']:.4f}  M={z['mult']:.2f}x  F*M={z['payoutEdge']*100:.2f}%")
    assert worst <= 1 - float(h) + 1e-9, "ladder exceeds target RTP ceiling"
    print(f"  worst realized RTP {worst*100:.2f}%  (target {100*(1-float(h)):.2f}%)")


if __name__ == "__main__":
    main()
