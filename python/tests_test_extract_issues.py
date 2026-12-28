import unittest
from unittest import mock

from extract_issues import extract_issue_numbers


class TestExtractIssueNumbers(unittest.TestCase):
    @mock.patch("extract_issues.subprocess.run", side_effect=ValueError("embedded null byte"))
    def test_invalid_range_reports_error(self, run):
        with self.assertRaises(SystemExit) as error:
            extract_issue_numbers("\x00")
        self.assertEqual(error.exception.code, 1)
        run.assert_called_once()
