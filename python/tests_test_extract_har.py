import unittest
from pathlib import Path

from click.testing import CliRunner

from extract_har import extract_har


class TestExtractHar(unittest.TestCase):
    def test_invalid_zip_reports_error(self):
        runner = CliRunner()
        with runner.isolated_filesystem():
            Path("invalid.har").write_text("not a zip file")
            result = runner.invoke(extract_har, ["invalid.har", "application/json"])
        self.assertEqual(result.exit_code, 0)
        self.assertIn("not a valid zip file", result.output)
