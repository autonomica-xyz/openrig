#!/usr/bin/env python3
"""Shared preparation, coordination-reader, and private-artifact hygiene helper for Enclava factory seats.

Replaces ad-hoc per-run inline Python scripts for:
  1. Deterministic private-artifact permissions (0700 dirs, 0600 files) regardless of login umask.
  2. OpenRig queue/custody snapshots and structured custody assertions.
  3. GitHub API paginated JSON-stream parsing (gh api --paginate --jq 'map(...)').
  4. Explicit named predicate evaluation (preventing inverted-boolean / silent-reject self-test bugs).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import subprocess
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

DEFAULT_GH_CONFIG_DIR = "/opt/example-factory/gh-config"


class FactoryPrepError(RuntimeError):
    """Base error for factory_prep operations."""


class PermissionHygieneError(FactoryPrepError):
    """Raised when private artifact files or directories have group/other permission bits set."""


class CustodyError(FactoryPrepError):
    """Raised when an OpenRig queue item does not match expected custody invariants."""


class PredicateFailureError(FactoryPrepError):
    """Raised when one or more named predicates fail."""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def enforce_private_umask() -> int:
    """Set process umask to 0o077 and return the previous umask."""
    return os.umask(0o077)


def fingerprint(value: Any) -> str:
    """Return a deterministic SHA-256 hex digest of canonical JSON."""
    payload = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def ensure_private_dir(path: str | Path) -> Path:
    """Create directory (and missing parents) and ensure the target directory has mode 0o700."""
    p = Path(path)
    old_umask = os.umask(0o077)
    try:
        p.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(p, 0o700)
    finally:
        os.umask(old_umask)
    return p


def _open_private_fd(path: Path, *, exclusive: bool) -> int:
    flags = os.O_WRONLY | os.O_CREAT | (os.O_EXCL if exclusive else os.O_TRUNC)
    old_umask = os.umask(0o077)
    try:
        fd = os.open(str(path), flags, 0o600)
    finally:
        os.umask(old_umask)
    os.fchmod(fd, 0o600)
    return fd


def write_private_bytes(path: str | Path, data: bytes, *, exclusive: bool = True) -> Path:
    """Atomically create/write a private file with mode 0o600 regardless of process umask."""
    p = Path(path)
    fd = _open_private_fd(p, exclusive=exclusive)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    return p


def write_private_text(path: str | Path, text: str, *, exclusive: bool = True) -> Path:
    """Atomically create/write a UTF-8 private file with mode 0o600 regardless of process umask."""
    return write_private_bytes(path, text.encode("utf-8"), exclusive=exclusive)


def write_private_json(path: str | Path, value: Any, *, exclusive: bool = True) -> Path:
    """Atomically create/write canonical indented JSON with mode 0o600 regardless of process umask."""
    text = json.dumps(value, indent=2, ensure_ascii=False, sort_keys=True) + "\n"
    return write_private_text(path, text, exclusive=exclusive)


def check_private_tree(root: str | Path, *, fix: bool = False) -> list[dict[str, Any]]:
    """Inspect a private artifact tree for group/other permission bits.

    If fix=True, tightens violating dirs to 0o700 and violating files to 0o600.
    Returns the list of violations found (before fixing).
    """
    base = Path(root)
    if not base.exists():
        raise FileNotFoundError(f"Path does not exist: {base}")

    violations: list[dict[str, Any]] = []

    def inspect_entry(entry: Path) -> None:
        st = entry.lstat()
        if stat.S_ISLNK(st.st_mode):
            return
        mode = stat.S_IMODE(st.st_mode)
        is_dir = stat.S_ISDIR(st.st_mode)
        if mode & 0o077:
            target_mode = 0o700 if is_dir else 0o600
            violations.append(
                {
                    "path": str(entry),
                    "kind": "dir" if is_dir else "file",
                    "mode": oct(mode),
                    "expected_max": oct(target_mode),
                    "fixed": bool(fix),
                }
            )
            if fix:
                os.chmod(entry, target_mode)

    inspect_entry(base)
    if base.is_dir():
        for dirpath, dirnames, filenames in os.walk(base):
            dp = Path(dirpath)
            for d in sorted(dirnames):
                inspect_entry(dp / d)
            for f in sorted(filenames):
                inspect_entry(dp / f)
    return violations


def assert_private_tree(root: str | Path) -> None:
    """Raise PermissionHygieneError if any entry under root has group/other permission bits."""
    violations = check_private_tree(root, fix=False)
    if violations:
        summary = '; '.join(f"{v['path']} ({v['mode']})" for v in violations[:10])
        extra = f" (+{len(violations) - 10} more)" if len(violations) > 10 else ""
        raise PermissionHygieneError(f"Private artifact permission violations: {summary}{extra}")


def parse_json_stream(raw_text: str) -> tuple[list[Any], list[int]]:
    """Parse concatenated JSON arrays from gh api --paginate --jq map(...).

    Returns (all_rows, page_sizes).
    """
    decoder = json.JSONDecoder()
    idx = 0
    n = len(raw_text)
    all_rows: list[Any] = []
    page_sizes: list[int] = []

    while idx < n:
        while idx < n and raw_text[idx].isspace():
            idx += 1
        if idx >= n:
            break
        obj, end = decoder.raw_decode(raw_text, idx)
        if not isinstance(obj, list):
            raise FactoryPrepError(f"Expected JSON array page at offset {idx}, got {type(obj).__name__}")
        page_sizes.append(len(obj))
        all_rows.extend(obj)
        idx = end

    return all_rows, page_sizes


def run_cmd_with_receipt(
    cmd: Sequence[str],
    *,
    receipt_dir: Path | None = None,
    receipt_name: str | None = None,
    env_overrides: dict[str, str] | None = None,
) -> str:
    """Run a subprocess and optionally persist private 0600 stdout + command receipts."""
    env = os.environ.copy()
    if env_overrides:
        env.update(env_overrides)
    proc = subprocess.run(list(cmd), capture_output=True, text=True, env=env)
    if receipt_dir is not None and receipt_name is not None:
        ensure_private_dir(receipt_dir)
        write_private_text(receipt_dir / receipt_name, proc.stdout, exclusive=False)
        write_private_json(
            receipt_dir / f"{receipt_name}.cmd.json",
            {
                "timestamp": utc_now_iso(),
                "returncode": proc.returncode,
                "cmd": list(cmd),
                "stderr": proc.stderr,
            },
            exclusive=False,
        )
    if proc.returncode != 0:
        raise FactoryPrepError(f"Command failed (exit {proc.returncode}): {' '.join(cmd)}\nstderr: {proc.stderr.strip()}")
    return proc.stdout


def read_queue_item(qitem_id: str, *, receipt_dir: Path | None = None, prefix: str = "order") -> dict[str, Any]:
    out = run_cmd_with_receipt(
        ["rig", "queue", "show", qitem_id, "--full", "--json"],
        receipt_dir=receipt_dir,
        receipt_name=f"{prefix}.json" if receipt_dir else None,
    )
    return json.loads(out)


def read_queue_transitions(
    qitem_id: str, *, receipt_dir: Path | None = None, prefix: str = "transitions"
) -> list[dict[str, Any]]:
    out = run_cmd_with_receipt(
        ["rig", "queue", "transitions", qitem_id, "--json"],
        receipt_dir=receipt_dir,
        receipt_name=f"{prefix}.json" if receipt_dir else None,
    )
    data = json.loads(out)
    if isinstance(data, dict) and "transitions" in data:
        return list(data["transitions"])
    if not isinstance(data, list):
        raise FactoryPrepError(f"Unexpected transitions payload type: {type(data).__name__}")
    return data


def read_owned_queue(*, receipt_dir: Path | None = None, prefix: str = "owned") -> list[dict[str, Any]]:
    out = run_cmd_with_receipt(
        ["rig", "queue", "list", "--owned", "--json"],
        receipt_dir=receipt_dir,
        receipt_name=f"{prefix}.json" if receipt_dir else None,
    )
    data = json.loads(out)
    if isinstance(data, dict) and "items" in data:
        return list(data["items"])
    if not isinstance(data, list):
        raise FactoryPrepError(f"Unexpected owned queue payload type: {type(data).__name__}")
    return data


def verify_custody(
    row: dict[str, Any],
    *,
    expected_qitem_id: str | None = None,
    expected_state: str | None = "in-progress",
    expected_destination: str | None = None,
    expected_decision_revision: str | None = None,
    expect_unblocked: bool = False,
) -> list[str]:
    """Validate custody invariants on a queue item dict. Returns list of error messages (empty = valid)."""
    errors: list[str] = []
    if expected_qitem_id is not None and row.get("qitemId") != expected_qitem_id:
        errors.append(f"qitemId mismatch: expected {expected_qitem_id!r}, got {row.get('qitemId')!r}")
    if expected_state is not None and row.get("state") != expected_state:
        errors.append(f"state mismatch: expected {expected_state!r}, got {row.get('state')!r}")
    if expected_destination is not None and row.get("destinationSession") != expected_destination:
        errors.append(f"destinationSession mismatch: expected {expected_destination!r}, got {row.get('destinationSession')!r}")
    if expected_decision_revision is not None and row.get("decisionRevision") != expected_decision_revision:
        errors.append(f"decisionRevision mismatch: expected {expected_decision_revision!r}, got {row.get('decisionRevision')!r}")
    if expect_unblocked and row.get("blockedOn"):
        errors.append(f"expected unblocked row, but blockedOn={row.get('blockedOn')!r}")
    return errors


def gh_api_paginated(
    path: str,
    jq_map_expr: str,
    *,
    receipt_dir: Path | None = None,
    receipt_name: str | None = None,
    gh_config_dir: str = DEFAULT_GH_CONFIG_DIR,
) -> tuple[list[Any], list[int]]:
    """Run gh api --paginate with per_page=100 and parse the concatenated JSON array stream."""
    sep = "&" if "?" in path else "?"
    full_path = f"{path}{sep}per_page=100"
    raw = run_cmd_with_receipt(
        ["gh", "api", "--paginate", full_path, "--jq", f"map({jq_map_expr})"],
        receipt_dir=receipt_dir,
        receipt_name=receipt_name,
        env_overrides={"GH_CONFIG_DIR": gh_config_dir},
    )
    rows, page_sizes = parse_json_stream(raw)
    if receipt_dir is not None and receipt_name is not None:
        write_private_json(receipt_dir / f"{receipt_name}.pages.json", page_sizes, exclusive=False)
    return rows, page_sizes


@dataclass(frozen=True)
class PredicateSpec:
    """Explicit named predicate specification.

    Always declare expect=True (must hold) or expect=False (must be rejected/false)
    so self-tests cannot silently invert reject semantics.
    """

    name: str
    fn: Callable[[], bool]
    expect: bool = True
    detail: str = ""


def evaluate_predicates(
    specs: Iterable[PredicateSpec], *, raise_on_failure: bool = False
) -> list[dict[str, Any]]:
    """Evaluate named predicates and return structured results."""
    results: list[dict[str, Any]] = []
    failures: list[str] = []
    for spec in specs:
        try:
            actual = bool(spec.fn())
            err = None
        except Exception as exc:
            actual = None
            err = f"{type(exc).__name__}: {exc}"
        passed = (err is None) and (actual is spec.expect)
        entry = {
            "name": spec.name,
            "passed": passed,
            "expected": spec.expect,
            "actual": actual,
            "error": err,
            "detail": spec.detail,
        }
        results.append(entry)
        if not passed:
            failures.append(f"{spec.name} (expected={spec.expect}, actual={actual}, error={err}, detail={spec.detail})")
    if raise_on_failure and failures:
        raise PredicateFailureError("Failed predicates: " + "; ".join(failures))
    return results



def _truncate(val: Any, max_len: int = 120) -> str:
    s = "" if val is None else str(val).replace("\n", " ").strip()
    return s if len(s) <= max_len else s[: max_len - 3] + "..."


def _unwrap_items(payload: Any, keys: Sequence[str]) -> list[dict[str, Any]]:
    """Normalize a single dict, list of dicts, or wrapper dict into a list of dicts."""
    if payload is None:
        return []
    if isinstance(payload, list):
        return [x for x in payload if isinstance(x, dict)]
    if isinstance(payload, dict):
        for k in keys:
            v = payload.get(k)
            if isinstance(v, list):
                return [x for x in v if isinstance(x, dict)]
        return [payload]
    return []


def summarize_queue_rows(payload: Any) -> list[dict[str, Any]]:
    """Safely summarize queue rows whether payload is a single dict, array, or wrapper dict."""
    rows = _unwrap_items(payload, ("items", "rows", "queue", "qitems", "data"))
    out: list[dict[str, Any]] = []
    for r in rows:
        out.append(
            {
                "qitemId": r.get("qitemId") or r.get("qitem_id") or r.get("id") or "",
                "state": r.get("state") or "",
                "destination": r.get("destinationSession") or r.get("destination_session") or "",
                "source": r.get("sourceSession") or r.get("source_session") or "",
                "blockedOn": r.get("blockedOn") or r.get("blocked_on") or "",
                "decisionRevision": r.get("decisionRevision") or r.get("decision_revision") or "",
                "tsUpdated": r.get("tsUpdated") or r.get("updated_at") or "",
                "summary": _truncate(r.get("summary") or r.get("body") or "", 100),
            }
        )
    return out


def summarize_transitions(payload: Any, *, limit: int = 20) -> list[dict[str, Any]]:
    """Safely summarize queue transitions whether payload is a list, wrapper dict, or single dict."""
    events = _unwrap_items(payload, ("transitions", "events", "items", "data"))
    if limit > 0 and len(events) > limit:
        events = events[-limit:]
    out: list[dict[str, Any]] = []
    for e in events:
        out.append(
            {
                "transitionId": e.get("transitionId") or e.get("transition_id") or e.get("id") or "",
                "ts": e.get("ts") or e.get("created_at") or e.get("timestamp") or "",
                "actor": e.get("actorSession") or e.get("actor_session") or "",
                "state": e.get("state") or e.get("toState") or e.get("to_state") or "",
                "note": _truncate(e.get("transitionNote") or e.get("transition_note") or e.get("note") or "", 120),
            }
        )
    return out


def summarize_intake(
    *,
    owned_payload: Any = None,
    row_payload: Any = None,
    transitions_payload: Any = None,
    transition_limit: int = 10,
) -> dict[str, Any]:
    """Build a compact intake summary from owned queue, optional target row, and transitions."""
    owned_rows = summarize_queue_rows(owned_payload) if owned_payload is not None else []
    by_state: dict[str, int] = {}
    for r in owned_rows:
        st = r["state"] or "unknown"
        by_state[st] = by_state.get(st, 0) + 1
    result: dict[str, Any] = {
        "ownedCount": len(owned_rows),
        "ownedByState": by_state,
        "owned": owned_rows,
    }
    if row_payload is not None:
        rows = summarize_queue_rows(row_payload)
        result["row"] = rows[0] if rows else None
    if transitions_payload is not None:
        all_ev = _unwrap_items(transitions_payload, ('transitions', 'events', 'items', 'data'))
        result["transitionTotal"] = len(all_ev)
        result["recentTransitions"] = summarize_transitions(transitions_payload, limit=transition_limit)
    return result


def _parse_any_json(raw_text: str) -> Any:
    """Parse single JSON value OR concatenated JSON values (e.g. gh api --paginate)."""
    s = raw_text.strip()
    if not s:
        return []
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        decoder = json.JSONDecoder()
        idx = 0
        n = len(s)
        items: list[Any] = []
        while idx < n:
            while idx < n and s[idx].isspace():
                idx += 1
            if idx >= n:
                break
            obj, end = decoder.raw_decode(s, idx)
            if isinstance(obj, list):
                items.extend(obj)
            else:
                items.append(obj)
            idx = end
        return items


def _detect_display_kind(payload: Any) -> str:
    if isinstance(payload, dict):
        if "ownedCount" in payload or "ownedByState" in payload:
            return "intake"
        if "transitions" in payload or "transitionId" in payload or "transitionNote" in payload:
            return "transitions"
        return "rows"
    if isinstance(payload, list) and payload and isinstance(payload[0], dict):
        first = payload[0]
        if "transitionId" in first or "transitionNote" in first or "actorSession" in first:
            return "transitions"
    return "rows"


def format_display(payload: Any, *, kind: str = "auto", fmt: str = "compact", limit: int = 25) -> str:
    """Render queue rows, transitions, or intake summary cleanly without crashing on shape mismatches."""
    resolved_kind = _detect_display_kind(payload) if kind == "auto" else kind
    if resolved_kind == "transitions":
        data: Any = summarize_transitions(payload, limit=limit)
    elif resolved_kind == "intake":
        data = payload if isinstance(payload, dict) and 'ownedCount' in payload else summarize_intake(owned_payload=payload)
    else:
        rows = summarize_queue_rows(payload)
        data = rows[:limit] if limit > 0 else rows

    if fmt == "json":
        return json.dumps(data, indent=2, ensure_ascii=False, sort_keys=True)

    if resolved_kind == "intake" and isinstance(data, dict):
        lines = [f"owned={data.get('ownedCount', 0)} states={data.get('ownedByState', {})}"]
        if data.get("row"):
            r = data['row']
            lines.append(f"row={r.get('qitemId')} state={r.get('state')} dest={r.get('destination')} blocked={r.get('blockedOn') or '-'} rev={r.get('decisionRevision') or '-'}")
        if "transitionTotal" in data:
            lines.append(f"transitions={data['transitionTotal']}")
        for r in (data.get('owned') or [])[:limit]:
            lines.append(f"  - {r['qitemId']} [{r['state']}] dest={r['destination']} blocked={r['blockedOn'] or '-'} | {r['summary']}")
        return "\n".join(lines)

    if resolved_kind == "transitions":
        lines = []
        for e in data:
            lines.append(f"{e['transitionId']} {e['ts']} [{e['state']}] {e['actor']}: {e['note']}")
        return "\n".join(lines) if lines else "(no transitions)"

    lines = []
    for r in data:
        lines.append(f"{r['qitemId']} [{r['state']}] dest={r['destination']} blocked={r['blockedOn'] or '-'} rev={r['decisionRevision'] or '-'} | {r['summary']}")
    return "\n".join(lines) if lines else "(no rows)"


def _cli(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="factory_prep.py",
        description="Shared factory preparation, custody snapshot, and private-artifact hygiene CLI.",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init-dir", help="Create a 0700 private artifact directory.")
    p_init.add_argument("path")

    p_perms = sub.add_parser("check-perms", help="Verify (or --fix) 0700/0600 permissions under a private tree.")
    p_perms.add_argument("path")
    p_perms.add_argument("--fix", action="store_true", help="Tighten violating entries to 0700/0600.")

    p_cust = sub.add_parser("snapshot-custody", help="Snapshot a qitem + transitions into a 0700 dir and verify custody.")
    p_cust.add_argument("qitem_id")
    p_cust.add_argument("--out", required=True, help="Output directory (created/enforced as 0700).")
    p_cust.add_argument("--expect-state", default=None)
    p_cust.add_argument("--expect-destination", default=None)
    p_cust.add_argument("--expect-decision-revision", default=None)
    p_cust.add_argument("--expect-unblocked", action="store_true")

    p_pages = sub.add_parser("parse-pages", help="Parse concatenated JSON array pages from a file and print summary.")
    p_pages.add_argument("path")

    p_disp = sub.add_parser("display", help="Safely display queue rows, transitions, or intake JSON (object or array). Never fails pipefail unless --strict.")
    p_disp.add_argument("path", nargs="?", default="-", help="JSON file path or - for stdin (default: -).")
    p_disp.add_argument("--kind", choices=("auto", "rows", "transitions", "intake"), default="auto")
    p_disp.add_argument("--format", dest="fmt", choices=("compact", "json"), default="compact")
    p_disp.add_argument("--limit", type=int, default=25)
    p_disp.add_argument("--strict", action="store_true", help="Exit non-zero on malformed input instead of emitting a non-fatal warning.")

    p_intake = sub.add_parser("intake-summary", help="Print a compact owned-queue (and optional qitem) intake summary.")
    p_intake.add_argument("qitem_id", nargs="?", default=None)
    p_intake.add_argument("--format", dest="fmt", choices=("compact", "json"), default="compact")
    p_intake.add_argument("--limit", type=int, default=20)

    args = parser.parse_args(argv)
    enforce_private_umask()

    if args.cmd == "init-dir":
        p = ensure_private_dir(args.path)
        print(json.dumps({"path": str(p), "mode": oct(stat.S_IMODE(p.stat().st_mode))}))
        return 0

    if args.cmd == "check-perms":
        violations = check_private_tree(args.path, fix=args.fix)
        print(json.dumps({"path": args.path, "fixed": bool(args.fix), "violations": violations}, indent=2))
        return 0 if (not violations or args.fix) else 1

    if args.cmd == "snapshot-custody":
        out_dir = ensure_private_dir(args.out)
        row = read_queue_item(args.qitem_id, receipt_dir=out_dir)
        transitions = read_queue_transitions(args.qitem_id, receipt_dir=out_dir)
        errors = verify_custody(
            row,
            expected_qitem_id=args.qitem_id,
            expected_state=args.expect_state,
            expected_destination=args.expect_destination,
            expected_decision_revision=args.expect_decision_revision,
            expect_unblocked=args.expect_unblocked,
        )
        summary = {
            "qitemId": row.get("qitemId"),
            "state": row.get("state"),
            "destinationSession": row.get("destinationSession"),
            "decisionRevision": row.get("decisionRevision"),
            "blockedOn": row.get("blockedOn"),
            "transitionCount": len(transitions),
            "custodyErrors": errors,
            "fingerprint": fingerprint(row),
        }
        write_private_json(out_dir / "summary.json", summary, exclusive=False)
        print(json.dumps(summary, indent=2))
        return 0 if not errors else 2

    if args.cmd == "parse-pages":
        raw = Path(args.path).read_text(encoding="utf-8")
        rows, sizes = parse_json_stream(raw)
        print(json.dumps({"pageCount": len(sizes), "pageSizes": sizes, "totalRows": len(rows)}))
        return 0

    if args.cmd == "display":
        try:
            raw = sys.stdin.read() if args.path == "-" else Path(args.path).read_text(encoding="utf-8")
            payload = _parse_any_json(raw)
            print(format_display(payload, kind=args.kind, fmt=args.fmt, limit=args.limit))
            return 0
        except Exception as exc:
            msg = f"[display-warning] non-fatal display error ({type(exc).__name__}: {exc})"
            print(msg)
            return 1 if args.strict else 0

    if args.cmd == "intake-summary":
        owned = read_owned_queue()
        row = read_queue_item(args.qitem_id) if args.qitem_id else None
        transitions = read_queue_transitions(args.qitem_id) if args.qitem_id else None
        summary = summarize_intake(owned_payload=owned, row_payload=row, transitions_payload=transitions, transition_limit=args.limit)
        print(format_display(summary, kind="intake", fmt=args.fmt, limit=args.limit))
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(_cli())
