from types import SimpleNamespace

import gather_links


def test_get_file_commit_details_strips_whitespace_before_commit_hash(monkeypatch):
    git_output = (
        "firsthash|2026-01-01T00:00:00+00:00|first commit\n\0"
        "\nsecondhash|2026-01-02T00:00:00+00:00|second commit\n\0"
    )
    monkeypatch.setattr(
        gather_links.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(stdout=git_output),
    )

    commits = gather_links.get_file_commit_details("tool.html")

    assert [commit["hash"] for commit in commits] == ["firsthash", "secondhash"]
