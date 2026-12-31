import sqlite3, json, re
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta

conn = sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
conn.row_factory = sqlite3.Row
cur = conn.cursor()

cutoff = (datetime.now(timezone.utc) - timedelta(hours=72)).strftime("%Y-%m-%dT%H:%M:%S")

# 1. Total Pi usage by seat in 72h
pu_rows = cur.execute("SELECT seat_session, entry_timestamp, COALESCE(input_tokens,0) as inp, COALESCE(output_tokens,0) as outp, COALESCE(cache_read_tokens,0) as cr, COALESCE(cache_write_tokens,0) as cw, COALESCE(cost_total,0) as cost FROM pi_usage_entries WHERE entry_timestamp >= ? ORDER BY entry_timestamp ASC", (cutoff,)).fetchall()
by_seat = defaultdict(list)
seat_tot = defaultdict(lambda: [0,0,0,0,0,0.0])
for pr in pu_rows:
    s = pr['seat_session'] or 'unknown'
    by_seat[s].append(pr)
    st = seat_tot[s]
    st[0] += 1; st[1] += pr['inp']; st[2] += pr['outp']; st[3] += pr['cr']; st[4] += pr['cw']; st[5] += pr['cost']

print("=== 72H PI USAGE BY SEAT ===")
tot_msgs = tot_in = tot_out = tot_cr = tot_cw = 0; tot_cost = 0.0
for s, st in sorted(seat_tot.items(), key=lambda kv: kv[1][0], reverse=True):
    tot_msgs += st[0]; tot_in += st[1]; tot_out += st[2]; tot_cr += st[3]; tot_cw += st[4]; tot_cost += st[5]
    print(f"  {s:34s} msgs={st[0]:5d} in={st[1]:11,d} out={st[2]:10,d} cache_r={st[3]:13,d} cost=${st[5]:.2f}")
print(f"  TOTAL                              msgs={tot_msgs:5d} in={tot_in:11,d} out={tot_out:10,d} cache_r={tot_cr:13,d} cost=${tot_cost:.2f}")

# 2. Strict STOP / administrative handback (no technical work) classification
rows = cur.execute("SELECT qitem_id, actor_session, from_state, to_state, transition_note, ts FROM queue_transitions WHERE ts >= ? ORDER BY ts ASC", (cutoff,)).fetchall()

def classify(note: str) -> str:
    t = note.lower()
    if any(k in t for k in ["whoami", "identity-first", "identity lapse", "before rig whoami", "missed identity", "identity before", "wrong seat"]):
        return "identity_lapse"
    if any(k in t for k in ["cannot index", "pipefail", "jq ", "jq:", "indentationerror", "ast.parse", "typeerror", "syntaxerror", "exit 5", "bad sort", "sort:", "traceback", "predicate", "jsondecodeerror", "observer failed", "reader failed", "self-test"]):
        return "tooling_or_reader_crash"
    if any(k in t for k in ["guard 104", "mode 664", "umask", "privacy", "permission", "0600", "guard ", "inert boundary"]):
        return "permission_or_guard"
    if any(k in t for k in ["compaction", "compact", "restore-uptake", "restore-delivery", "post-compaction", "restored note", "no current work trace"]):
        return "compaction_restore"
    if any(k in t for k in ["superseded", "stale", "conflict", "rebased", "behind main", "already merged", "obsolete", "head moved", "head changed", "drift"]):
        return "superseded_or_stale"
    if any(k in t for k in ["human", "studio", "done button", "approval", "waiting on", "owner gate", "decision", "external:"]):
        return "waiting_on_human"
    if any(k in t for k in ["stall", "timeout", "unresponsive", "no-follow-on", "idle"]):
        return "stall_or_timeout"
    return "other_admin_stop"

# Tighter regex for actual STOP / admin handback / blocked-without-work transitions
stop_re = re.compile(r"(\bSTOP\b|administrative|hand-?back|no technical work|no code|aborted|guard\s*\d+|whoami|identity-first|Cannot index|IndentationError|TypeError|SyntaxError|pipefail|restore-uptake|post-compaction|superseded|predicate|mode\s*664|umask|inert boundary|waiting on human|Studio|Done button|BLOCKED\.)", re.I)

cause_trans = Counter()
cause_qitems = defaultdict(set)
cause_rig = defaultdict(Counter)
attributed = {}

for r in rows:
    note = str(r['transition_note'] or '')
    if not stop_re.search(note):
        continue
    actor = str(r['actor_session'] or '')
    qid = r['qitem_id']
    cat = classify(note)
    cause_trans[cat] += 1
    cause_qitems[cat].add(qid)
    rig = actor.split("@")[1] if "@" in actor else "system"
    cause_rig[cat][rig] += 1
    if actor in by_seat:
        try:
            t_end = datetime.fromisoformat(str(r['ts']).replace('Z', '+00:00'))
        except Exception:
            continue
        s_start = (t_end - timedelta(minutes=10)).strftime('%Y-%m-%dT%H:%M:%S')
        s_end = t_end.strftime('%Y-%m-%dT%H:%M:%S')
        for idx, pr in enumerate(by_seat[actor]):
            pts = str(pr['entry_timestamp'])
            if s_start <= pts <= s_end:
                key = (actor, idx)
                if key not in attributed:
                    attributed[key] = (cat, pr['inp'], pr['outp'], pr['cr'], pr['cost'])

c_msgs = Counter(); c_in = Counter(); c_out = Counter(); c_cr = Counter(); c_cost = defaultdict(float)
for cat, inp, outp, cr, cost in attributed.values():
    c_msgs[cat] += 1; c_in[cat] += inp; c_out[cat] += outp; c_cr[cat] += cr; c_cost[cat] += cost

print("\n=== 72H WASTE RANKING BY CAUSE (TRANSITIONS + 10m PRE-STOP PI TOKENS) ===")
for cat, cnt in cause_trans.most_common():
    print(f"  {cat:25s} trans={cnt:4d} qitems={len(cause_qitems[cat]):3d} rigs={dict(cause_rig[cat])} | pi_msgs={c_msgs[cat]:4d} in={c_in[cat]:10,d} out={c_out[cat]:9,d} cache_r={c_cr[cat]:12,d} cost=${c_cost[cat]:.2f}")
wm = sum(c_msgs.values()); wi = sum(c_in.values()); wo = sum(c_out.values()); wcr = sum(c_cr.values()); wc = sum(c_cost.values())
print(f"  TOTAL ATTRIBUTED          pi_msgs={wm}/{tot_msgs} ({100*wm/tot_msgs:.1f}%) in={wi:,} out={wo:,} cache_r={wcr:,} cost=${wc:.2f}")

# Also check compaction_readings details
print("\n=== 72H COMPACTIONS BY NODE ===")
for r in cur.execute("SELECT node_id, COUNT(*) as n, SUM(COALESCE(tokens_before,0)) as tb, SUM(COALESCE(tokens_after,0)) as ta FROM compaction_readings WHERE observed_at >= ? GROUP BY node_id ORDER BY n DESC", (cutoff,)):
    print(" ", dict(r))
