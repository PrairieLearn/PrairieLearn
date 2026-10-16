import inspect
import signal
import sys
import time
from pathlib import Path
from unittest.mock import Mock

import cgrader
import csandbox
import pytest


def test_run_command_and_limits() -> None:
    command = [
        sys.executable,
        "-c",
        "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())",
    ]
    assert csandbox.run_command(
        command, stdin=bytearray(b"hello"), sandboxed=False
    ) == ("hello", 0)
    assert csandbox.run_command(
        command, stdin="hello", sandboxed=False, max_output_size=3
    ) == ("hel", "output_limit")
    assert csandbox.run_command(
        [sys.executable, "-c", "import time; time.sleep(10)"],
        sandboxed=False,
        timeout=0.1,
    ) == ("", "timeout")


@pytest.mark.parametrize("max_output_size", [None, 100])
def test_run_command_preserves_output_on_timeout(max_output_size: int | None) -> None:
    assert csandbox.run_command(
        [
            sys.executable,
            "-c",
            "import time; print('hello', flush=True); time.sleep(10)",
        ],
        sandboxed=False,
        timeout=0.3,
        max_output_size=max_output_size,
    ) == ("hello\n", "timeout")


def test_run_command_exit_status() -> None:
    assert csandbox.run_command(
        [sys.executable, "-c", "import sys; print('failed'); sys.exit(7)"],
        sandboxed=False,
    ) == ("failed\n", 7)
    assert csandbox.run_command(
        [
            sys.executable,
            "-c",
            "import os, signal; os.kill(os.getpid(), signal.SIGTERM)",
        ],
        sandboxed=False,
    ) == ("", -signal.SIGTERM)
    assert csandbox.run_command(
        [
            sys.executable,
            "-c",
            "import os, time; os.close(1); os.close(2); time.sleep(10)",
        ],
        sandboxed=False,
        timeout=0.1,
    ) == ("", "timeout")


def test_run_command_stops_child_processes_on_timeout() -> None:
    # The child process inherits the output, so if it were left running, the
    # command would wait for it to close the output before returning.
    start = time.monotonic()
    assert csandbox.run_command(
        ["sh", "-c", "sleep 10 & echo started; wait"],
        sandboxed=False,
        timeout=0.5,
    ) == ("started\n", "timeout")
    assert time.monotonic() - start < 1.5


def test_keyword_only_helper_arguments() -> None:
    with pytest.raises(TypeError):
        inspect.signature(csandbox.run_command).bind("command", "input")
    with pytest.raises(TypeError):
        inspect.signature(csandbox.change_mode).bind("file", "755", False)  # ruff: ignore[boolean-positional-value-in-call]


def test_run_command_start_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    popen = Mock(side_effect=OSError)
    monkeypatch.setattr(csandbox.subprocess, "Popen", popen)
    assert csandbox.run_command("command", sandboxed=False) == ("", "error")


def test_change_mode_parent_recursion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    file = tmp_path / "file"
    file.touch()
    commands: list[list[str]] = []

    def record_command(
        command: list[str], *, sandboxed: bool
    ) -> tuple[str, csandbox.CommandStatus]:
        assert not sandboxed
        commands.append(command)
        return "", 0

    monkeypatch.setattr(csandbox, "run_command", record_command)
    csandbox.change_mode(str(file), "600", change_parent=False)
    assert commands == [["chmod", "600", str(file)]]
    commands.clear()
    csandbox.change_mode(str(file), "600")
    assert commands == [
        ["chmod", "600", str(file)],
        *[["chmod", "a+x", str(parent)] for parent in file.parents],
    ]


def test_change_mode_changes_file_permissions(tmp_path: Path) -> None:
    file = tmp_path / "file"
    file.touch()
    csandbox.change_mode(str(file), "600", change_parent=False)
    assert file.stat().st_mode & 0o777 == 0o600


def test_cgrader_wrappers(monkeypatch: pytest.MonkeyPatch) -> None:
    grader = cgrader.CGrader.__new__(cgrader.CGrader)
    grader.path = ""
    run_command = Mock(return_value=("output", 0))
    change_mode = Mock()
    monkeypatch.setattr(cgrader, "run_command", run_command)
    monkeypatch.setattr(cgrader, "change_mode", change_mode)

    assert grader.run_command("command", "input", True, 2, {"A": "B"}) == "output"  # ruff: ignore[boolean-positional-value-in-call]
    assert grader.run_command("command", sandboxed=False) == "output"
    first_call, second_call = run_command.call_args_list
    assert first_call.args == ("command",)
    assert first_call.kwargs["stdin"] == "input"
    assert first_call.kwargs["sandboxed"] is True
    assert first_call.kwargs["timeout"] == 2
    assert first_call.kwargs["env"] == {"A": "B"}
    assert second_call.kwargs["sandboxed"] is False
    run_command.return_value = ("output", 7)
    assert grader.run_command("command") == "output"
    run_command.return_value = ("output", "timeout")
    assert grader.run_command("command") == "output\033[0m" + cgrader.TIMEOUT_MESSAGE
    run_command.return_value = ("output", "output_limit")
    assert (
        grader.run_command("command") == "output\033[0m" + cgrader.OUTPUT_LIMIT_MESSAGE
    )
    grader.change_mode("file", "755", False)  # ruff: ignore[boolean-positional-value-in-call]
    change_mode.assert_called_once_with("file", "755", change_parent=False)


def test_test_run_uses_command_status(monkeypatch: pytest.MonkeyPatch) -> None:
    grader = cgrader.CGrader.__new__(cgrader.CGrader)
    grader.path = ""
    grader.result = {"tests": [], "points": 0, "max_points": 0}
    run_command = Mock(return_value=(cgrader.TIMEOUT_MESSAGE, 0))
    monkeypatch.setattr(cgrader, "run_command", run_command)

    result = grader.test_run("command", size_limit=512)
    assert result.get("points") == 1
    assert result.get("message") == ""
    run_command.assert_called_once()
    assert run_command.call_args.args == (["command"],)
    assert run_command.call_args.kwargs["max_output_size"] == 512

    run_command.return_value = ("abcd", "timeout")
    result = grader.test_run(
        "command", timeout=0, size_limit=4, highlight_matches=True, exp_output="TIMEOUT"
    )
    assert result.get("points") == 0
    assert result.get("message", "").startswith("TIMEOUT:")
    assert (
        result.get("output")
        == "abcd\n(NO ENDING LINE BREAK)\033[0m" + cgrader.TIMEOUT_MESSAGE
    )

    run_command.return_value = ("hello", "output_limit")
    result = grader.test_run("command", size_limit=5)
    assert result.get("points") == 0
    assert result.get("message", "").startswith("TRUNCATED:")
    assert result.get("output", "").endswith(cgrader.OUTPUT_LIMIT_MESSAGE)
