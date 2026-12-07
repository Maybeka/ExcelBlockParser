from pathlib import Path
import os
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from .verify_native import SUITES, run_case, stop_tree


class NativeVerificationRunnerTests(unittest.TestCase):
    def test_captures_success_output(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory, "nested", "case.log")
            run_case([sys.executable, "-c", "print('verified')"], log, 10, directory)
            self.assertIn("verified", log.read_text())

    def test_nonzero_exit_is_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory, "failure.log")
            with self.assertRaisesRegex(RuntimeError, "exited 7"):
                run_case([sys.executable, "-c", "raise SystemExit(7)"], log, 10, directory)

    def test_temporary_files_are_isolated_and_removed_after_success_or_failure(self):
        for code in (0, 7):
            with self.subTest(code=code), tempfile.TemporaryDirectory() as directory:
                log = Path(directory, 'case.log')
                script = "import tempfile; from pathlib import Path; p=Path(tempfile.gettempdir()); (p/'owned.txt').write_text('owned'); print(p, flush=True); raise SystemExit(" + str(code) + ")"
                if code:
                    with self.assertRaises(RuntimeError):
                        run_case([sys.executable, '-c', script], log, 10, directory)
                else:
                    run_case([sys.executable, '-c', script], log, 10, directory)
                scratch = Path(log.read_text().strip())
                self.assertEqual(scratch.parent, Path(directory))
                self.assertFalse(scratch.exists())

    def test_zero_exit_without_completion_rejects_stale_report(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory, "case.log")
            log.with_suffix(".result.json").write_text('{"completed":true}')
            with self.assertRaisesRegex(RuntimeError, "completion report"):
                run_case([sys.executable, "-c", "pass"], log, 10, directory, require_report=True)

    def test_explicit_completion_is_required_and_accepted(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory, "case.log")
            script = "from desktop_pywebview.test_report import run_with_report; run_with_report(lambda: None)"
            run_case([sys.executable, "-c", script], log, 10,
                     Path(__file__).resolve().parents[1], require_report=True)
            self.assertIn('"completed": true', log.with_suffix(".result.json").read_text())

    def test_failed_completion_report_rejects_zero_exit(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory, "case.log")
            script = "import os; from pathlib import Path; Path(os.environ['PYWEBVIEW_TEST_REPORT']).write_text('{\"completed\":false}')"
            with self.assertRaisesRegex(RuntimeError, "did not complete"):
                run_case([sys.executable, "-c", script], log, 10, directory, require_report=True)

    def test_timeout_is_failure_and_reaps_process(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch("desktop_pywebview.verify_native.stop_tree", wraps=stop_tree) as cleanup:
                with self.assertRaises(subprocess.TimeoutExpired):
                    run_case([sys.executable, "-c", "import time; time.sleep(30)"],
                             Path(directory, "timeout.log"), 0.1, directory)
                cleanup.assert_called_once()
                self.assertIsNotNone(cleanup.call_args.args[0].poll())

    def test_inventory_includes_restart_and_both_exit_paths(self):
        self.assertEqual(len(SUITES), 12)
        self.assertEqual(len({name for name, _ in SUITES}), 12)
        self.assertIn(("soak", ["--native-soak-suite"]), SUITES)
        self.assertIn(("window", ["--native-window-suite"]), SUITES)
        self.assertIn(("close-save", ["--smoke-test", "--smoke-close-action", "save"]), SUITES)
        self.assertIn(("close-discard", ["--smoke-test", "--smoke-close-action", "discard"]), SUITES)
        self.assertIn(("recovery", ["--native-recovery-suite"]), SUITES)

    @unittest.skipIf(os.name == 'nt', 'POSIX session escape; Windows uses taskkill /T')
    def test_timeout_reaps_children_that_created_another_session(self):
        with tempfile.TemporaryDirectory() as directory:
            ready, late = Path(directory, 'ready'), Path(directory, 'late')
            child = f"import os,time; from pathlib import Path; os.setsid(); Path({str(ready)!r}).touch(); time.sleep(2); Path({str(late)!r}).touch()"
            parent = f"import subprocess,sys,time; subprocess.Popen([sys.executable, '-c', {child!r}]); time.sleep(30)"
            with self.assertRaises(subprocess.TimeoutExpired):
                run_case([sys.executable, '-c', parent], Path(directory, 'case.log'), 1, directory)
            self.assertTrue(ready.exists(), 'Detached child never started')
            time.sleep(1.5)
            self.assertFalse(late.exists(), 'Detached child survived test cleanup')


if __name__ == "__main__":
    unittest.main()
