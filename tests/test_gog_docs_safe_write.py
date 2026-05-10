import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "gog-docs-safe-write.sh"


class GogDocsSafeWriteTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "gog.log"
        self.write_count = self.root / "write-count"
        (self.bin / "sleep").write_text("#!/usr/bin/env bash\necho sleep \"$@\" >> \"$GOG_LOG\"\n")
        (self.bin / "sleep").chmod(0o755)
        (self.bin / "gog").write_text(
            textwrap.dedent(
                """\
                #!/usr/bin/env bash
                set -euo pipefail
                printf '%s\\n' "$*" >> "$GOG_LOG"
                if [[ "$1" != "docs" ]]; then
                  echo "unexpected gog command: $*" >&2
                  exit 9
                fi
                case "$2" in
                  export)
                    out=""
                    while [[ $# -gt 0 ]]; do
                      if [[ "$1" == "--out" ]]; then
                        out="$2"
                        break
                      fi
                      shift
                    done
                    printf '%s' "${GOG_EXPORT_CONTENT:-}" > "$out"
                    ;;
                  copy)
                    echo '{"id":"backup"}'
                    ;;
                  write)
                    count=0
                    if [[ -f "$GOG_WRITE_COUNT" ]]; then
                      count=$(cat "$GOG_WRITE_COUNT")
                    fi
                    echo $((count + 1)) > "$GOG_WRITE_COUNT"
                    if [[ "${GOG_RATE_LIMIT_ONCE:-}" == "1" && "$count" == "0" ]]; then
                      echo "429 rateLimitExceeded"
                      exit 1
                    fi
                    echo '{"ok":true}'
                    ;;
                  find-replace)
                    echo '{"replacements":0}'
                    ;;
                  *)
                    echo "unexpected docs command: $*" >&2
                    exit 9
                    ;;
                esac
                """
            )
        )
        (self.bin / "gog").chmod(0o755)

    def tearDown(self):
        self.tmpdir.cleanup()

    def _run(self, content: str, *args: str, extra_env=None) -> subprocess.CompletedProcess:
        content_file = self.root / "content.txt"
        content_file.write_text(content)
        env = os.environ.copy()
        env.update(
            {
                "PATH": f"{self.bin}:{env['PATH']}",
                "GOG_ACCOUNT": "user@example.com",
                "GOG_LOG": str(self.log),
                "GOG_WRITE_COUNT": str(self.write_count),
            }
        )
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [str(SCRIPT), "--doc", "doc-123", "--file", str(content_file), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )

    def _log_lines(self):
        if not self.log.exists():
            return []
        return self.log.read_text().splitlines()

    def test_unchanged_full_write_skips_backup_and_write(self):
        completed = self._run("same content", extra_env={"GOG_EXPORT_CONTENT": "same content"})

        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn("unchanged", completed.stdout)
        lines = self._log_lines()
        self.assertEqual(len(lines), 1)
        self.assertIn("docs export doc-123", lines[0])
        self.assertFalse(self.write_count.exists())

    def test_changed_full_write_exports_backs_up_then_writes_once(self):
        completed = self._run("new content", extra_env={"GOG_EXPORT_CONTENT": "old content"})

        self.assertEqual(completed.returncode, 0, completed.stderr)
        lines = self._log_lines()
        self.assertIn("docs export doc-123", lines[0])
        self.assertIn("docs copy doc-123", lines[1])
        self.assertIn("docs write doc-123", lines[2])
        self.assertEqual(self.write_count.read_text().strip(), "1")

    def test_rate_limit_retries_the_same_write_without_extra_backup(self):
        completed = self._run(
            "new content",
            "--max-attempts",
            "2",
            "--initial-delay",
            "1",
            extra_env={"GOG_EXPORT_CONTENT": "old content", "GOG_RATE_LIMIT_ONCE": "1"},
        )

        self.assertEqual(completed.returncode, 0, completed.stderr)
        lines = self._log_lines()
        self.assertEqual(sum("docs copy doc-123" in line for line in lines), 1)
        self.assertEqual(sum("docs write doc-123" in line for line in lines), 2)
        self.assertEqual(sum(line.startswith("sleep 1") for line in lines), 1)

    def test_find_replace_zero_replacements_fails_closed(self):
        find_file = self.root / "find.txt"
        find_file.write_text("missing sentinel")
        completed = self._run("replacement", "--mode", "find-replace", "--find-file", str(find_file))

        self.assertEqual(completed.returncode, 3)
        self.assertIn("matched zero occurrences", completed.stderr)


if __name__ == "__main__":
    unittest.main()
