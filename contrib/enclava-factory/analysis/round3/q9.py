
import sqlite3
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row
ids=(39931,39942,40063,40246,40250,40507,40508,40686,40921)
q="select transition_id, ts, state, actor_session, qitem_id, transition_note from queue_transitions where transition_id in (%s) order by transition_id" % ",".join(str(i) for i in ids)
for r in c.execute(q):
    print("=======", r["transition_id"], r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print(r["transition_note"])
    print()

print("======= provider limit mentions since Dec 30 20:32Z")
for r in c.execute("""
select transition_id, ts, state, actor_session, qitem_id, transition_note
from queue_transitions
where ts >= '2026-12-30T20:32:00Z'
and (
 lower(coalesce(transition_note,'')) like '%provider-limit%'
 or lower(coalesce(transition_note,'')) like '%provider limit%'
 or lower(coalesce(transition_note,'')) like '%quota%'
 or lower(coalesce(transition_note,'')) like '%rate limit%'
 or lower(coalesce(transition_note,'')) like '%fallback%'
 or lower(coalesce(transition_note,'')) like '%frozen seat%'
)
order by ts
"""):
    note=(r["transition_note"] or "").replace("\n"," ")
    low=note.lower()
    i=min([low.find(k) for k in ["provider","quota","rate limit","fallback","frozen"] if low.find(k)>=0] or [0])
    print("---", r["transition_id"], r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print("   ", note[max(0,i-120):i+300])
