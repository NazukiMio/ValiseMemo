"""Check the two-stage export independently of the Markdown renderer."""

import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest


HERE = Path(__file__).resolve().parent
FIXTURE = HERE.parent / "fixture.json"


class ExportTest(unittest.TestCase):
    def assert_session(self, archive, number, expected_turns):
        path = archive / f"session-{number:02d}.md"
        contents = path.read_bytes()
        title, *turns = re.split(rb"^## user / turn-([0-9]{2})\n\n", contents,
                                 flags=re.MULTILINE)
        self.assertEqual(title.decode(), f"# Session {number:02d}\n\n")
        self.assertEqual([int(label) for label in turns[::2]],
                         list(range(1, len(expected_turns) + 1)))
        self.assertEqual([text.removesuffix(b"\n\n").decode("utf-8")
                          for text in turns[1::2]],
                         [turn["text"] for turn in expected_turns])
        return hashlib.sha256(contents).hexdigest()

    def test_staged_source_only_export(self):
        initial, update, *_ = json.loads(FIXTURE.read_text(encoding="utf-8"))["sessions"]
        with tempfile.TemporaryDirectory() as temporary:
            archive = Path(temporary) / "archive"
            command = [sys.executable, str(HERE / "export.py"), "--fixture", str(FIXTURE),
                       "--output", str(archive), "--stage"]
            subprocess.run([*command, "initial"], check=True)
            self.assertEqual([file.name for file in archive.iterdir()], ["session-01.md"])
            before = self.assert_session(archive, 1, initial["turns"])

            subprocess.run([*command, "update"], check=True)
            self.assertEqual(sorted(file.name for file in archive.iterdir()),
                             ["session-01.md", "session-02.md"])
            self.assertEqual(self.assert_session(archive, 1, initial["turns"]), before)
            self.assert_session(archive, 2, update["turns"])


if __name__ == "__main__":
    unittest.main()
