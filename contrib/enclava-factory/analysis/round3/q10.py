
import sqlite3
c=sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
c.row_factory=sqlite3.Row

print("=== daemon_lifecycle ===")
for r in c.execute("select * from daemon_lifecycle"):
    print(dict(r))

print("=== seats_started since Dec 29 ===")
cols=[x[1] for x in c.execute("pragma table_info(seats_started)")]
print(cols)
for r in c.execute("select * from seats_started where recorded_at >= '2026-12-29' order by recorded_at"):
    print(dict(r))

print("=== seat_runtime_switches since Dec 29 ===")
for r in c.execute("select id, canonical_session, from_runtime, to_runtime, phase, reason, outcome, created_at, committed_at from seat_runtime_switches where created_at >= '2026-12-29' order by created_at"):
    print(dict(r))

print("=== created items by rig and window ===")
# destination rig
windows=[
 ("baseline","2026-12-29T14:00:00Z","2026-12-29T21:33:00Z"),
 ("round2","2026-12-30T05:23:00Z","2026-12-30T20:32:00Z"),
 ("r3_streama","2026-12-30T20:32:00Z","2026-12-31T08:05:00Z"),
 ("r3_rigb","2026-12-30T22:38:26Z","2026-12-31T08:05:00Z"),
]
for name,a,b in windows:
    print("--", name, a, b)
    for r in c.execute("""
      select case
        when destination_session like '%@rigb' then 'rigb'
        when destination_session like '%@rig-a' then 'rig-a'
        else 'other' end rig,
        count(*) n
      from queue_items
      where ts_created >= ? and ts_created < ?
      group by rig
    """, (a,b)):
        print("  created", dict(r))
    for r in c.execute("""
      select case
        when destination_session like '%@rigb' then 'rigb'
        when destination_session like '%@rig-a' then 'rig-a'
        else 'other' end rig,
        state, count(*) n
      from queue_items
      where ts_created >= ? and ts_created < ?
      group by rig, state
    """, (a,b)):
        print("  state", dict(r))
