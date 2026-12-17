#!/usr/bin/env python3
"""Send a prompt and local files to the ChatGPT conversation open in GPT-Pro Cloud."""

from __future__ import annotations

import argparse
import base64
import getpass
import json
import mimetypes
import os
from pathlib import Path
import re
import ssl
import sys
import time
from http.cookiejar import CookieJar
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import HTTPCookieProcessor, HTTPSHandler, Request, build_opener


MAX_FILES = 8
MAX_FILE_BYTES = 12 * 1024 * 1024
DEFAULT_BASE_URL = os.environ.get("GPT_PRO_URL", "http://127.0.0.1:36090")
DEFAULT_USERNAME = os.environ.get("GPT_PRO_USERNAME", "admin")
DEFAULT_PASSWORD = os.environ.get("GPT_PRO_PASSWORD", "")
CONVERSATION_PATH_RE = re.compile(r"^/(?:g/[^/]+/)?c/([A-Za-z0-9_-]{8,128})/?$")


class ApiError(RuntimeError):
    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


class GptProClient:
    def __init__(self, base_url: str, *, insecure: bool = False, ca_file: str | None = None) -> None:
        parsed = urlsplit(base_url if "://" in base_url else f"https://{base_url}")
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("Invalid GPT-Pro Cloud URL")
        path = parsed.path.rstrip("/")
        self.base_url = urlunsplit((parsed.scheme, parsed.netloc, path, "", ""))

        context = ssl.create_default_context(cafile=ca_file)
        if insecure:
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
        self.opener = build_opener(HTTPCookieProcessor(CookieJar()), HTTPSHandler(context=context))

    def request(self, path: str, *, method: str = "GET", body: dict | None = None, timeout: float = 60) -> dict:
        data = None
        headers = {"Accept": "application/json", "User-Agent": "gpt-pro-cloud-ask/1"}
        if body is not None:
            data = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = Request(f"{self.base_url}{path}", data=data, headers=headers, method=method)
        try:
            with self.opener.open(request, timeout=timeout) as response:
                raw = response.read().decode("utf-8", errors="replace")
                return json.loads(raw) if raw else {}
        except HTTPError as error:
            raw = error.read().decode("utf-8", errors="replace")
            try:
                payload = json.loads(raw)
                message = payload.get("error") or raw
            except json.JSONDecodeError:
                message = raw or error.reason
            raise ApiError(str(message), error.code) from error
        except URLError as error:
            raise ApiError(f"Cannot connect to GPT-Pro Cloud: {error.reason}") from error

    def login(self, username: str, password: str) -> None:
        self.request("/api/login", method="POST", body={"username": username, "password": password})

    def logout(self) -> None:
        try:
            self.request("/api/logout", method="POST", body={}, timeout=15)
        except ApiError:
            pass


def load_prompt(args: argparse.Namespace) -> str:
    if args.prompt is not None:
        prompt = args.prompt
    elif args.prompt_file is not None:
        if args.prompt_file == "-":
            prompt = sys.stdin.read()
        else:
            prompt = Path(args.prompt_file).expanduser().read_text(encoding="utf-8")
    elif sys.stdin.isatty():
        prompt = input("Prompt: ")
    else:
        prompt = sys.stdin.read()
    if not prompt.strip():
        raise ValueError("Prompt is empty")
    return prompt


def load_files(paths: list[str]) -> list[dict[str, str]]:
    if len(paths) > MAX_FILES:
        raise ValueError(f"At most {MAX_FILES} files are allowed")
    total = 0
    files: list[dict[str, str]] = []
    for raw_path in paths:
        path = Path(raw_path).expanduser()
        if not path.is_file():
            raise ValueError(f"File does not exist: {path}")
        size = path.stat().st_size
        if size <= 0:
            raise ValueError(f"File is empty: {path}")
        total += size
        if total > MAX_FILE_BYTES:
            raise ValueError("Total attachment size must be 12MB or less")
        mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        files.append(
            {
                "name": path.name,
                "mime": mime,
                "data": base64.b64encode(path.read_bytes()).decode("ascii"),
            }
        )
    return files


def atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_text(text.rstrip() + "\n", encoding="utf-8")
    temporary.chmod(0o600)
    os.replace(temporary, path)


