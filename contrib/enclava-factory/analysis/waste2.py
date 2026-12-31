import sqlite3, json, re
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta

conn = sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
conn.row_factory = sqlite3.Row
cur = conn.cursor()

print("Sample pi_usage_entries row:", dict(cur.execute("SELECT seat_session, entry_timestamp, recorded_at, input_tokens, output_tokens, cache_read_tokens, cost_total FROM pi_usage_entries ORDER BY id DESC LIMIT 1").fetchone()))
print("Sample queue_transitions row:", dict(cur.execute("SELECT * FROM queue_transitions ORDER BY id DESC LIMIT 1").fetchone()))

now_utc = datetime.now(timezone.utc)
cutoff_dt = now_utc - timedelta(hours=72)
cutoff_iso = cutoff_dt.strftime("%Y-%m-%dT%H:%M:%S")
cutoff_ms = int(cutoff_dt.timestamp() * 1000)

# Determine whether entry_timestamp is ISO string or int ms
sample_ts = cur.execute("SELECT entry_timestamp FROM pi_usage_entries ORDER BY id DESC LIMIT 1").fetchone()[0]
is_int = isinstance(sample_ts, (int, float))
pu_cutoff = cutoff_ms if is_int else cutoff_iso
pu_rows = cur.execute("SELECT seat_session, entry_timestamp, COALESCE(input_tokens,0) as inp, COALESCE(output_tokens,0) as outp, COALESCE(cache_read_tokens,0) as cr, COALESCE(cache_write_tokens,0) as cw, COALESCE(cost_total,0) as cost FROM pi_usage_entries WHERE entry_timestamp >= ? ORDER BY entry_timestamp ASC", (pu_cutoff,)).fetchall()

def to_epoch(v):
    if isinstance(v, (int, float)):
        return v / 1000.0 if v > 1e12 else float(v)
    return datetime.fromisoformat(str(v).replace('Z', '+00:00')).timestamp()

by_seat = defaultdict(list)
seat_tot = defaultdict(lambda: [0,0,0,0,0,0.0])
for pr in pu_rows:
    s = pr['seat_session'] or 'unknown'
    ep = to_epoch(pr['entry_timestamp'])
    by_seat[s].append((ep, pr['inp'], pr['outp'], pr['cr'], pr['cw'], pr['cost']))
    st = seat_tot[s]
    st[0] += 1; st[1] += pr['inp']; st[2] += pr['outp']; st[3] += pr['cr']; st[4] += pr['cw']; st[5] += pr['cost']

print("\n=== 72H PI USAGE BY SEAT ===")
tot_msgs = tot_in = tot_out = tot_cr = tot_cw = 0; tot_cost = 0.0
for s, st in sorted(seat_tot.items(), key=lambda kv: kv[1][0], reverse=True):
    tot_msgs += st[0]; tot_in += st[1]; tot_out += st[2]; tot_cr += st[3]; tot_cw += st[4]; tot_cost += st[5]
    print(f"  {s:34s} msgs={st[0]:5d} in={st[1]:11,d} out={st[2]:10,d} cache_r={st[3]:13,d} cost=${st[5]:.2f}")
print(f"  TOTAL                              msgs={tot_msgs:5d} in={tot_in:11,d} out={tot_out:10,d} cache_r={tot_cr:13,d} cost=${tot_cost:.2f}")

# Tight classification of actual STOP / administrative handbacks without technical work
qt_rows = cur.execute("SELECT id, qitem_id, actor_session, state, transition_note, ts FROM queue_transitions WHERE ts >= ? ORDER BY ts ASC", (cutoff_iso,)).fetchall()

# Only count transitions that are genuine STOPs / admin handbacks / blocked-without-work / failure notes
stop_re = re.compile(r"(\bSTOP\b|administrative hand-?back|administrative stop|no technical work|no code changed|cannot index|indentationerror|ast\.parse|typeerror|syntaxerror|pipefail|bad sort|identity-first|before rig whoami|missed identity|guard\s+\d+|mode\s+664|umask|inert boundary|restore-uptake|post-compaction|compaction.*stop|superseded|stale head|head moved|waiting on human|owner gate|Studio.*Done|BLOCKED\.)", re.I)

