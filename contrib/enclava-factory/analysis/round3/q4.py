
import sqlite3, re
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row

print("=== DEPARTMENT pin note ===")
for r in c.execute("select ts, state, actor_session, qitem_id, transition_note from queue_transitions where qitem_id='qitem-example' and ts >= '2026-12-30T22:00:00Z' and ts < '2026-12-31T01:00:00Z'"):
    print(r["ts"], r["state"], r["actor_session"])
    print(r["transition_note"])
    print("====")

print("=== checksum + stop since round3 start 20:32Z ===")
rows=c.execute("""
select ts, state, actor_session, qitem_id, transition_note
from queue_transitions
where ts >= '2026-12-29T14:00:00Z'
and lower(coalesce(transition_note,'')) like '%checksum%'
and (
  lower(transition_note) like '%stop%'
  or lower(transition_note) like '%mismatch%'
  or state='blocked'
)
order by ts
""")
for r in rows:
    note=r["transition_note"] or ""
    low=note.lower()
    i=low.find("checksum")
    print("---", r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print("   ", note[max(0,i-180):i+240].replace("\n"," "))

print("=== identity lapse wording since 20:32Z Dec 30 ===")
rows=c.execute("""
select ts, state, actor_session, qitem_id, transition_note
from queue_transitions
where ts >= '2026-12-30T20:32:00Z'
and (
  lower(coalesce(transition_note,'')) like '%lapse%'
  or lower(coalesce(transition_note,'')) like '%identity-order%'
  or lower(coalesce(transition_note,'')) like '%identity order%'
  or lower(coalesce(transition_note,'')) like '%pin%'
)
order by ts
""")
for r in rows:
    note=(r["transition_note"] or "").replace("\n"," ")
    low=note.lower()
    idx=None
    for kw in ["lapse","identity-order","identity order","pin"]:
        j=low.find(kw)
        if j>=0 and (idx is None or j<idx):
            idx=j
    print("---", r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print("   ", note[max(0,(idx or 0)-140):(idx or 0)+260])
