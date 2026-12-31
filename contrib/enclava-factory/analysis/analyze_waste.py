import sqlite3, json, re, os, glob
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta

conn = sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
conn.row_factory = sqlite3.Row
cur = conn.cursor()

cutoff = (datetime.now(timezone.utc) - timedelta(hours=72)).strftime("%Y-%m-%dT%H:%M:%S")
print("Cutoff UTC (72h):", cutoff)

qt_cols = [r[1] for r in cur.execute("PRAGMA table_info(queue_transitions)")]
ts_col = next((c for c in ["ts", "created_at", "timestamp", "ts_created"] if c in qt_cols), None)
note_col = next((c for c in ["transition_note", "note", "body", "reason"] if c in qt_cols), None)
to_col = next((c for c in ["to_state", "new_state", "state"] if c in qt_cols), None)
actor_col = next((c for c in ["actor_session", "actor", "session"] if c in qt_cols), None)
print("qt cols:", ts_col, note_col, to_col, actor_col)

rows = cur.execute(f"SELECT * FROM queue_transitions WHERE {ts_col} >= ? ORDER BY {ts_col} ASC", (cutoff,)).fetchall()
print(f"Total queue_transitions in 72h: {len(rows)}")

def classify(text: str) -> str:
    t = text.lower()
    if any(k in t for k in ["whoami", "identity-first", "identity lapse", "before rig whoami", "missed identity", "identity before"]):
        return "identity_lapse"
    if any(k in t for k in ["compaction", "compact", "restore-uptake", "restore-delivery", "post-compaction", "restored note"]):
        return "compaction_restore"
    if any(k in t for k in ["cannot index", "pipefail", "jq ", "jq:", "indentationerror", "ast.parse", "typeerror", "syntaxerror", "exit 5", "bad sort", "sort:", "traceback", "predicate", "display", "jsondecodeerror"]):
        return "tooling_or_reader_crash"
    if any(k in t for k in ["guard 104", "mode 664", "umask", "privacy", "permission", "0600", "guard "]):
        return "permission_or_guard"
    if any(k in t for k in ["superseded", "stale", "conflict", "rebased", "behind main", "already merged", "obsolete", "moved", "head changed"]):
        return "superseded_or_stale"
    if any(k in t for k in ["human", "studio", "done button", "approval", "waiting on", "owner gate", "decision", "external:"]):
        return "waiting_on_human"
    if any(k in t for k in ["stall", "timeout", "unresponsive", "no-follow-on", "idle"]):
        return "stall_or_timeout"
    return "other_admin_stop"

stop_re = re.compile(r"\b(STOP|administrative|handback|hand-back|no technical work|no code|aborted|guard\s*\d+|whoami|identity-first|Cannot index|IndentationError|TypeError|SyntaxError|pipefail|compaction|superseded|predicate|mode\s*664|umask)\b", re.I)

cause_trans = Counter()
cause_qitems = defaultdict(set)
cause_samples = defaultdict(list)
rig_stops = Counter()
all_qitems = set()
admin_qitems = set()
qitem_trs = defaultdict(list)
qitem_actors = defaultdict(set)

for r in rows:
    d = dict(r)
    qid = d.get("qitem_id") or d.get("qitemId")
    all_qitems.add(qid)
    qitem_trs[qid].append(d)
    actor = str(d.get(actor_col) or '')
    if actor:
        qitem_actors[qid].add(actor)
    note = str(d.get(note_col) or '')
    if stop_re.search(note):
        cat = classify(note)
        cause_trans[cat] += 1
        cause_qitems[cat].add(qid)
        admin_qitems.add(qid)
        rig = actor.split("@")[1] if "@" in actor else "system/unknown"
        rig_stops[rig] += 1
        if len(cause_samples[cat]) < 2:
            cause_samples[cat].append((qid, actor, note[:160]))

# Also inspect queue_items created/updated in 72h for handed-off / re-done counts
qi_cols = [r[1] for r in cur.execute("PRAGMA table_info(queue_items)")]
qi_ts = next((c for c in ["ts_updated", "updated_at", "ts_created", "created_at"] if c in qi_cols), None)
qrows = cur.execute(f"SELECT qitem_id, state, source_session, destination_session, closure_reason, summary FROM queue_items WHERE {qi_ts} >= ?", (cutoff,)).fetchall()
state_counts = Counter(r['state'] for r in qrows)
closure_counts = Counter(r['closure_reason'] for r in qrows if r['closure_reason'])

# Count re-claimed / re-handed-off items
multi_claim = 0
handed_off_rework = 0
for qid, trs in qitem_trs.items():
    claims = sum(1 for x in trs if str(x.get(to_col) or '') == 'in-progress')
    if claims >= 2:
        multi_claim += 1
    if any(str(x.get(to_col) or '') in ('handed-off', 'blocked') for x in trs) and qid in admin_qitems:
        handed_off_rework += 1

print(f"Distinct qitems active in 72h: {len(all_qitems)}")
print(f"Queue item states (72h updated, n={len(qrows)}): {dict(state_counts)}")
print(f"Closure reasons (72h updated): {dict(closure_counts)}")
print(f"Distinct qitems with STOP/admin-handback transitions: {len(admin_qitems)}")
print(f"Qitems claimed/resumed >=2 times: {multi_claim}")
print(f"STOP/admin qitems that ended handed-off or blocked: {handed_off_rework}")
print(f"STOP/admin transitions by rig: {dict(rig_stops)}")
print("\n--- STOP/ADMIN TRANSITIONS BY CAUSE ---")
for k, v in cause_trans.most_common():
    print(f"  {k}: {v} transitions across {len(cause_qitems[k])} distinct qitems")
    for qid, act, smp in cause_samples[k]:
        print(f"    sample [{act}] {qid}: {smp!r}")

