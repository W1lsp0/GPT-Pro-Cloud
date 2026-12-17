#!/usr/bin/env python3
"""Accept a paste from the gateway and put it on the X clipboard, then Ctrl+V."""
from __future__ import annotations

import os
import json
import re
import shlex
import shutil
import signal
import subprocess
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

PORT = 18790
MAX = 8 * 1024 * 1024

# /usr/bin/chromium is a wrapper; the live process on Debian/Ubuntu is
# /usr/lib/chromium/chromium. Matching only the wrapper leaves the old PID up
# (phoenix: CDP toggle wrote .gpc-cdp but Chrome kept the CDP-off process).
CHROMIUM_BIN = "/usr/lib/chromium/chromium"
# Exact argv entries that mark a Chromium process as this desk's browser.
# Never match a substring of the whole command line: "pkill -f
# --user-data-dir=..." is parsed as an option, and a substring match also
# kills unrelated shells.
CHROMIUM_KILL_PATTERNS = (
    "--user-data-dir=/config/chromium",
    "--user-data-dir=/config/chromium-web",
    "--user-data-dir=/config/gpc-probe-chromium",
)
LOCALE_RE = re.compile(r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$")
PENDING_PATH = "/config/.gpc-environment-pending"
KIND_PATH = "/config/.gpc-browser-kind"
HOLD_PATH = "/config/.gpc-browser-hold"
BLANK_PATH = "/config/.gpc-start-blank"
SITE_DATA_PATHS = (
    # Cookies / 登录态。Chromium 149 把 Cookie 库放在 Default/ 下（旧版本在
    # Default/Network/ 下），两条路径都列出，缺的会被忽略。
    "Default/Cookies",
    "Default/Cookies-journal",
    "Default/Network/Cookies",
    "Default/Network/Cookies-journal",
    "Default/Trust Tokens",
    "Default/Trust Tokens-journal",
    "Default/Network/Trust Tokens",
    "Default/Network/Trust Tokens-journal",
    "Default/History",
    "Default/History-journal",
    # 缓存
    "Default/Cache",
    "Default/Code Cache",
    "Default/GPUCache",
    "Default/DawnGraphiteCache",
    "Default/DawnWebGPUCache",
    "GrShaderCache",
    "ShaderCache",
    "GraphiteDawnCache",
    # 站点数据
    "Default/Service Worker",
    "Default/IndexedDB",
    "Default/Local Storage",
    "Default/Session Storage",
    "Default/WebStorage",
    "Default/databases",
    "Default/blob_storage",
    "Default/File System",
    "Default/shared_proto_db",
    "Default/SharedStorage",
    "Default/SharedStorage-wal",
    "Default/Platform Notifications",
    "Default/ClientCertificates",
    "Default/Extension State",
    "Default/Local Extension Settings",
    "Default/Shared Dictionary",
)


def write_optional(path: str, value: str) -> None:
    if not value:
        try:
            os.remove(path)
        except FileNotFoundError:
            pass
        return
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(value + "\n")
    os.replace(tmp, path)


def read_optional(path: str, fallback: str = "") -> str:
    try:
        with open(path, "r", encoding="utf-8") as f:
            return f.readline().strip()
    except OSError:
        return fallback


def read_json(path: str) -> dict[str, object]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            value = json.load(f)
        return value if isinstance(value, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def write_json_optional(path: str, value: dict[str, object] | None) -> None:
    if not value:
        try:
            os.remove(path)
        except FileNotFoundError:
            pass
        return
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(value, f, separators=(",", ":"))
    os.replace(tmp, path)


def parse_browser_profile(profile: object) -> tuple[str, str, dict[str, object] | None]:
    if not isinstance(profile, dict):
        raise ValueError("invalid profile")
    timezone = str(profile.get("timezone", "")).strip()
    locale = str(profile.get("locale", "")).strip()
    if len(timezone) > 64 or len(locale) > 35:
        raise ValueError("profile field too long")
    if timezone:
        ZoneInfo(timezone)
    if locale and not LOCALE_RE.fullmatch(locale):
        raise ValueError("invalid locale")
    latitude_raw = profile.get("latitude")
    longitude_raw = profile.get("longitude")
    location = None
    if latitude_raw is not None or longitude_raw is not None:
        latitude = float(latitude_raw)
        longitude = float(longitude_raw)
        accuracy = float(profile.get("accuracy") or 50000)
        if not -90 <= latitude <= 90 or not -180 <= longitude <= 180:
            raise ValueError("invalid coordinates")
        if not 1000 <= accuracy <= 200000:
            raise ValueError("invalid accuracy")
        location = {
            "latitude": latitude,
            "longitude": longitude,
            "accuracy": accuracy,
        }
    return timezone, locale, location


def write_browser_profile(timezone: str, locale: str, location: dict[str, object] | None) -> None:
    write_optional("/config/.gpc-timezone", timezone)
    write_optional("/config/.gpc-locale", locale)
    write_json_optional("/config/.gpc-location", location)


def normalized_proxy(raw: object) -> str:
    proxy = str(raw or "").strip()
    if len(proxy) > 512:
        raise ValueError("proxy field too long")
    for loop in ("127.0.0.1", "localhost", "[::1]"):
        proxy = proxy.replace(loop, "host.docker.internal")
    return proxy


def write_proxy_override(proxy: str) -> None:
    write_optional("/config/.gpc-proxy-override", proxy)


def process_args(pid: str) -> list[str]:
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            args = [part.decode("utf-8", "replace") for part in f.read().split(b"\0") if part]
    except OSError:
        return []
    # KasmVNC's process supervisor may expose Chromium's complete command as
    # one cmdline field instead of the usual NUL-separated argv.
    if len(args) == 1 and args[0].startswith("/usr/lib/chromium/chromium "):
        try:
            return shlex.split(args[0])
        except ValueError:
            return args
    return args


def process_env(pid: str) -> dict[str, str]:
    try:
        with open(f"/proc/{pid}/environ", "rb") as f:
            entries = f.read().split(b"\0")
    except OSError:
        return {}
    out: dict[str, str] = {}
    for entry in entries:
        key, sep, value = entry.partition(b"=")
        if sep:
            out[key.decode("utf-8", "replace")] = value.decode("utf-8", "replace")
    return out


def renderer_is_sandboxed() -> bool:
    try:
        pids = os.listdir("/proc")
    except OSError:
        return False
    for pid in pids:
        if not pid.isdigit():
            continue
        args = process_args(pid)
        command = " ".join(args)
        if not command.startswith("/usr/lib/chromium/chromium ") or not re.search(
            r"(?:^|\s)--type=renderer(?:\s|$)", command
        ):
            continue
        try:
            with open(f"/proc/{pid}/status", "r", encoding="utf-8") as f:
                status = f.read()
        except OSError:
            continue
        uid = re.search(r"^Uid:\s+\d+\s+(\d+)", status, re.MULTILINE)
        nnp = re.search(r"^NoNewPrivs:\s+(\d+)", status, re.MULTILINE)
        seccomp = re.search(r"^Seccomp:\s+(\d+)", status, re.MULTILINE)
        if uid and uid.group(1) != "0" and nnp and nnp.group(1) == "1" and seccomp and seccomp.group(1) == "2":
            return True
    return False


def browser_kind() -> str:
    return "chatgpt"


def profile_dir(kind: str) -> str:
    # Every desk has one complete Chromium Profile. ChatGPT is only its
    # default landing page and never changes the Profile directory.
    return "/config/chromium"


def browser_runtime() -> dict[str, object]:
    browser_pid = ""
    args: list[str] = []
    kind = browser_kind()
    main_dir = profile_dir(kind)
    try:
        pids = os.listdir("/proc")
    except OSError:
        pids = []
    for pid in pids:
        if not pid.isdigit():
            continue
        candidate = process_args(pid)
        if not candidate or not any(
            arg in (f"--user-data-dir={main_dir}", "--user-data-dir=/config/gpc-probe-chromium")
            for arg in candidate
        ):
            continue
        if any(arg.startswith("--type=") for arg in candidate):
            continue
        browser_pid, args = pid, candidate
        break

    running = bool(browser_pid)
    proc_env = process_env(browser_pid) if running else {}
    timezone_path = "/config/.gpc-timezone"
    locale_path = "/config/.gpc-locale"
    location_path = "/config/.gpc-location"
    environment_pending = os.path.isfile(PENDING_PATH)
    timezone_configured = os.path.isfile(timezone_path) and bool(read_optional(timezone_path))
    locale_configured = os.path.isfile(locale_path) and bool(read_optional(locale_path))
    timezone = read_optional(timezone_path, proc_env.get("TZ", os.environ.get("TZ", "UTC")))
    locale = read_optional(locale_path, os.environ.get("BROWSER_LOCALE", "en-US"))
    for arg in args:
        if arg.startswith("--lang="):
            locale = arg.split("=", 1)[1]
            break
    no_sandbox_flag = any(arg in ("--no-sandbox", "--disable-setuid-sandbox") for arg in args)
    proxy_configured = any(arg.startswith("--proxy-server=") and arg != "--proxy-server=" for arg in args)
    location = read_json(location_path)
    location_configured = (
        isinstance(location.get("latitude"), (int, float))
        and isinstance(location.get("longitude"), (int, float))
    )
    preferences = read_json(f"{main_dir}/Default/Preferences")
    webrtc_preferences = preferences.get("webrtc", {})
    webrtc_policy_configured = (
        isinstance(webrtc_preferences, dict)
        and webrtc_preferences.get("ip_handling_policy") == "disable_non_proxied_udp"
        and webrtc_preferences.get("multiple_routes_enabled") is False
        and webrtc_preferences.get("nonproxied_udp_enabled") is False
    )
    privacy_extension_path = "/config/gpc-location-extension/privacy.js"
    privacy_extension_configured = (
        os.path.isfile(privacy_extension_path)
        and os.path.getsize(privacy_extension_path) > 0
    )
    return {
        "schema": 1,
        "chromiumRunning": running,
        "environmentPending": environment_pending,
        "browserKind": kind,
        "proxyConfigured": proxy_configured,
        "configured": {
            "timezone": timezone_configured,
            "locale": locale_configured,
            "location": location_configured,
        },
        "effective": {
            "timezone": timezone,
            "locale": locale,
            "latitude": location.get("latitude") if location_configured else None,
            "longitude": location.get("longitude") if location_configured else None,
            "accuracy": location.get("accuracy") if location_configured else None,
        },
        "protections": {
            "persistentProfile": any(arg == f"--user-data-dir={main_dir}" for arg in args),
            "sandbox": running and not no_sandbox_flag and renderer_is_sandboxed(),
            "webrtcLeakMitigation": (
                any(arg == "--force-webrtc-ip-handling-policy=disable_non_proxied_udp" for arg in args)
                and any(arg == "--load-extension=/config/gpc-location-extension" for arg in args)
                and webrtc_policy_configured
                and privacy_extension_configured
            ),
            "quicDisabled": any(arg == "--disable-quic" for arg in args),
            "locationOverride": any(
                arg == "--load-extension=/config/gpc-location-extension" for arg in args
            ) and location_configured,
        },
    }


def chromium_processes() -> list[tuple[str, list[str]]]:
    """This desk's Chromium processes as (pid, argv).

    argv[0] must be the browser binary and one of the arguments must be one of
    our profile directories.
    """
    try:
        entries = os.listdir("/proc")
    except OSError:
        return []
    found = []
    for pid in entries:
        if not pid.isdigit():
            continue
        args = process_args(pid)
        if not args:
            continue
        first = args[0]
        if first != CHROMIUM_BIN and not first.startswith(CHROMIUM_BIN + " "):
            continue
        if any(arg in CHROMIUM_KILL_PATTERNS for arg in args):
            found.append((pid, args))
    return found


def kill_chromium() -> None:
    """Ask every Chromium process of this desk to exit."""
    for pid, _ in chromium_processes():
        try:
            os.kill(int(pid), signal.SIGTERM)
        except (OSError, ValueError):
            pass


def stop_chromium(timeout: float = 20.0) -> bool:
    """SIGTERM, then SIGKILL the stragglers. True when no browser process is left."""
    kill_chromium()
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not chromium_processes():
            return True
        time.sleep(0.25)
    for pid, _ in chromium_processes():
        try:
            os.kill(int(pid), signal.SIGKILL)
        except (OSError, ValueError):
            pass
    deadline = time.time() + 5.0
    while time.time() < deadline:
        if not chromium_processes():
            return True
        time.sleep(0.25)
    return not chromium_processes()


def write_json_atomic(path: str, value: object) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(value, f, separators=(",", ":"))
    os.replace(tmp, path)


def prevent_session_restore(kind: str) -> None:
    """Keep the next launch from reopening the pages that were open before a reset.

    Only the startup preference changes; everything else in Preferences stays.
    A file that is missing or cannot be parsed is left exactly as it is: it
    also holds the WebRTC policy, the language and the extension settings.
    """
    path = f"{profile_dir(kind)}/Default/Preferences"
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, json.JSONDecodeError):
        return
    if not isinstance(data, dict):
        return
    session = data.get("session")
    if not isinstance(session, dict):
        session = {}
    session["restore_on_startup"] = 1  # 1 = new tab page
    session.pop("startup_urls", None)
    data["session"] = session
    try:
        write_json_atomic(path, data)
    except OSError as error:
        print(f"gpc-clipd could not update startup preference: {error}", flush=True)


def reset_browser(mode: str) -> tuple[bool, list[str]]:
    """Stop the browser; for a hard reset also wipe site data while nothing runs.

    A launch that was already in flight can start a new browser right after
    the first stop, so a wipe is redone when a process reappears. Returns
    (stopped, leftovers): leftovers are site-data paths that could not be
    removed, which only a hard reset can produce.
    """
    for _ in range(3):
        if not stop_chromium():
            return False, []
        if not chromium_processes():
            prevent_session_restore(browser_kind())
            if mode != "hard":
                return True, []
            left = wipe_site_data(browser_kind())
            if not chromium_processes():
                return True, left
    return False, []


def hold_browser(seconds: int = 180) -> None:
    """autostart waits while this file exists and has not expired."""
    write_optional(HOLD_PATH, str(int(time.time()) + seconds))


def release_browser() -> None:
    try:
        os.remove(HOLD_PATH)
    except FileNotFoundError:
        pass


def clear_blank_start() -> None:
    """A complete environment was applied: the browser may open its start page again."""
    try:
        os.remove(BLANK_PATH)
    except FileNotFoundError:
        pass


def wipe_site_data(kind: str) -> list[str]:
    """Hard reset: remove cookies, caches and site storage of the main profile.

    Keeps Preferences / Local State / Extensions so the fixed environment and
    the location extension stay intact. Only called while Chromium is stopped.
    Returns the paths that are still there afterwards, so an incomplete wipe
    is reported instead of passing for a clean reset.
    """
    base = profile_dir(kind)
    left: list[str] = []
    for rel in SITE_DATA_PATHS:
        path = os.path.normpath(os.path.join(base, rel))
        if not path.startswith(base + os.sep):
            continue
        if os.path.isdir(path) and not os.path.islink(path):
            shutil.rmtree(path, ignore_errors=True)
        else:
            try:
                os.remove(path)
            except OSError:
                pass
        if os.path.lexists(path):
            left.append(rel)
    return left


def display() -> str:
    d = os.environ.get("DISPLAY")
    if d:
        return d
    try:
        xs = sorted(n for n in os.listdir("/tmp/.X11-unix") if n.startswith("X"))
    except FileNotFoundError:
        xs = []
    if xs:
        return ":" + xs[0][1:]
    return ":1"


def env() -> dict[str, str]:
    out = os.environ.copy()
    out["DISPLAY"] = display()
    for p in ("/config/.Xauthority", os.path.expanduser("~/.Xauthority")):
        if os.path.exists(p):
            out["XAUTHORITY"] = p
            break
    return out


def ime_state() -> dict[str, bool]:
    try:
        result = subprocess.run(
            ["fcitx5-remote"],
            capture_output=True,
            text=True,
            env=env(),
            timeout=3,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return {"available": False, "active": False}
    state = result.stdout.strip()
    return {"available": state in ("1", "2"), "active": state == "2"}


def set_ime(mode: str) -> dict[str, bool]:
    before = ime_state()
    if not before["available"]:
        return before
    action = {"on": "-o", "off": "-c", "toggle": "-t"}.get(mode)
    if not action:
        raise ValueError("invalid input method mode")
    try:
        subprocess.run(
            ["fcitx5-remote", action],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env(),
            timeout=3,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return {"available": False, "active": False}
    time.sleep(0.05)
    return ime_state()


def send_json(handler: BaseHTTPRequestHandler, status: int, payload: object) -> None:
    data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Content-Length", str(len(data)))
    handler.end_headers()
    handler.wfile.write(data)


def clip_out() -> tuple[str, bytes]:
    e = env()
    targets = subprocess.run(
        ["xclip", "-selection", "clipboard", "-t", "TARGETS", "-o"],
        capture_output=True,
        env=e,
        timeout=3,
        check=False,
    ).stdout.decode("utf-8", "replace")
    if "image/png" in targets or "image/jpeg" in targets:
        mime = "image/png" if "image/png" in targets else "image/jpeg"
        img = subprocess.run(
            ["xclip", "-selection", "clipboard", "-t", mime, "-o"],
            capture_output=True,
            env=e,
            timeout=5,
            check=False,
        ).stdout
        if img:
            return mime, img
    text = subprocess.run(
        ["xclip", "-selection", "clipboard", "-o"],
        capture_output=True,
        env=e,
        timeout=3,
        check=False,
    ).stdout
    return "text/plain; charset=utf-8", text


def grab() -> tuple[str, bytes]:
    e = env()
    subprocess.run(
        ["xdotool", "key", "--clearmodifiers", "ctrl+c"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=e,
        check=False,
        timeout=5,
    )
    time.sleep(0.12)
    return clip_out()


def clip_in(data: bytes, mime: str) -> None:
    e = env()
    for p in ("/config/.Xauthority", os.path.expanduser("~/.Xauthority")):
        if os.path.exists(p):
            e["XAUTHORITY"] = p
            break
    # Chromium reads UTF8_STRING / default targets, not text/plain.
    if mime.startswith("image/"):
        clip = ["xclip", "-selection", "clipboard", "-t", mime, "-i"]
    else:
        clip = ["xclip", "-selection", "clipboard", "-i"]
    subprocess.run(
        clip,
        input=data,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=e,
        check=False,
        timeout=5,
    )
    subprocess.run(
        ["xdotool", "key", "--clearmodifiers", "ctrl+v"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=e,
        check=False,
        timeout=5,
    )


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path.rstrip("/") == "/ime":
            send_json(self, 200, ime_state())
            return
        if self.path.rstrip("/") == "/browser-profile":
            data = json.dumps(browser_runtime(), separators=(",", ":")).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        mime, data = clip_out()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        if self.path.rstrip("/") not in ("", "/ime", "/browser-kind", "/browser-reset", "/browser-profile", "/proxy-environment", "/proxy", "/cdp", "/grab"):
            # Never fall through to the clipboard paste handler on a typo.
            self.send_response(404)
            self.end_headers()
            return
        if self.path.rstrip("/") == "/ime":
            try:
                n = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                n = 0
            if n > 32:
                self.send_response(413)
                self.end_headers()
                return
            mode = self.rfile.read(n).decode("utf-8", "replace").strip().lower() if n else "toggle"
            try:
                state = set_ime(mode or "toggle")
            except ValueError:
                send_json(self, 400, {"error": "invalid input method mode"})
                return
            send_json(self, 200 if state["available"] else 503, state)
            return
        if self.path.rstrip("/") == "/browser-kind":
            try:
                n = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                n = 0
            if n < 0 or n > 32:
                self.send_response(413 if n > 32 else 400)
                self.end_headers()
                return
            raw = self.rfile.read(n).decode("utf-8", "replace").strip().lower() if n else ""
            # Kept as a compatibility endpoint for older gateways. Switching
            # websites never changes the Profile or restarts Chromium.
            print("gpc-clipd browser kind switch ignored; unified Profile", flush=True)
            self.send_response(204)
            self.end_headers()
            return
        if self.path.rstrip("/") == "/browser-reset":
            try:
                n = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                n = 0
            if n < 0 or n > 256:
                self.send_response(413 if n > 256 else 400)
                self.end_headers()
                return
            try:
                payload = json.loads(self.rfile.read(n).decode("utf-8")) if n else {}
                if not isinstance(payload, dict):
                    raise ValueError("invalid payload")
                mode = str(payload.get("mode") or "restart").strip().lower()
                if mode not in ("restart", "hard"):
                    raise ValueError("invalid mode")
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
                self.send_response(400)
                self.end_headers()
                return
            kind = browser_kind()
            hold_browser()
            stopped, left = reset_browser(mode)
            if stopped:
                # Stay on a blank page: after a reset nothing is requested until
                # the user opens a site, so no cookie or cache is touched.
                write_optional(BLANK_PATH, "1")
            release_browser()
            print(
                f"gpc-clipd browser reset mode={mode} kind={kind} stopped={int(stopped)} left={len(left)}",
                flush=True,
            )
            if not stopped:
                # Nothing was replaced: the gateway may keep its connections.
                send_json(self, 503, {"error": "browser did not stop", "browserReplaced": False})
                return
            if left:
                # The browser is back on a blank page, but the profile is not
                # clean. The old browser is gone, so the gateway must drop
                # whatever still points at it.
                send_json(self, 503, {"error": "部分站点数据没能清除", "browserReplaced": True})
                return
            self.send_response(204)
            self.end_headers()
            return
        if self.path.rstrip("/") == "/browser-profile":
            try:
                n = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                n = 0
            if n <= 0 or n > 1024:
                self.send_response(413 if n > 1024 else 400)
                self.end_headers()
                return
            try:
                profile = json.loads(self.rfile.read(n).decode("utf-8"))
                timezone, locale, location = parse_browser_profile(profile)
            except (
                UnicodeDecodeError,
                json.JSONDecodeError,
                AttributeError,
                TypeError,
                ValueError,
                OverflowError,
                ZoneInfoNotFoundError,
            ):
                self.send_response(400)
                self.end_headers()
                return
            write_browser_profile(timezone, locale, location)
            if location is not None:
                write_optional(PENDING_PATH, "")
                clear_blank_start()
            print(
                f"gpc-clipd browser profile timezone={timezone or '(default)'} "
                f"locale={locale or '(default)'} location={'configured' if location else '(default)'}",
                flush=True,
            )
            kill_chromium()
            self.send_response(204)
            self.end_headers()
            return
        if self.path.rstrip("/") == "/proxy-environment":
            try:
                n = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                n = 0
            if n <= 0 or n > 2048:
                self.send_response(413 if n > 2048 else 400)
                self.end_headers()
                return
            try:
                payload = json.loads(self.rfile.read(n).decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError("invalid payload")
                proxy = normalized_proxy(payload.get("proxy"))
                timezone, locale, location = parse_browser_profile(payload.get("browserProfile", {}))
                pending = payload.get("pending") is True
                if pending and (not proxy or timezone or locale or location is not None):
                    raise ValueError("pending transition must contain only a proxy")
                if not pending and proxy and location is None:
                    raise ValueError("configured proxy requires a complete location")
            except (
                UnicodeDecodeError,
                json.JSONDecodeError,
                AttributeError,
                TypeError,
                ValueError,
                OverflowError,
                ZoneInfoNotFoundError,
            ):
                self.send_response(400)
                self.end_headers()
                return
            write_proxy_override(proxy)
            write_browser_profile(timezone, locale, location)
            write_optional(PENDING_PATH, "1" if pending else "")
            if not pending:
                clear_blank_start()
            print(
                f"gpc-clipd proxy environment proxy={'configured' if proxy else 'default'} "
                f"state={'pending' if pending else 'ready'}",
                flush=True,
            )
            kill_chromium()
            self.send_response(204)
            self.end_headers()
            return
        if self.path.rstrip("/") == "/proxy":
            # 面板按账号改代理：写 override 文件（回环改写成 host.docker.internal），
            # 杀掉 Chromium 让 autostart 用新代理重启。空 body = 强制直连。
            try:
                n = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                n = 0
            if n > 512:
                self.send_response(413)
                self.end_headers()
                return
            raw = normalized_proxy(self.rfile.read(n).decode("utf-8", "replace") if n else "")
            write_proxy_override(raw)
            write_browser_profile("", "", None)
            write_optional(PENDING_PATH, "1" if raw else "")
            if not raw:
                clear_blank_start()
            print(f"gpc-clipd proxy override={'configured' if raw else 'default'}", flush=True)
            kill_chromium()
            self.send_response(204)
            self.end_headers()
            return
        if self.path.rstrip("/") == "/cdp":
            # 面板按账号开关多人分屏：写 /config/.gpc-cdp，杀掉 Chromium，
            # autostart 下一轮按开关带或不带 remote-debugging-* 并启停 cdp-fwd。
            try:
                n = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                n = 0
            if n > 32:
                self.send_response(413)
                self.end_headers()
                return
            raw = self.rfile.read(n).decode("utf-8", "replace").strip().lower() if n else ""
            on = raw in ("1", "true", "on", "yes")
            path = "/config/.gpc-cdp"
            with open(path, "w", encoding="utf-8") as f:
                f.write("1\n" if on else "0\n")
            print(f"gpc-clipd cdp enable={int(on)}", flush=True)
            kill_chromium()
            self.send_response(204)
            self.end_headers()
            return
        if self.path.rstrip("/") == "/grab":
            mime, data = grab()
            print(f"gpc-clipd grab mime={mime} bytes={len(data)}", flush=True)
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        try:
            n = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            n = 0
        if n <= 0 or n > MAX:
            self.send_response(413 if n > MAX else 400)
            self.end_headers()
            return
        body = self.rfile.read(n)
        mime = (self.headers.get("Content-Type") or "text/plain").split(";")[0].strip()
        target = mime if mime.startswith("image/") else "text/plain"
        print(f"gpc-clipd paste mime={target} bytes={len(body)}", flush=True)
        clip_in(body, target)
        self.send_response(204)
        self.end_headers()

    def log_message(self, *_args) -> None:
        return


if __name__ == "__main__":
    HTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
