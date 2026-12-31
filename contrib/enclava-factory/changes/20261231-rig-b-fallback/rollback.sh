#!/usr/bin/env python3
"""Roll back the 2026-12-31 Rig-B fallback change (maintainer).
Restores seat fallback-router.ts, models.json and settings.json from files/,
removes files that did not exist before (restored settings.json is kept as the
original), and stops/disables the two omp gateway user services.
Usage: rollback.sh [--dry-run] [--force] [--test-root DIR]
"""
import os, sys, json, hashlib, shutil, subprocess, argparse
ap = argparse.ArgumentParser()
ap.add_argument("--dry-run", action="store_true")
ap.add_argument("--force", action="store_true")
ap.add_argument("--test-root")
a = ap.parse_args()
B = os.path.dirname(os.path.abspath(__file__))
m = json.load(open(os.path.join(B, "manifest.json")))
root = os.path.abspath(a.test_root) if a.test_root else ""
def tgt(p): return root + p
def sha(p):
    with open(p, "rb") as f: return hashlib.sha256(f.read()).hexdigest()
plan = []
for e in m["files"]:
    src = B + "/files" + e.get("backup_source", e["path"])
    if sha(src) != e["before_sha256"]: sys.exit("ERROR: backup checksum mismatch: " + e["path"])
    dst = tgt(e["path"])
    if os.path.exists(dst):
        cur = sha(dst)
        if cur not in (e["before_sha256"], e.get("after_sha256")) and not a.force:
            sys.exit("ERROR: later change detected; nothing restored: " + dst + " (use --force after inspection)")
    plan.append((e, dst, src))
for p in m["created_files"]:
    dst = tgt(p)
    if os.path.exists(dst):
        plan.append(({"path": p, "created": True}, dst, None))
if a.dry_run:
    for e, dst, src in plan: print("would restore" if src else "would remove", e["path"])
    print("Dry run OK: %d actions; no changes." % len(plan)); sys.exit(0)
for e, dst, src in plan:
    if src:
        st = os.stat(src)
        shutil.copyfile(src, dst + ".rollback-tmp")
        shutil.copymode(src, dst + ".rollback-tmp")
        os.replace(dst + ".rollback-tmp", dst)
        assert sha(dst) == e["before_sha256"]
        print("Restored:", e["path"])
    else:
        os.remove(dst); print("Removed:", e["path"])
if not root:
    for svc in m["services"]:
        subprocess.run(["systemctl", "--user", "disable", "--now", svc], check=False)
        u = os.path.expanduser("~/.config/systemd/user/" + svc)
        if os.path.exists(u): os.remove(u)
        print("Stopped and removed service:", svc)
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=False)
print("Rollback complete. Running Pi seats keep the loaded router until their next relaunch;")
print("relaunch a seat with: rig seat launch <seat> --fresh --stop --reason rollback")
