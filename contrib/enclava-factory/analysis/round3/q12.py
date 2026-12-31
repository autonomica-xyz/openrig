
import sqlite3, re
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row
rows=c.execute("""
select transition_id, ts, state, actor_session, qitem_id, transition_note
from queue_transitions
where ts >= '2026-12-29T14:00:00Z' and ts < '2026-12-31T08:20:00Z'
order by ts
""").fetchall()
pat=re.compile(r"identity[- ]order (?:lapse|stop|failure|incident)|identity[- ]first miss|missed identity|identity lapse|identity-order", re.I)
for r in rows:
    note=r["transition_note"] or ""
    if not pat.search(note):
        continue
    low=note.lower()
    if "stop" not in low and r["state"]!="blocked":
        continue
    m=pat.search(note)
    i=m.start()
    sn=note[max(0,i-100):i+180].replace("\n"," ")
    print(r["transition_id"], r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print("  ", sn)