def normalize_conversation_url(value: str | None) -> str | None:
    raw = (value or "").strip()
    if not raw:
        return None
    parsed = urlsplit(raw)
    if parsed.scheme != "https" or (parsed.hostname or "").lower() not in {"chatgpt.com", "www.chatgpt.com"}:
        raise ValueError("Conversation URL must be https://chatgpt.com/c/<conversation-id>")
    if parsed.port not in {None, 443}:
        raise ValueError("Conversation URL must use the default HTTPS port")
    if parsed.username or parsed.password:
        raise ValueError("Conversation URL must not contain credentials")
    match = CONVERSATION_PATH_RE.fullmatch(parsed.path)
    if not match:
        raise ValueError("Conversation URL must be https://chatgpt.com/c/<conversation-id>")
    return f"https://chatgpt.com/c/{match.group(1)}"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Send a question and files to the ChatGPT conversation currently open in GPT-Pro Cloud.",
    )
    parser.add_argument("--url", default=DEFAULT_BASE_URL, help="GPT-Pro Cloud URL")
    parser.add_argument("--username", default=DEFAULT_USERNAME, help="Panel username")
    parser.add_argument(
        "--password",
        default=DEFAULT_PASSWORD,
        help="Panel password",
    )
    parser.add_argument("--desk", default=os.environ.get("GPT_PRO_DESK", "a"), help="Desk ID, default: a")
    target = parser.add_mutually_exclusive_group()
    target.add_argument(
        "--conversation-url",
        help="Target ChatGPT conversation URL; enables concurrent background conversations",
    )
    target.add_argument("--conversation-id", help="ChatGPT conversation ID shown above the workspace")
    target.add_argument("--workspace-id", help="Window ID shown above the workspace; also works for a new chat")
    parser.add_argument("--list", action="store_true", help="List your open windows and ChatGPT conversation IDs without sending")
    prompt = parser.add_mutually_exclusive_group()
    prompt.add_argument("--prompt", help="Question text")
    prompt.add_argument("--prompt-file", help="UTF-8 question file, or - for stdin")
    parser.add_argument("--file", action="append", default=[], help="Attachment path; repeat for multiple files")
    parser.add_argument("--output", help="Local answer file; defaults to a conversation-specific name")
    parser.add_argument("--timeout", type=int, default=900, help="Answer timeout in seconds (30-1800)")
    parser.add_argument("--poll", type=float, default=2.0, help="Polling interval in seconds")
    parser.add_argument(
        "--replace-draft",
        action="store_true",
        help="Clear an existing draft/attachments before sending; default is to stop safely",
    )
    tls = parser.add_mutually_exclusive_group()
    tls.add_argument("--ca-file", help="Custom CA certificate bundle")
    tls.add_argument("--insecure", action="store_true", help="Disable TLS verification (not recommended)")
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    if not args.url:
        parser.error("--url or GPT_PRO_URL is required")
    if not 30 <= args.timeout <= 1800:
        parser.error("--timeout must be between 30 and 1800")
    if args.poll < 0.5:
        parser.error("--poll must be at least 0.5 seconds")
    if not args.password:
        args.password = getpass.getpass("GPT-Pro Cloud password: ")

    try:
        if not re.fullmatch(r"[a-z0-9-]+", args.desk):
            raise ValueError("Invalid desk ID")
        if args.workspace_id and not re.fullmatch(r"[A-Za-z0-9_-]{8,80}", args.workspace_id):
            raise ValueError("Invalid workspace ID")
        if args.conversation_id:
            if not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", args.conversation_id):
                raise ValueError("Invalid conversation ID")
            args.conversation_url = f"https://chatgpt.com/c/{args.conversation_id}"
        conversation_url = normalize_conversation_url(args.conversation_url)
        prompt = "" if args.list else load_prompt(args)
        files = [] if args.list else load_files(args.file)
        client = GptProClient(args.url, insecure=args.insecure, ca_file=args.ca_file)
        print(f"Logging in as {args.username}...", file=sys.stderr)
        client.login(args.username, args.password)
        try:
            if args.list:
                result = client.request(f"/api/desks/{args.desk}/workspaces")
                print(json.dumps(result.get("workspaces", []), ensure_ascii=False, indent=2))
                return 0
            payload = {
                "prompt": prompt,
                "files": files,
                "timeoutSeconds": args.timeout,
                "replaceDraft": args.replace_draft,
                "conversationUrl": conversation_url or "",
                "workspaceId": args.workspace_id or "",
            }
            created = client.request(
                f"/api/desks/{args.desk}/automation",
                method="POST",
                body=payload,
                timeout=300,
            )
            job = created.get("job") or {}
            job_id = job.get("id")
            if not job_id:
                raise ApiError("Server did not return an automation job ID")

            deadline = time.monotonic() + args.timeout + 180
            previous_status = None
            while time.monotonic() < deadline:
                current = client.request(f"/api/desks/{args.desk}/automation/{job_id}", timeout=30).get("job") or {}
                status = current.get("status")
                if status != previous_status:
                    print(f"Job {job_id}: {status}", file=sys.stderr)
                    previous_status = status
                if status == "completed":
                    result = current.get("result") or {}
                    answer = result.get("answer")
                    if not isinstance(answer, str) or not answer.strip():
                        raise ApiError("ChatGPT completed without a text answer")
                    result_url = normalize_conversation_url(result.get("conversationUrl")) or conversation_url
                    output_id = result_url.rsplit("/", 1)[-1] if result_url else args.workspace_id
                    default_output = f"chatgpt-answer-{output_id}.md" if output_id else "chatgpt-answer.md"
                    output = Path(args.output or default_output).expanduser()
                    atomic_write(output, answer)
                    print(str(output.resolve()))
                    if result.get("conversationUrl"):
                        print(f"Conversation: {result['conversationUrl']}", file=sys.stderr)
                    return 0
                if status == "failed":
                    raise ApiError(current.get("error") or "Automation job failed")
                time.sleep(args.poll)
            raise ApiError("Timed out while polling the automation job")
        finally:
            client.logout()
    except (ApiError, OSError, ValueError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
