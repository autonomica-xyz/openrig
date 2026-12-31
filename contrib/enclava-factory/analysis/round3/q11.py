
import sqlite3, json
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row

print("=== provider readings recent ===")
cols=[x[1] for x in c.execute("pragma table_info(provider_account_readings)")]
print(cols)
for r in c.execute("select id, provider, plan_type, observed_at, substr(limit_evidence,1,200) ev, substr(windows_json,1,300) w from provider_account_readings where observed_at >= '2026-12-30' order by observed_at"):
    print(r["observed_at"], r["provider"], r["plan_type"], r["ev"])
    print("   ", r["w"])

print("=== usage limit notes earliest ===")
for r in c.execute("""
select transition_id, ts, actor_session, qitem_id, transition_note
from queue_transitions
where ts >= '2026-12-30T18:00:00Z'
and (
 lower(coalesce(transition_note,'')) like '%usage limit%'
 or lower(coalesce(transition_note,'')) like '%provider limit%'
 or lower(coalesce(transition_note,'')) like '%provider-limit%'
 or lower(coalesce(transition_note,'')) like '%quota%'
)
order by ts
"""):
    note=(r["transition_note"] or "").replace("\n"," ")
    print("---", r["transition_id"], r["ts"], r["actor_session"], r["qitem_id"])
    print(note[:700])
    print()
