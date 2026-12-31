#!/bin/bash
set -euo pipefail
M=/home/factory-user/factory-backups/measure_factory.py
run() {
  python3 -B "$M" --json --top 1 --window "$1" "$2"
}
# emit compact hourly
python3 - <<'PY'
import json, subprocess
windows = []
# baseline hours
for h in range(15, 22):
    start=f"2026-12-29 {h:02d}:00"
    end=f"2026-12-29 {h+1:02d}:00" if h<22 else "2026-12-29 22:33"
    windows.append(("baseline", start, end if h<22 else "2026-12-29 22:33"))
windows.append(("baseline","2026-12-29 22:00","2026-12-29 22:33"))
# round 2
windows.append(("round2","2026-12-30 06:23","2026-12-30 07:00"))
for h in range(7, 21):
    windows.append(("round2", f"2026-12-30 {h:02d}:00", f"2026-12-30 {h+1:02d}:00"))
windows.append(("round2","2026-12-30 21:00","2026-12-30 21:32"))
# round 3 hourly
windows.append(("r3","2026-12-30 21:32","2026-12-30 22:00"))
for day, hours in [("2026-12-30", range(22,24)), ("2026-12-31", range(0,9))]:
    for h in hours:
        end_h=h+1
        if day=="2026-12-31" and h==8:
            windows.append(("r3", f"{day} {h:02d}:00", "now"))
        elif end_h==24:
            windows.append(("r3", f"{day} {h:02d}:00", "2026-12-31 00:00"))
        else:
            windows.append(("r3", f"{day} {h:02d}:00", f"{day} {end_h:02d}:00"))

for label,s,e in windows:
    out=subprocess.check_output(["python3","-B","/home/factory-user/factory-backups/measure_factory.py","--json","--top","1","--window",s,e], text=True)
    d=json.loads(out)
    w=d["windows"][0]
    parts=[]
    for rig in ("rigb","rig-a","total"):
        m=w["rigs"][rig]
        parts.append(f"{rig}:closed={m['closed_items']},iph={m['items_per_hour']},stops={m['stops']},stall={m['stall_recoveries']}")
    print(label, w["start"], "->", w["end"], "h", w["hours"], " | ".join(parts), "wakes", w.get("failed_wakes_to_coordinator"))
PY
