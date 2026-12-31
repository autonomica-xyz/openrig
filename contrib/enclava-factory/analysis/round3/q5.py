
import sqlite3
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row
print("=== notes mentioning DEPARTMENT pin or guidance pin after 20:00Z Dec 30 ===")
rows=c.execute("""
select transition_id, ts, state, actor_session, qitem_id, transition_note
from queue_transitions
where ts >= '2026-12-30T20:00:00Z'
and (
  lower(coalesce(transition_note,'')) like '%department pin%'
  or lower(coalesce(transition_note,'')) like '%guidance pin%'
  or lower(coalesce(transition_note,'')) like '%checksum mismatch%'
  or lower(coalesce(transition_note,'')) like '%pin mismatch%'
  or lower(coalesce(transition_note,'')) like '%stale pin%'
  or lower(coalesce(transition_note,'')) like '%prior department%'
  or lower(coalesce(transition_note,'')) like '%culture pin%'
)
order by ts
""")
for r in rows:
    print("---", r["transition_id"], r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print(r["transition_note"])
    print()

print("=== transition id 40175 ===")
for r in c.execute("select transition_id, ts, state, actor_session, qitem_id, transition_note from queue_transitions where transition_id between 10000 and 10010"):
    print("---", r["transition_id"], r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print((r["transition_note"] or "")[:1500])
    print()
