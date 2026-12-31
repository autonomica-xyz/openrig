
import sqlite3
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row
rows=c.execute("""
select transition_id, ts, state, actor_session, qitem_id, transition_note
from queue_transitions
where ts >= '2026-12-30T20:32:00Z'
and (
  lower(coalesce(transition_note,'')) like '%drift%'
  or lower(coalesce(transition_note,'')) like '%digest%'
)
order by ts
""").fetchall()
print("count", len(rows))
for r in rows:
    note=(r["transition_note"] or "").replace("\n"," ")
    low=note.lower()
    i=low.find("drift")
    if i<0: i=low.find("digest")
    print("---", r["transition_id"], r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print("   ", note[max(0,i-160):i+280])
