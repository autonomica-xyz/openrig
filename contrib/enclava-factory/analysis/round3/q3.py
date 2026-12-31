
import sqlite3, re
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row
rows=list(c.execute("""
select ts, qitem_id, state, actor_session, transition_note note
from queue_transitions
where ts >= '2026-12-29T14:00:00Z'
order by ts
"""))
print("transitions", len(rows))
pat = re.compile(r"identity[- ]order|identity[- ]first|identity lapse|checksum mismatch|checksums? mismatch|guidance checksum|pin(?:ned)? checksum", re.I)
stop = re.compile(r"\bSTOP(?:PED)?\b|administrative hand-?back|blocked", re.I)
n=0
for r in rows:
    note=r["note"] or ""
    if not pat.search(note):
        continue
    if not (stop.search(note) or r["state"] in ("blocked",)):
        continue
    n+=1
    # snippet
    m=pat.search(note)
    i=m.start()
    sn=note[max(0,i-160):i+220].replace("\n"," ")
    print("---", r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print("   ", sn)
print("matched", n)
