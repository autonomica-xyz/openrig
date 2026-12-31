import sqlite3, json, re, glob, os
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta

now_utc = datetime.now(timezone.utc)
cutoff_dt = now_utc - timedelta(hours=72)
cutoff_ep = cutoff_dt.timestamp()
cutoff_iso = cutoff_dt.strftime("%Y-%m-%dT%H:%M:%S")

# 1. Parse Pi session JSONLs in /home/factory-user/.openrig/state/pi/*/sessions/*.jsonl (mtime >= cutoff)
by_seat = defaultdict(list)
seat_tot = defaultdict(lambda: [0,0,0,0,0,0.0])
for path in glob.glob('/home/factory-user/.openrig/state/pi/*/sessions/*.jsonl'):
    try:
        if os.path.getmtime(path) < cutoff_ep - 3600:
            continue
    except OSError:
        continue
    seat = path.split('/state/pi/')[1].split('/')[0]
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as fh:
            for line in fh:
                if '"usage"' not in line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                ts = obj.get('timestamp') or (obj.get('message') or {}).get('timestamp')
                if ts is None:
                    continue
                try:
                    ep = (ts / 1000.0 if ts > 1e12 else float(ts)) if isinstance(ts, (int, float)) else datetime.fromisoformat(str(ts).replace('Z', '+00:00')).timestamp()
                except Exception:
                    continue
                if ep < cutoff_ep:
                    continue
                msg = obj.get('message') if isinstance(obj.get('message'), dict) else obj
                u = msg.get('usage') or obj.get('usage')
                if not isinstance(u, dict):
                    continue
                inp = int(u.get('input') or u.get('input_tokens') or 0)
                outp = int(u.get('output') or u.get('output_tokens') or 0)
                cr = int(u.get('cacheRead') or u.get('cache_read_input_tokens') or 0)
                cw = int(u.get('cacheWrite') or u.get('cache_creation_input_tokens') or 0)
                cost_obj = u.get('cost')
                cost = float(cost_obj.get('total', 0.0)) if isinstance(cost_obj, dict) else float(cost_obj or 0.0)
                if inp == 0 and outp == 0 and cr == 0:
                    continue
                by_seat[seat].append((ep, inp, outp, cr, cw, cost))
                st = seat_tot[seat]
                st[0] += 1; st[1] += inp; st[2] += outp; st[3] += cr; st[4] += cw; st[5] += cost
    except Exception:
        pass

# Also scan Claude project logs for orchestration-lead@rigb and orchestration-lead@rig-a
for path in glob.glob('/home/factory-user/.claude/projects/*/*.jsonl'):
    try:
        if os.path.getmtime(path) < cutoff_ep - 3600:
            continue
    except OSError:
        continue
    proj = os.path.basename(os.path.dirname(path))
    if 'rigb' in proj:
        seat = 'orchestration-lead@rigb'
    elif 'rig-a' in proj:
        seat = 'orchestration-lead@rig-a'
    else:
        continue
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as fh:
            for line in fh:
                if '"usage"' not in line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                ts = obj.get('timestamp')
                if not ts:
                    continue
                try:
                    ep = datetime.fromisoformat(str(ts).replace('Z', '+00:00')).timestamp()
                except Exception:
                    continue
                if ep < cutoff_ep:
                    continue
                msg = obj.get('message') if isinstance(obj.get('message'), dict) else {}
                u = msg.get('usage')
                if not isinstance(u, dict):
                    continue
                inp = int(u.get('input_tokens') or 0)
                outp = int(u.get('output_tokens') or 0)
                cr = int(u.get('cache_read_input_tokens') or 0)
                cw = int(u.get('cache_creation_input_tokens') or 0)
                if inp == 0 and outp == 0 and cr == 0:
                    continue
                by_seat[seat].append((ep, inp, outp, cr, cw, 0.0))
                st = seat_tot[seat]
                st[0] += 1; st[1] += inp; st[2] += outp; st[3] += cr; st[4] += cw
    except Exception:
        pass

