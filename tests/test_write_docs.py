import json
import os
import sys
from unittest.mock import patch

import httpx2
import pytest

import write_docs


@pytest.fixture
def run_generator(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(write_docs, "get_current_commit_hash", lambda path: "abc123")
    env = {
        "HOME": str(tmp_path),
        "ANTHROPIC_IDENTITY_TOKEN": "test-jwt",
        "ANTHROPIC_FEDERATION_RULE_ID": "fdrl_test",
        "ANTHROPIC_ORGANIZATION_ID": "00000000-0000-0000-0000-000000000001",
        "ANTHROPIC_SERVICE_ACCOUNT_ID": "svac_test",
        "ANTHROPIC_WORKSPACE_ID": "wrkspc_test",
    }

    def run(handler, *args):
        monkeypatch.setattr(
            httpx2.HTTPTransport,
            "handle_request",
            lambda self, request: handler(request),
        )
        monkeypatch.setattr(sys, "argv", ["write_docs.py", *args])
        with patch.dict(os.environ, env, clear=True):
            return write_docs.main()

    return run


def test_one_oidc_exchange_for_multiple_descriptions(tmp_path, run_generator):
    (tmp_path / "new.html").write_text("<p>New tool</p>")
    (tmp_path / "old.html").write_text("<p>Updated tool</p>")
    (tmp_path / "old.docs.md").write_text(
        "Earlier text\n\n<!-- Generated from commit: a1 -->"
    )
    requests = []

    def respond(request):
        assert request.url.host == "api.anthropic.com"
        requests.append(request.url.path)
        body = json.loads(request.content)
        if request.url.path == "/v1/oauth/token":
            assert body == {
                "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                "assertion": "test-jwt",
                "federation_rule_id": "fdrl_test",
                "organization_id": "00000000-0000-0000-0000-000000000001",
                "service_account_id": "svac_test",
                "workspace_id": "wrkspc_test",
            }
            return httpx2.Response(
                200,
                json={
                    "access_token": "test-access",
                    "expires_in": 600,
                    "token_type": "Bearer",
                },
            )
        assert request.headers["authorization"] == "Bearer test-access"
        assert "x-api-key" not in request.headers
        assert request.headers["anthropic-version"] == "2026-10-21"
        assert body["model"] == "claude-haiku-5-5"
        prompt = body["messages"][0]["content"]
        assert ("Earlier text" in prompt) == ("Updated tool" in prompt)
        assert "Generated from commit" not in prompt
        return httpx2.Response(
            200,
            json={
                "type": "message",
                "content": [{"type": "text", "text": "A description."}],
                "stop_reason": "end_turn",
            },
        )

    assert run_generator(respond, "--dry-run") == 0
    assert requests == []
    assert not (tmp_path / "new.docs.md").exists()
    assert run_generator(respond) == 0
    assert requests == ["/v1/oauth/token", "/v1/messages", "/v1/messages"]
    for name in ("old", "new"):
        assert (tmp_path / f"{name}.docs.md").read_text() == (
            "A description.\n\n<!-- Generated from commit: abc123 -->"
        )
    requests.clear()
    assert run_generator(respond) == 0
    assert requests == []


def test_failed_exchange_preserves_docs_and_does_not_log_tokens(
    tmp_path, run_generator, capsys
):
    (tmp_path / "tool.html").write_text("<p>Tool</p>")
    docs = tmp_path / "tool.docs.md"
    docs.write_text("Keep this text")

    def reject(request):
        assert request.url.path == "/v1/oauth/token"
        return httpx2.Response(
            403,
            headers={"request-id": "req_example"},
            json={"error": "invalid_grant", "error_description": "Bad token test-jwt"},
        )

    assert run_generator(reject) == 1
    assert docs.read_text() == "Keep this text"
    output = capsys.readouterr()
    assert "WorkloadIdentityError HTTP 403" in output.out
    assert "req_example" in output.out
    assert "test-jwt" not in output.out + output.err


def test_messages_error_reports_reason_without_credentials(
    tmp_path, run_generator, capsys
):
    (tmp_path / "tool.html").write_text("<p>Tool</p>")

    def reject(request):
        if request.url.path == "/v1/oauth/token":
            return httpx2.Response(
                200,
                json={
                    "access_token": "fake-token",
                    "expires_in": 600,
                    "token_type": "Bearer",
                },
            )
        return httpx2.Response(
            400,
            headers={"request-id": "req_example"},
            json={
                "type": "error",
                "error": {
                    "type": "invalid_request_error",
                    "message": "Workspace limit reached.\nBearer fake-token sk-ant-secret",
                },
                "extra": "do not print",
            },
        )

    assert run_generator(reject) == 1
    output = capsys.readouterr().out
    assert "BadRequestError HTTP 400 (request req_example)" in output
    assert "Workspace limit reached. [redacted] [redacted]" in output
    assert "fake-token" not in output
    assert "sk-ant-secret" not in output
    assert "do not print" not in output
    assert not (tmp_path / "tool.docs.md").exists()
