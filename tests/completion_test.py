#!/usr/bin/env python3
"""Run with TMPDIR=/tmp/opencode python3 tests/completion_test.py (requires zsh)."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class CompletionTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="zim-opencode-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.module = self.root / "module with spaces"
        self.module.mkdir()
        (self.module / "bin").mkdir()
        shutil.copyfile(Path(__file__).resolve().parents[1] / "init.zsh",
                        self.module / "init.zsh")
        self.bin = self.root / "mock bin"
        self.bin.mkdir()
        self.cache = self.module / "functions" / "_opencode"
        self.calls = self.root / "calls"
        self.mock("opencode", '''printf '%s\\n' "$*" >> "$CALLS"
[ "$#" = 2 ] && [ "$1" = --completions ] && [ "$2" = zsh ] || exit 90
case "$MODE" in
  fail) printf 'partial output'; exit 7 ;;
  empty) exit 0 ;;
  *) printf '#compdef opencode\\n# mock completion\\n' ;;
esac
''')

    def mock(self, name, body):
        executable = self.bin / name
        executable.write_text("#!/bin/sh\n" + body)
        executable.chmod(0o755)

    def seed_cache(self, content, stale=True):
        self.cache.parent.mkdir(exist_ok=True)
        self.cache.write_text(content)
        if stale:
            os.utime(self.cache, (1, 1))
        else:
            # Deterministic freshness without sleeps or filesystem clock assumptions.
            os.utime(self.bin / "opencode", (1, 1))

    def run_init(self, mode="success", before="", after=""):
        result = subprocess.run(
            ["/usr/bin/zsh", "-f", "-c",
             before + '\nsource "$MODULE/init.zsh"\n' + after],
            env={**os.environ, "PATH": f"{self.bin}:/usr/bin:/bin",
                 "MODULE": str(self.module), "CALLS": str(self.calls),
                 "MODE": mode, "MOCK_BIN": str(self.bin)},
            capture_output=True, text=True,
        )
        self.assertEqual(list(self.cache.parent.glob("_opencode.*")), [])
        return result

    def assert_failure(self, result):
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Regenerated completions", result.stderr)

    def test_success_creates_directory_and_keeps_bin_path_idempotent(self):
        result = self.run_init(after='''source "$MODULE/init.zsh"
[[ $path[1] == "$MODULE/bin" && ${(M)#path:#$MODULE/bin} == 1 ]]
''')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.cache.read_text(), "#compdef opencode\n# mock completion\n")
        self.assertEqual(self.calls.read_text(), "--completions zsh\n")
        self.assertEqual(result.stderr.count("Regenerated completions"), 1)

    def test_failed_first_generation_does_not_publish_partial_output(self):
        self.assert_failure(self.run_init("fail"))
        self.assertFalse(self.cache.exists())

    def test_failed_refresh_preserves_existing_cache(self):
        self.seed_cache("old completion\n")
        self.assert_failure(self.run_init("fail"))
        self.assertEqual(self.cache.read_text(), "old completion\n")
        self.assertEqual(self.cache.stat().st_mtime, 1)

    def test_empty_success_is_not_published(self):
        self.seed_cache("old completion\n")
        self.assert_failure(self.run_init("empty"))
        self.assertEqual(self.cache.read_text(), "old completion\n")

    def test_empty_fresh_cache_is_repaired(self):
        self.seed_cache("", stale=False)
        result = self.run_init()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.cache.read_text().startswith("#compdef opencode\n"))

    def test_fresh_cache_skips_generation(self):
        self.seed_cache("current completion\n", stale=False)
        result = self.run_init()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.calls.exists())
        self.assertEqual(result.stderr, "")

    def test_inaccessible_hashed_executable_is_not_invoked(self):
        (self.bin / "opencode").chmod(0o644)
        result = self.run_init(before='hash opencode="$MOCK_BIN/opencode"')
        self.assertNotIn("permission denied", result.stderr)
        self.assertNotIn("Regenerated completions", result.stderr)
        self.assertFalse(self.calls.exists())
        self.assertFalse(self.cache.parent.exists())

    def test_publication_failure_preserves_cache_and_cleans_temp(self):
        self.seed_cache("old completion\n")
        self.mock("mv", "exit 8\n")
        self.assert_failure(self.run_init())
        self.assertEqual(self.cache.read_text(), "old completion\n")

    def test_setup_failures_do_not_invoke_generator(self):
        for name in ("mkdir", "mktemp"):
            with self.subTest(command=name):
                self.mock(name, "exit 9\n")
                self.assert_failure(self.run_init())
                self.assertFalse(self.calls.exists())
                self.assertFalse(self.cache.exists())
                (self.bin / name).unlink()


if __name__ == "__main__":
    unittest.main()
