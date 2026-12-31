
import sqlite3
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row
print("=== pin drift / preclaim stop / governing document since 20:32Z Dec 30 ===")
rows=c.execute("""
select transition_id, ts, state, actor_session, qitem_id, transition_note
from queue_transitions
where ts >= '2026-12-30T20:32:00Z'
and (
  lower(coalesce(transition_note,'')) like '%preclaim stop%'
  or lower(coalesce(transition_note,'')) like '%governing document%'
  or lower(coalesce(transition_note,'')) like '%digest from before%'
  or lower(coalesce(transition_note,'')) like '%pins a %'
  or lower(coalesce(transition_note,'')) like '%pin drift%'
  or lower(coalesce(transition_note,'')) like '%guidance drift%'
  or lower(coalesce(transition_note,'')) like '%stale digest%'
  or lower(coalesce(transition_note,'')) like '%checksum drift%'
  or lower(coalesce(transition_note,'')) like '%culture.md%'
)
order by ts
""")
for r in rows:
    note=(r["transition_note"] or "").replace("\n"," ")
    print("---", r["transition_id"], r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print(note[:900])
    print()
