import os
import select
import shlex
import signal
import subprocess
import time
from typing import Any, Literal

SB_USER = "sbuser"

CommandStatus = int | Literal["timeout", "output_limit", "error"]


def communicate(
    proc: subprocess.Popen[bytes],
    *,
    data: bytes | None,
    output: bytearray,
    deadline: float | None,
    max_output_size: int | None,
) -> Literal["eof", "timeout", "output_limit"]:
    """Writes `data` to the program input and reads the program output into
    `output` until the output is closed and the input is delivered or
    rejected, the deadline passes, or the output exceeds `max_output_size`
    bytes. The input is closed before returning."""
    assert proc.stdin is not None
    assert proc.stdout is not None
    stdout_fd = proc.stdout.fileno()
    poller = select.poll()
    poller.register(stdout_fd, select.POLLIN)
    output_open = True
    # Waiting on both pipes at once means a program that does not read all of
    # its input cannot block the output from being read.
    pending = memoryview(data or b"")
    if pending:
        poller.register(proc.stdin.fileno(), select.POLLOUT)
    else:
        proc.stdin.close()
    try:
        # A program can close its output before reading all of its input, so
        # the input is still delivered after the output reaches EOF.
        while output_open or pending:
            remaining = (
                None if deadline is None else ((deadline - time.monotonic()) * 1000)
            )
            if remaining is not None and remaining <= 0:
                return "timeout"
            # poll() takes its timeout in milliseconds.
            events = poller.poll(remaining)
            if not events:
                return "timeout"
            for fd, _ in events:
                if fd == stdout_fd:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        poller.unregister(fd)
                        output_open = False
                        continue
                    output += chunk
                    if max_output_size is not None and len(output) > max_output_size:
                        return "output_limit"
                else:
                    # A pipe reported as writable accepts PIPE_BUF bytes
                    # without blocking. Once the program stops reading its
                    # input, the pipe reports an error and the write fails.
                    try:
                        written = os.write(fd, pending[: select.PIPE_BUF])
                        pending = pending[written:]
                    except BrokenPipeError:
                        pending = pending[:0]
                    if not pending:
                        poller.unregister(fd)
                        proc.stdin.close()
        return "eof"
    finally:
        proc.stdin.close()


def run_command(
    command: str | list[str],
    *,
    stdin: Any | None = None,
    sandboxed: bool = True,
    timeout: float | None = None,
    env: dict[str, str] | None = None,
    max_output_size: int | None = None,
    path: str | None = None,
) -> tuple[str, CommandStatus]:
    if isinstance(command, str):
        command = shlex.split(command)
    if sandboxed:
        if path is None:
            path = "/cgrader:" + os.environ["PATH"]
        command = [
            "su",
            SB_USER,
            "-s",
            "/bin/bash",
            # Unlike -c, this keeps the command in the process group started
            # below, so it can be stopped together with any processes it starts.
            "--session-command",
            shlex.join(["PATH=" + path, *command]),
        ]

    try:
        proc = subprocess.Popen(
            command,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            # su discourages --session-command because the command then shares
            # the caller's terminal and can type into it. Starting su in a new
            # session avoids this, since that session has no terminal.
            start_new_session=True,
        )
    except Exception as exception:
        return str(exception), "error"
    if isinstance(stdin, bytearray):
        stdin = bytes(stdin)
    if stdin is not None and not isinstance(stdin, bytes):
        stdin = str(stdin).encode("utf-8")

    output = bytearray()
    deadline = None if timeout is None else time.monotonic() + timeout
    status = communicate(
        proc,
        data=stdin,
        output=output,
        deadline=deadline,
        max_output_size=max_output_size,
    )
    if status == "eof":
        try:
            proc.wait(
                timeout=None
                if deadline is None
                else max(deadline - time.monotonic(), 0)
            )
        except subprocess.TimeoutExpired:
            status = "timeout"
    if status != "eof":
        # Processes started by the command would otherwise keep running and
        # holding the output open after the command itself is killed.
        os.killpg(proc.pid, signal.SIGKILL)
    if status == "timeout":
        # Keep output that was written before the program was stopped.
        communicate(
            proc,
            data=None,
            output=output,
            deadline=time.monotonic() + 1,
            max_output_size=max_output_size,
        )
    assert proc.stdout is not None
    proc.stdout.close()
    exit_status = proc.wait()

    return (
        output[:max_output_size].decode("utf-8", "backslashreplace"),
        exit_status if status == "eof" else status,
    )


def change_mode(file: str, mode: str = "744", *, change_parent: bool = True) -> None:
    file = os.path.abspath(file)
    run_command(["chmod", mode, file], sandboxed=False)
    parent = os.path.dirname(file)
    # Ensure that all users can resolve the path name
    if change_parent and parent and not os.path.samefile(file, parent):
        change_mode(parent, "a+x")
