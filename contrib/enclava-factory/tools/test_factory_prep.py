#!/usr/bin/env python3
"""Unit tests for factory_prep.py."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import factory_prep as fp


class FactoryPrepTests(unittest.TestCase):
    def test_private_writes_ignore_permissive_umask_0002(self) -> None:
        old_umask = os.umask(0o002)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                priv_dir = fp.ensure_private_dir(Path(tmp) / "priv")
                self.assertEqual(stat.S_IMODE(priv_dir.stat().st_mode), 0o700)

                f_json = fp.write_private_json(priv_dir / "a.json", {"k": "v"})
                f_txt = fp.write_private_text(priv_dir / "b.txt", "hello\n")
                f_bin = fp.write_private_bytes(priv_dir / "c.bin", b"\x00\x01")

                for p in (f_json, f_txt, f_bin):
                    self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600, f"bad mode for {p}")

                fp.assert_private_tree(priv_dir)
        finally:
            os.umask(old_umask)

    def test_exclusive_write_prevents_silent_overwrite(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            priv_dir = fp.ensure_private_dir(Path(tmp) / "priv")
            fp.write_private_text(priv_dir / "once.txt", "first")
            with self.assertRaises(FileExistsError):
                fp.write_private_text(priv_dir / "once.txt", "second", exclusive=True)
            fp.write_private_text(priv_dir / "once.txt", "second", exclusive=False)
            self.assertEqual((priv_dir / "once.txt").read_text(), "second")
            self.assertEqual(stat.S_IMODE((priv_dir / "once.txt").stat().st_mode), 0o600)

    def test_check_and_fix_private_tree_catches_mode_664(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "art"
            root.mkdir(mode=0o775)
            os.chmod(root, 0o775)
            leaked = root / "phase2.json"
            leaked.write_text("{}\n")
            os.chmod(leaked, 0o664)

            with self.assertRaises(fp.PermissionHygieneError):
                fp.assert_private_tree(root)

            violations = fp.check_private_tree(root, fix=True)
            self.assertEqual(len(violations), 2)
            self.assertEqual(stat.S_IMODE(root.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(leaked.stat().st_mode), 0o600)
            fp.assert_private_tree(root)

    def test_parse_json_stream_multipage(self) -> None:
        raw = '[{"id": 1}, {"id": 2}]\n[]\n[{"id": 3}]\n'
        rows, sizes = fp.parse_json_stream(raw)
        self.assertEqual(sizes, [2, 0, 1])
        self.assertEqual([r["id"] for r in rows], [1, 2, 3])

    def test_parse_json_stream_rejects_non_array(self) -> None:
        with self.assertRaises(fp.FactoryPrepError):
            fp.parse_json_stream('{"not": "a list"}')

    def test_evaluate_predicates_explicit_expect_prevents_inverted_reject(self) -> None:
        specs = [
            fp.PredicateSpec("must_accept_valid", lambda: True, expect=True, detail="valid input"),
            fp.PredicateSpec("must_reject_invalid", lambda: False, expect=False, detail="invalid input"),
        ]
        results = fp.evaluate_predicates(specs, raise_on_failure=True)
        self.assertTrue(all(r["passed"] for r in results))

        bad_specs = [
            fp.PredicateSpec("reversed_reject_bug", lambda: True, expect=False, detail="should have rejected"),
        ]
        with self.assertRaises(fp.PredicateFailureError) as ctx:
            fp.evaluate_predicates(bad_specs, raise_on_failure=True)
        self.assertIn("reversed_reject_bug", str(ctx.exception))

    def test_verify_custody(self) -> None:
        row = {
            "qitemId": "qitem-123",
            "state": "in-progress",
            "destinationSession": "development-builder@rig-a",
            "decisionRevision": "dr1-abc",
            "blockedOn": None,
        }
        self.assertEqual(
            fp.verify_custody(
                row,
                expected_qitem_id="qitem-123",
                expected_state="in-progress",
                expected_destination="development-builder@rig-a",
                expected_decision_revision="dr1-abc",
                expect_unblocked=True,
            ),
            [],
        )
        errs = fp.verify_custody(row, expected_state="blocked", expected_decision_revision="dr1-xyz")
        self.assertEqual(len(errs), 2)

    def test_cli_init_and_check_perms(self) -> None:
        script = str(Path(__file__).resolve().parent / "factory_prep.py")
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "run-1"
            r1 = subprocess.run([sys.executable, script, "init-dir", str(target)], capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(r1.stdout)["mode"], "0o700")

            bad = target / "bad.txt"
            bad.write_text("x")
            os.chmod(bad, 0o664)

            r2 = subprocess.run([sys.executable, script, "check-perms", str(target)], capture_output=True, text=True)
            self.assertEqual(r2.returncode, 1)

            r3 = subprocess.run([sys.executable, script, "check-perms", str(target), "--fix"], capture_output=True, text=True, check=True)
            self.assertEqual(stat.S_IMODE(bad.stat().st_mode), 0o600)
            self.assertEqual(len(json.loads(r3.stdout)["violations"]), 1)


    def test_summarize_queue_rows_handles_dict_list_and_wrapper(self) -> None:
        single = {"qitemId": "q-1", "state": "in-progress", "destinationSession": "builder@rigb", "summary": "hello"}
        wrapped = {"items": [single, {"qitemId": "q-2", "state": "blocked", "blockedOn": "ext:1"}]}
        self.assertEqual(len(fp.summarize_queue_rows(single)), 1)
        self.assertEqual(fp.summarize_queue_rows(single)[0]["qitemId"], "q-1")
        self.assertEqual(len(fp.summarize_queue_rows([single])), 1)
        self.assertEqual(len(fp.summarize_queue_rows(wrapped)), 2)
        self.assertEqual(fp.summarize_queue_rows(wrapped)[1]["blockedOn"], "ext:1")
        self.assertEqual(fp.summarize_queue_rows('not-a-dict'), [])

    def test_summarize_transitions_handles_list_and_wrapper(self) -> None:
        ev = {"transitionId": 42, "ts": "2026-12-30T05:00:00Z", "actorSession": "qa@rigb", "state": "done", "transitionNote": "ok"}
        self.assertEqual(fp.summarize_transitions([ev])[0]["transitionId"], 42)
        self.assertEqual(fp.summarize_transitions({"transitions": [ev, ev]}, limit=1)[0]["actor"], "qa@rigb")
        self.assertEqual(len(fp.summarize_transitions({"transitions": [ev, ev]}, limit=1)), 1)

    def test_cli_display_never_fails_pipefail_by_default(self) -> None:
        script = str(Path(__file__).resolve().parent / "factory_prep.py")
        # Single object (would crash jq map/array indexing)
        r_obj = subprocess.run([sys.executable, script, "display", "-"], input='{"qitemId":"q-1","state":"blocked"}', capture_output=True, text=True, check=True)
        self.assertIn("q-1 [blocked]", r_obj.stdout)
        # Array of objects (would crash jq .qitemId)
        r_arr = subprocess.run([sys.executable, script, "display", "-"], input='[{"qitemId":"q-2","state":"done"}]', capture_output=True, text=True, check=True)
        self.assertIn("q-2 [done]", r_arr.stdout)
        # Malformed input exits 0 with [display-warning] unless --strict
        r_bad = subprocess.run([sys.executable, script, "display", "-"], input="not valid json {{{", capture_output=True, text=True)
        self.assertEqual(r_bad.returncode, 0)
        self.assertIn("[display-warning]", r_bad.stdout)
        r_strict = subprocess.run([sys.executable, script, "display", "-", "--strict"], input="not valid json {{{", capture_output=True, text=True)
        self.assertNotEqual(r_strict.returncode, 0)

if __name__ == "__main__":
    unittest.main()
