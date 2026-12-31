#!/usr/bin/env bash
set -euo pipefail
umask 077

BACKUP_DIR="/home/factory-user/factory-backups/20261230-round2"
if [ -e "$BACKUP_DIR" ]; then
  echo "ERROR: $BACKUP_DIR already exists!" >&2
  exit 1
fi
mkdir -p "$BACKUP_DIR/files"
chmod 700 /home/factory-user/factory-backups "$BACKUP_DIR" "$BACKUP_DIR/files"

TARGETS=(
  "/opt/example-factory/library/department/tools/factory_prep.py"
  "/opt/example-factory/library/department/tools/test_factory_prep.py"
  "/opt/example-factory/library/department/DEPARTMENT.md"
  "/opt/example-factory/library/department/agents/builder/guidance/role.md"
  "/opt/example-factory/library/department/agents/reviewer/guidance/role.md"
  "/opt/example-factory/library/department/agents/qa/guidance/role.md"
  "/opt/example-factory/library/department/agents/team-lead/guidance/role.md"
  "/opt/example-factory/library/department/rigs/rigb/CULTURE.md"
  "/opt/example-factory/library/department/rigs/rigb/README.md"
  "/opt/example-factory/library/department/rigs/rigb/lead/CLAUDE.md"
  "/opt/example-factory/library/department/rigs/rig-a/CULTURE.md"
  "/opt/example-factory/library/department/rigs/rig-a/CLAUDE.md"
  "/home/factory-user/.openrig/state/pi/development-builder@rigb/agent/AGENTS.md"
  "/home/factory-user/.openrig/state/pi/quality-qa@rigb/agent/AGENTS.md"
  "/home/factory-user/.openrig/state/pi/review-reviewer@rigb/agent/AGENTS.md"
  "/home/factory-user/.openrig/state/pi/development-builder@rig-a/agent/AGENTS.md"
  "/home/factory-user/.openrig/state/pi/infrastructure-builder@rig-a/agent/AGENTS.md"
  "/home/factory-user/.openrig/state/pi/quality-qa@rig-a/agent/AGENTS.md"
  "/home/factory-user/.openrig/state/pi/review-reviewer@rig-a/agent/AGENTS.md"
)

: > "$BACKUP_DIR/manifest-before.txt"
: > "$BACKUP_DIR/sha256-before.txt"
for f in "${TARGETS[@]}"; do
  cp -a --parents "$f" "$BACKUP_DIR/files/"
  sha256sum "$f" >> "$BACKUP_DIR/sha256-before.txt"
  stat -c "%a %U:%G %Y %s %n" "$f" >> "$BACKUP_DIR/manifest-before.txt"
done

{
  echo "=== TIMESTAMP ==="
  date -Is
  echo "=== DISK ==="
  df -h / /srv /home
  echo "=== DAEMON & HERMES PIDS ==="
  ps -eo pid,ppid,lstart,comm,args | grep -E "openrig/cli/daemon/dist/index.js|hermes_cli.main|pi-runner.js" | grep -v grep | cut -c1-180 || true
  echo "=== TMUX ==="
  tmux ls 2>&1 || true
  echo "=== NOTE ON SQLITE BACKUP ==="
  echo "Round 2 makes zero DB writes; disk is 81% (52G free). Round 1 SQLite snapshot remains at /home/factory-user/factory-backups/20261229-pre-improvements/openrig.sqlite.bak."
} > "$BACKUP_DIR/state-before.txt"
chmod 600 "$BACKUP_DIR/manifest-before.txt" "$BACKUP_DIR/sha256-before.txt" "$BACKUP_DIR/state-before.txt"

echo "=== ROUND 2 BACKUP COMPLETE ==="
ls -lh "$BACKUP_DIR"
wc -l "$BACKUP_DIR/sha256-before.txt"
