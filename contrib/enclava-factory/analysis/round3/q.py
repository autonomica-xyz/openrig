
import sqlite3
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row

def cols(t):
    return [r[1] for r in c.execute("pragma table_info(%s)" % t)]
for t in ["seat_identity_verdicts","daemon_lifecycle","seats_started","seat_runtime_switches","watchdog_history","provider_account_readings","seat_stops_before_start","managed_block_writes"]:
    print(t, cols(t))

print("=== identity/checksum transition notes since 2026-12-29 ===")
q = """select ts, qitem_id, state, actor_session, substr(transition_note,1,500) note
from queue_transitions
where ts >= '2026-12-29'
and (
  lower(coalesce(transition_note,'')) like '%checksum%'
  or lower(coalesce(transition_note,'')) like '%identity-order%'
  or lower(coalesce(transition_note,'')) like '%identity order%'
  or lower(coalesce(transition_note,'')) like '%identity lapse%'
  or lower(coalesce(transition_note,'')) like '%lapse%'
)
order by ts"""
rows=list(c.execute(q))
print("count", len(rows))
for r in rows:
    print(r["ts"], r["state"], r["actor_session"], r["qitem_id"])
    print("   ", (r["note"] or "").replace("\n"," ")[:420])