def classify(note: str) -> str:
    t = note.lower()
    if any(k in t for k in ["whoami", "identity-first", "identity lapse", "before rig whoami", "missed identity", "identity before"]):
        return "identity_lapse"
    if any(k in t for k in ["cannot index", "pipefail", "jq ", "jq:", "indentationerror", "ast.parse", "typeerror", "syntaxerror", "exit 5", "bad sort", "sort:", "traceback", "predicate", "jsondecodeerror", "facts.py", "observe.py", "self-test", "output handling exception"]):
        return "tooling_or_reader_crash"
    if any(k in t for k in ["guard 104", "mode 664", "umask", "privacy", "permission", "0600", "guard ", "inert boundary"]):
        return "permission_or_guard"
    if any(k in t for k in ["compaction", "compact", "restore-uptake", "restore-delivery", "post-compaction", "restored note", "no current work trace"]):
        return "compaction_restore"
    if any(k in t for k in ["superseded", "stale", "conflict", "rebased", "behind main", "already merged", "obsolete", "head moved", "head changed"]):
        return "superseded_or_stale"
    if any(k in t for k in ["human", "studio", "done button", "approval", "waiting on", "owner gate", "decision"]):
        return "waiting_on_human"
    return "other_admin_stop"

cause_trans = Counter()
cause_qitems = defaultdict(set)
cause_rig = defaultdict(Counter)
attributed = {}
admin_qitems = set()
qitem_claims = Counter()

for r in qt_rows:
    if r['state'] == 'in-progress':
        qitem_claims[r['qitem_id']] += 1
    note = str(r['transition_note'] or '')
    if not stop_re.search(note):
        continue
    actor = str(r['actor_session'] or '')
    qid = r['qitem_id']
    cat = classify(note)
    cause_trans[cat] += 1
    cause_qitems[cat].add(qid)
    admin_qitems.add(qid)
    rig = actor.split("@")[1] if "@" in actor else "system"
    cause_rig[cat][rig] += 1
    if actor in by_seat:
        t_end = to_epoch(r['ts'])
        t_start = t_end - 600.0
        for idx, (ep, inp, outp, cr, cw, cost) in enumerate(by_seat[actor]):
            if t_start <= ep <= t_end:
                key = (actor, idx)
                if key not in attributed:
                    attributed[key] = (cat, inp, outp, cr, cw, cost)

c_msgs = Counter(); c_in = Counter(); c_out = Counter(); c_cr = Counter(); c_cost = defaultdict(float)
for cat, inp, outp, cr, cw, cost in attributed.values():
    c_msgs[cat] += 1; c_in[cat] += inp; c_out[cat] += outp; c_cr[cat] += cr; c_cost[cat] += cost

multi_claim = sum(1 for v in qitem_claims.values() if v >= 2)
print(f"\n72h distinct qitems with STOP/admin-handback: {len(admin_qitems)} | re-claimed (>=2x): {multi_claim}")
print("=== 72H WASTE RANKING BY CAUSE (10m PRE-STOP PI WINDOW, DEDUPED) ===")
ranked = sorted(cause_trans.keys(), key=lambda c: (c_msgs[c], cause_trans[c]), reverse=True)
for cat in ranked:
    tot_tok = c_in[cat] + c_out[cat] + c_cr[cat]
    print(f"  {cat:25s} trans={cause_trans[cat]:4d} qitems={len(cause_qitems[cat]):3d} rigs={dict(cause_rig[cat])} | pi_msgs={c_msgs[cat]:4d} in={c_in[cat]:10,d} out={c_out[cat]:9,d} cache_r={c_cr[cat]:12,d} tot_tok={tot_tok:13,d} cost=${c_cost[cat]:.2f}")
wm = sum(c_msgs.values()); wi = sum(c_in.values()); wo = sum(c_out.values()); wcr = sum(c_cr.values()); wc = sum(c_cost.values())
print(f"  TOTAL ATTRIBUTED          pi_msgs={wm}/{tot_msgs} ({(100*wm/tot_msgs if tot_msgs else 0):.1f}%) in={wi:,} out={wo:,} cache_r={wcr:,} cost=${wc:.2f}")