print("=== 72H SEAT TOKEN USAGE (PI + CLAUDE LEADS) ===")
tot_msgs = tot_in = tot_out = tot_cr = tot_cw = 0; tot_cost = 0.0
for s, st in sorted(seat_tot.items(), key=lambda kv: kv[1][0], reverse=True):
    tot_msgs += st[0]; tot_in += st[1]; tot_out += st[2]; tot_cr += st[3]; tot_cw += st[4]; tot_cost += st[5]
    print(f"  {s:34s} msgs={st[0]:5d} in={st[1]:11,d} out={st[2]:10,d} cache_r={st[3]:13,d} cache_w={st[4]:11,d}")
print(f"  TOTAL                              msgs={tot_msgs:5d} in={tot_in:11,d} out={tot_out:10,d} cache_r={tot_cr:13,d} cache_w={tot_cw:11,d}")

# 2. Queue transitions 72h
conn = sqlite3.connect("file:/home/factory-user/.openrig/openrig.sqlite?mode=ro", uri=True)
conn.row_factory = sqlite3.Row
cur = conn.cursor()
qt_rows = cur.execute("SELECT qitem_id, actor_session, state, transition_note, ts FROM queue_transitions WHERE ts >= ? ORDER BY ts ASC", (cutoff_iso,)).fetchall()

stop_re = re.compile(r"(\bSTOP\b|administrative hand-?back|administrative stop|no technical work|no code|cannot index|indentationerror|ast\.parse|typeerror|syntaxerror|pipefail|bad sort|identity-first|before rig whoami|missed identity|guard\s+\d+|mode\s+664|umask|inert boundary|restore-uptake|post-compaction|compaction|superseded|stale head|head moved|waiting on human|owner gate|Studio|Done button|BLOCKED\.)", re.I)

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
        t_end = datetime.fromisoformat(str(r['ts']).replace('Z', '+00:00')).timestamp()
        t_start = t_end - 600.0
        for idx, (ep, inp, outp, cr, cw, cost) in enumerate(by_seat[actor]):
            if t_start <= ep <= t_end:
                key = (actor, idx)
                if key not in attributed:
                    attributed[key] = (cat, inp, outp, cr, cw, cost)

c_msgs = Counter(); c_in = Counter(); c_out = Counter(); c_cr = Counter(); c_cw = Counter()
for cat, inp, outp, cr, cw, cost in attributed.values():
    c_msgs[cat] += 1; c_in[cat] += inp; c_out[cat] += outp; c_cr[cat] += cr; c_cw[cat] += cw

multi_claim = sum(1 for v in qitem_claims.values() if v >= 2)
print(f"\n72h active qitems: {len(set(r['qitem_id'] for r in qt_rows))} | STOP/admin qitems: {len(admin_qitems)} | re-claimed (>=2x): {multi_claim}")
print("=== 72H WASTE RANKING BY CAUSE (10m PRE-STOP WINDOW, DEDUPED) ===")
ranked = sorted(cause_trans.keys(), key=lambda c: (c_in[c] + c_out[c] + c_cr[c] + c_cw[c], cause_trans[c]), reverse=True)
for i, cat in enumerate(ranked, 1):
    tot_tok = c_in[cat] + c_out[cat] + c_cr[cat] + c_cw[cat]
    print(f"  #{i} {cat:24s} trans={cause_trans[cat]:4d} qitems={len(cause_qitems[cat]):3d} rigs={dict(cause_rig[cat])} | msgs={c_msgs[cat]:4d} in={c_in[cat]:10,d} out={c_out[cat]:9,d} cache_r={c_cr[cat]:13,d} tot_tok={tot_tok:13,d}")
wm = sum(c_msgs.values()); wi = sum(c_in.values()); wo = sum(c_out.values()); wcr = sum(c_cr.values()); wcw = sum(c_cw.values())
print(f"  TOTAL ATTRIBUTED            msgs={wm}/{tot_msgs} ({(100*wm/tot_msgs if tot_msgs else 0):.1f}%) in={wi:,} out={wo:,} cache_r={wcr:,} tot_tok={wi+wo+wcr+wcw:,}")
