
import sqlite3, re
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row
q = """select ts, qitem_id, state, actor_session, transition_note note
from queue_transitions
where ts >= '2026-12-29T14:00:00Z'
and (
  lower(coalesce(transition_note,'')) like '%checksum mismatch%'
  or lower(coalesce(transition_note,'')) like '%mismatch%'
  or lower(coalesce(transition_note,'')) like '%identity-order%'
  or lower(coalesce(transition_note,'')) like '%identity order%'
  or lower(coalesce(transition_note,'')) like '%order lapse%'
  or lower(coalesce(transition_note,'')) like '%identity lapse%'
  or lower(coalesce(transition_note,'')) like '%identity-first%'
)
order by ts"""
rows=list(c.execute(q))
print("count", len(rows))
for r in rows:
    note=(r["note"] or "").replace("\n"," ")
    # extract snippets around keywords
    low=note.lower()
    hits=[]
    for kw in ["checksum mismatch","mismatch","identity-order","identity order","order lapse","identity lapse","identity-first"]:
        i=low.find(kw)
        if i>=0:
            hits.append(note[max(0,i-120):i+180])
    print("---", r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    for h in hits[:3]:
        print("   ", h)
