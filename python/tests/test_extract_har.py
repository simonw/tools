"""Run with: uv run --with click python -m unittest discover -s tests -v"""

import importlib.util
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

try:
    from click.testing import CliRunner
except ImportError:  # click is a script-level (PEP 723) dependency only
    raise unittest.SkipTest("click is not installed")


SCRIPT = Path(__file__).resolve().parents[1] / "extract_har.py"
SPEC = importlib.util.spec_from_file_location("extract_har", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def write_zip(path, members, compression=zipfile.ZIP_STORED):
    with zipfile.ZipFile(path, "w", compression=compression) as zf:
        for name, data in members.items():
            zf.writestr(name, data)


def har(entries):
    return json.dumps({"log": {"entries": entries}})


class ExtractHarErrorTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.out = self.dir / "out"

    def tearDown(self):
        self._tmp.cleanup()

    def invoke(self, input_path, *mimetypes):
        return CliRunner().invoke(
            MODULE.extract_har,
            [str(input_path), *(mimetypes or ("text/plain",)), "--output", str(self.out)],
        )

    def assertCleanError(self, result, message):
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertIn(message, result.output)
        self.assertNotIn("Traceback", result.output)
        self.assertIsInstance(result.exception, SystemExit)

    def test_non_zip_input_returns_a_click_error_without_traceback(self):
        input_path = self.dir / "invalid.txt"
        input_path.write_text("not a zip file", encoding="utf-8")
        self.assertCleanError(self.invoke(input_path), "Invalid ZIP archive")

    def test_zip_without_har_manifest_exits_non_zero(self):
        input_path = self.dir / "no-manifest.zip"
        write_zip(input_path, {"other.txt": "hello"})
        self.assertCleanError(self.invoke(input_path), "har.har not found in archive")

    def test_invalid_json_manifest_exits_non_zero(self):
        input_path = self.dir / "bad-json.zip"
        write_zip(input_path, {"har.har": "{not json"})
        self.assertCleanError(self.invoke(input_path), "Invalid JSON in har.har")

    def test_non_utf8_manifest_exits_non_zero(self):
        input_path = self.dir / "bad-bytes.zip"
        write_zip(input_path, {"har.har": b"\xff\xfe\xfd\xfc not json"})
        self.assertCleanError(self.invoke(input_path), "Invalid JSON in har.har")

    def test_non_object_manifest_exits_non_zero(self):
        input_path = self.dir / "list.zip"
        write_zip(input_path, {"har.har": "[]"})
        self.assertCleanError(self.invoke(input_path), "expected a JSON object")

    def test_corrupt_manifest_member_exits_non_zero(self):
        input_path = self.dir / "crc.zip"
        payload = har([]).encode("utf-8")
        write_zip(input_path, {"har.har": payload})
        data = bytearray(input_path.read_bytes())
        offset = data.index(payload)
        data[offset] ^= 0xFF  # corrupt stored bytes so the CRC check fails
        input_path.write_bytes(bytes(data))
        self.assertCleanError(self.invoke(input_path), "Invalid ZIP archive")

    def test_corrupt_deflated_manifest_exits_non_zero(self):
        input_path = self.dir / "deflate.zip"
        write_zip(input_path, {"har.har": har([]) * 50}, zipfile.ZIP_DEFLATED)
        with zipfile.ZipFile(input_path) as zf:
            info = zf.getinfo("har.har")
        data = bytearray(input_path.read_bytes())
        # Corrupt the start of the compressed stream (after the local header)
        start = info.header_offset + 30 + len(info.filename.encode()) + len(info.extra)
        data[start] ^= 0xFF
        data[start + 1] ^= 0xFF
        input_path.write_bytes(bytes(data))
        self.assertCleanError(self.invoke(input_path), "Invalid ZIP archive")

    def test_corrupt_entry_member_exits_non_zero(self):
        input_path = self.dir / "crc-entry.zip"
        payload = b"payload-bytes-to-corrupt"
        entries = [
            {
                "request": {"url": "https://example.com/a.txt"},
                "response": {"content": {"mimeType": "text/plain", "_file": "a.txt"}},
            }
        ]
        write_zip(input_path, {"har.har": har(entries), "a.txt": payload})
        data = bytearray(input_path.read_bytes())
        offset = data.index(payload)
        data[offset] ^= 0xFF
        input_path.write_bytes(bytes(data))
        self.assertCleanError(self.invoke(input_path), "could not read a.txt")

    def test_empty_entries_is_a_successful_no_op(self):
        input_path = self.dir / "empty.zip"
        write_zip(input_path, {"har.har": har([])})
        result = self.invoke(input_path)
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertEqual(result.output, "")

    def test_matching_entry_is_extracted(self):
        input_path = self.dir / "ok.zip"
        entries = [
            {
                "request": {"url": "https://example.com/a.txt"},
                "response": {"content": {"mimeType": "text/plain", "_file": "a.txt"}},
            }
        ]
        write_zip(input_path, {"har.har": har(entries), "a.txt": "hello"})
        result = self.invoke(input_path)
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertEqual((self.out / "a.txt").read_text(), "hello")


if __name__ == "__main__":
    unittest.main()