# Pi usage entries in 72h
pu_cols = [r[1] for r in cur.execute("PRAGMA table_info(pi_usage_entries)")]
print("\npi_usage_entries cols:", pu_cols)
pu_ts = next((c for c in ["ts", "created_at", "timestamp", "recorded_at", "entry_ts"] if c in pu_cols), None)
seat_col = next((c for c in ["session_name", "seat", "session"] if c in pu_cols), None)
in_col = next((c for c in ["input_tokens", "input"] if c in pu_cols), None)
out_col = next((c for c in ["output_tokens", "output"] if c in pu_cols), None)
cr_col = next((c for c in ["cache_read_tokens", "cache_read"] if c in pu_cols), None)
cw_col = next((c for c in ["cache_write_tokens", "cache_write"] if c in pu_cols), None)
if pu_ts and seat_col and in_col and out_col:
    q = f"SELECT {seat_col} as seat, COUNT(*) as msgs, SUM(COALESCE({in_col},0)) as inp, SUM(COALESCE({out_col},0)) as outp"
    if cr_col: q += f", SUM(COALESCE({cr_col},0)) as cr"
    if cw_col: q += f", SUM(COALESCE({cw_col},0)) as cw"
    q += f" FROM pi_usage_entries WHERE {pu_ts} >= ? GROUP BY {seat_col} ORDER BY msgs DESC"
    tot_msgs = tot_in = tot_out = tot_cr = 0
    seat_stats = {}
    for r in cur.execute(q, (cutoff,)):
        d = dict(r)
        seat_stats[d['seat']] = d
        tot_msgs += d['msgs']; tot_in += d['inp']; tot_out += d['outp']; tot_cr += d.get('cr', 0)
        print(" ", d)
    print(f"TOTAL 72h Pi usage: msgs={tot_msgs}, in={tot_in:,}, out={tot_out:,}, cache_read={tot_cr:,}")
    # Estimate tokens per transition/qitem by rig and by cause using seat average tokens/msg * avg msgs/qitem
    # Better: map each STOP/admin transition timestamp +/- 15min window in pi_usage_entries for that actor_session!
    cause_msgs = Counter()
    cause_in = Counter()
    cause_out = Counter()
    cause_cr = Counter()
    # Load all pi_usage_entries in 72h into memory grouped by seat for fast window attribution
    pu_rows = cur.execute(f"SELECT {seat_col} as seat, {pu_ts} as ts, COALESCE({in_col},0) as inp, COALESCE({out_col},0) as outp, COALESCE({cr_col},0) as cr FROM pi_usage_entries WHERE {pu_ts} >= ? ORDER BY {pu_ts} ASC", (cutoff,)).fetchall()
    by_seat = defaultdict(list)
    for pr in pu_rows:
        by_seat[pr['seat']].append(pr)
    # Attribute each STOP transition's preceding 10-minute window on that seat (deduplicated by entry index)
    attributed_entries = {}
    for r in rows:
        d = dict(r)
        note = str(d.get(note_col) or '')
        actor = str(d.get(actor_col) or '')
        ts_str = str(d.get(ts_col) or '')
        if not stop_re.search(note) or actor not in by_seat:
            continue
        cat = classify(note)
        try:
            t_end = datetime.fromisoformat(ts_str.replace('Z', '+00:00'))
        except Exception:
            continue
        t_start = t_end - timedelta(minutes=10)
        s_start = t_start.strftime('%Y-%m-%dT%H:%M:%S')
        s_end = t_end.strftime('%Y-%m-%dT%H:%M:%S')
        for idx, pr in enumerate(by_seat[actor]):
            pts = str(pr['ts'])
            if s_start <= pts <= s_end:
                key = (actor, idx)
                if key not in attributed_entries:
                    attributed_entries[key] = (cat, pr['inp'], pr['outp'], pr['cr'])
    for cat, inp, outp, cr in attributed_entries.values():
        cause_msgs[cat] += 1
        cause_in[cat] += inp
        cause_out[cat] += outp
        cause_cr[cat] += cr
    print("\n--- ATTRIBUTED PI TOKENS (10m PRE-STOP WINDOW, DEDUPED) BY CAUSE ---")
    for cat in sorted(cause_msgs, key=lambda c: cause_in[c] + cause_out[c] + cause_cr[c], reverse=True):
        print(f"  {cat}: msgs={cause_msgs[cat]}, in={cause_in[cat]:,}, out={cause_out[cat]:,}, cache_read={cause_cr[cat]:,}")
    w_msgs = sum(cause_msgs.values())
    w_in = sum(cause_in.values())
    w_out = sum(cause_out.values())
    w_cr = sum(cause_cr.values())
    print(f"TOTAL ATTRIBUTED PRE-STOP PI USAGE: msgs={w_msgs}/{tot_msgs} ({(100*w_msgs/tot_msgs if tot_msgs else 0):.1f}%), in={w_in:,}, out={w_out:,}, cache_read={w_cr:,}")

# Also check compaction_readings in 72h
cr_cols = [r[1] for r in cur.execute("PRAGMA table_info(compaction_readings)")]
print("\ncompaction_readings cols:", cr_cols)
cr_ts = next((c for c in ["ts", "created_at", "timestamp", "recorded_at"] if c in cr_cols), None)
if cr_ts:
    c_cnt = cur.execute(f"SELECT COUNT(*) FROM compaction_readings WHERE {cr_ts} >= ?", (cutoff,)).fetchone()[0]
    print("compaction_readings in 72h:", c_cnt)
