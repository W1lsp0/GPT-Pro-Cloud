<div align="center">

<img src="assets/hero.svg" alt="GPT-Pro Cloud — your signed-in ChatGPT Pro, served from your own machine" width="100%">

# GPT-Pro Cloud — One Pro seat, every device on the team.

[![Docker](https://img.shields.io/badge/docker-compose-2496ED?style=flat-square&logo=docker&logoColor=white)](docker-compose.yml)
[![Node.js](https://img.shields.io/badge/node.js-22-339933?style=flat-square&logo=nodedotjs&logoColor=white)](gateway/)
[![Chromium](https://img.shields.io/badge/chromium-tab_seats-4587F3?style=flat-square&logo=googlechrome&logoColor=white)](docker/)
[![KasmVNC](https://img.shields.io/badge/kasmvnc-web_desktop-5257CF?style=flat-square)](https://kasmweb.com/kasmvnc)
[![Self-hosted](https://img.shields.io/badge/self--hosted-yes-178F5F?style=flat-square)](Deploy.md)
[![License](https://img.shields.io/badge/license-MIT-1a1a18?style=flat-square)](LICENSE)

**English** | [简体中文](README.zh-CN.md)

</div>

---

GPT-Pro Cloud is a Docker gateway and browser desktop for running signed-in ChatGPT sessions on a machine you control. It is for individuals and small teams that need one Pro seat reachable from every device, with no client to install and no second login.

> **Disclaimer** — sharing a ChatGPT account between people may violate OpenAI's terms and policies. This repository only provides a self-hosting mechanism; whether and how you use it, and all consequences, are your own responsibility and unrelated to this repository.

<img src="assets/screenshot-home.jpg" alt="The account picker showing account cards with live presence, tab-seat usage and the admin entry" width="100%">

Each account gets its own Chromium with a persistent profile. One gateway serves the login, the account picker, team management and the remote desktop — entirely in the browser.

The assigned member receives three page slots in the browser environment through independent workspaces. Legacy full-desktop VNC remains exclusive. DevTools is not published to the host, and its network forwarder only accepts the gateway.

## Install

Runs on Docker Compose (a Linux server; Docker Desktop on macOS or Windows), roughly 1 GB of RAM per account.

This repository is public. `./scripts/up.sh` **pulls** the published GHCR images (`ghcr.io/jingxuankang/gpt-pro-cloud-gateway:latest` and `ghcr.io/jingxuankang/gpt-pro-cloud-desktop:latest`) and starts the stack — it does not `--build` on your machine.

```bash
git clone https://github.com/JingxuanKang/GPT-Pro-Cloud.git
cd GPT-Pro-Cloud
cp .env.example .env
./scripts/up.sh
```

Or fetch compose only and pull the same public images:

```bash
mkdir gpt-pro-cloud && cd gpt-pro-cloud
curl -fsSLO https://raw.githubusercontent.com/JingxuanKang/GPT-Pro-Cloud/main/docker-compose.yml
curl -fsSLo .env.example https://raw.githubusercontent.com/JingxuanKang/GPT-Pro-Cloud/main/.env.example
cp .env.example .env
docker compose pull && docker compose up -d
```

If pull fails (images not published yet), build locally with `docker compose up -d --build`, or wait for the publish workflow on `main`.

Private access: a LAN or a VPN such as Tailscale (plain HTTP). Public access: a Cloudflare Tunnel after the administrator exists — [Public access](#public-access).

## Quick start

Open `http://127.0.0.1:36090` (or the LAN / VPN host) — the first visit walks you through creating the administrator account (or pre-seed it with `AUTH_PASSWORD` in `.env` for automated deployments). Then open each account card once and log in to ChatGPT inside the desk; that ChatGPT login is a one-time step you do yourself — it is not automated. The profile survives restarts.

After that, any device on the same private network opens the same URL and lands in the signed-in session. Finish the administrator on localhost or the LAN before starting a public tunnel — otherwise a stranger who opens the public URL could claim admin.

An environment card opens a browser workspace; **New window** opens another window in the same isolated Chromium Profile. The toolbar can move the current window onto the full Chromium desktop with its tab strip and address bar, then return to the page view. Both views use the same browser, Profile, login, proxy, and fingerprint. The browser can visit ChatGPT or any other URL. Each environment is assigned to one member, while that member can open several workspaces in the same Profile.

## Public access

HTTPS on the open internet is a Cloudflare Tunnel. The administrator must already exist (wizard or `AUTH_PASSWORD`) before the tunnel goes up. Opening the public URL must be the login page, not the first-visit wizard.

Set `BIND_ADDR=127.0.0.1` in `.env` so the panel is not also published as plain HTTP on a public NIC, then:

```bash
# quick tunnel: no domain required
cloudflared tunnel --url http://127.0.0.1:36090
```

Share the `https://` URL it prints. You sign in with the administrator you already created. Members use the gateway username and password from the Admin page — not ChatGPT passwords.

For a stable hostname, point a named tunnel at the same local port (that needs a domain on Cloudflare).

## Add an account or import its Cookie

One browser environment is one desktop container and one isolated Chromium Profile. The administrator adds it from the home page and may import its own Session Cookie. The Cookie is written directly to that Profile and is never persisted in `users.json` or printed to logs. ChatGPT is the default landing site, while the full browser can visit any URL.

Each account card has **Restart browser** and **Hard reset** (administrators only), so a stuck browser can be restarted without opening it first. **Restart browser** restarts that account's Chromium and keeps the login; **Hard reset** also removes the cookies, caches and site data of that account's profile, so ChatGPT needs a new login. Both are refused while another member is using the account. After either one the browser stays on a blank page: no site is opened and the previous pages are not restored until you open one yourself.

The gateway clones the `desktop-a` image onto the compose network via the Docker Engine API (`desktop-<id>` DNS, volume `./data/<id>:/config`). Extra desks are stored in `data-panel/users.json` and their containers use `restart: unless-stopped`, so they survive a gateway restart without editing `INSTANCES` or `docker-compose.yml`.

One-time host setup: `docker-compose.yml` mounts `/var/run/docker.sock` into the gateway. After pulling this change, run `docker compose up -d` once so the mount is applied. Then adding a desk is a panel action — do not SSH in to copy compose services as the happy path.

`INSTANCES` and `desktop-a` provide the built-in seat; new desks are cloned from `desktop-a`.

A Cloud / CI VM that does not run the desktop image cannot prove a live Chromium. On a real Docker host (phoenix) verify: add a desk in the UI, `docker ps` shows `gpt-pro-cloud-<id>`, open the card, and complete the ChatGPT login.

## Team access

Members are managed on the **Team** page, which only the administrator sees.

| Goal | How |
| --- | --- |
| Add a member | Invite them, then assign which accounts they may open; an invite can create an administrator directly |
| Make / unmake an administrator | Toggle it on the member's card. Administrators manage every account and member; at least one administrator always remains |
| Rotate a credential | Reset that member's password; their sessions are revoked |
| Remove access | Disable or delete the member; live sessions drop immediately |
| See who is using what | Machine cards show live presence per account; Team lists occupancy as information |
| Disconnect a live seat | On a live account card, **断开** revokes that member's login and drops **their** VNC or tab seat; other members on the same account keep their tab. The container stays up. They sign in again. The member stays |
| Delete an extra account | On a panel-created card, **删除** stops the container and wipes `./data/<id>` so a re-add is clean. Built-in `a` / `b` stay |

Passwords are stored as per-user salted scrypt hashes. Sign-in is rate limited per `ip|username` (10 attempts per 15 minutes), and sessions survive a restart.

## Clipboard

The clipboard is two-way between your machine and the desk on the exclusive VNC path. Text and screenshots both work there (gpc-clipd / xclip). That path does not need the debug port.

Page workspaces cannot use the X11 clip relay — it is one clipboard for the whole desktop, not one per target. They paste text via CDP `Input.insertText` and images (png/jpeg/webp) via a synthetic `ClipboardEvent` on `document.activeElement`. Click the composer first; if nothing is focused the UI says to click the input. They never write the shared X11 clipboard.

## Python automation

Open the ChatGPT conversation you want to continue in desk `a`, then run the standard-library-only client:

```bash
./scripts/chatgpt_ask.py --desk a --workspace-id 'window-id-from-toolbar' --prompt 'Analyze these files' \
  --file ./report.pdf --file ./data.csv --output ./answer.md
```

The client logs into the panel, submits the prompt and attachments to the currently open conversation, polls while ChatGPT is generating, and writes the final text locally. It accepts up to eight files totaling 12MB. An existing draft or attachment stops the task unless `--replace-draft` is explicit. Use `--prompt-file` for a UTF-8 prompt file and `--ca-file` for a private CA. Set `GPT_PRO_URL`, `GPT_PRO_USERNAME`, and `GPT_PRO_PASSWORD` or pass `--url`, `--username`, and `--password` at runtime. When no password is supplied, the client prompts securely. The public repository contains no real account credentials. Do not manually edit a composer while its task runs.

Each workspace shows copyable window and conversation IDs and a **Copy script command** button. The conversation ID follows the actual ChatGPT URL and updates when you change chats. New chats have no conversation ID until ChatGPT creates one; use their window ID. `python3 /root/chatgpt_ask.py --desk a --list` lists your open windows, conversation IDs, and URLs without submitting a prompt.

Open **New window** repeatedly to work in several conversations on the same account. For concurrent automation, give each process an explicit `--workspace-id`; a closed window causes an error without falling back to another page. Up to three distinct conversations may run per desk; each window and conversation remains exclusive. Without `--output`, each job uses a filename derived from its returned conversation ID.

```bash
/root/chatgpt_ask.py --desk a --workspace-id 'window-id-a' --prompt 'Question A' &
/root/chatgpt_ask.py --desk a --workspace-id 'window-id-b' --prompt 'Question B' &
wait
```

For existing chats, use `--conversation-id` or `--conversation-url 'https://chatgpt.com/c/<conversation-id>'` instead of `--workspace-id`. Conversation selection reuses a matching page owned by the caller or allocates a new window from the same three-slot pool. A full pool rejects creation without displacing another member. Script-created windows appear in `--list`, remain reserved during the job, and follow normal idle cleanup afterward. Window selection always uses the exact window. Missing conversations, redirects, or a chat switched before sending stop the task. With multiple ChatGPT pages open, omitting a target fails with a selection hint.

## Chat sharing and page assist

There are two ways to share a chat. The basic path needs no automation: click ChatGPT's own Share inside the page and copy — the link reaches your local clipboard through the clipboard relay. With **page assist** on, the top bar gains a Share button that the gateway clicks for you, handing you the link directly.

Page assist is retained for compatibility with older deployments. The current product assigns one member to each browser environment, so Profile isolation comes from the container and its `/config/chromium` directory.

When multi-user / CDP is **on**, the page keeps each member in their own project: other project links are hidden in the sidebar, and a click or navigation to another `/g/g-p-…` path is sent back to that member's project. The occupant cannot open another Chrome tab, window, split, or address bar (Ctrl/Cmd+T/N/L/W/Tab, Shift+T, Alt+D, F6, F12, Ctrl+Shift+I/J/C, Ctrl+U, and page `window.open`). Gateway tab seats stay — one isolated ChatGPT target per member. Copy/paste (Ctrl/Cmd+C/V) still works. This is an in-page lock (CDP inject + `Page.navigate`), not a server ACL — the same ChatGPT cookies are still shared. The conversation list may still show other people's titles.

When CDP is **off**, there is no per-member jail (one VNC desktop). If the administrator uses a project URL as the desk start URL, the primary tab opens there, but that project is shared by whoever uses the desk.

Page assist is not a separate switch: it is part of the per-account **multi-user / debug port** toggle (off by default). It drives chatgpt.com through DevTools selectors, so it can break when OpenAI redesigns the page; with the toggle off you click Share yourself — links still reach your clipboard — and no project onboarding or per-member jail happens.

## Configuration

Everything lives in `.env` — the commented [`.env.example`](.env.example) is the reference.

| Setting | Purpose |
| --- | --- |
| `AUTH_PASSWORD` | Optional: pre-seed the administrator password; leave empty to use the first-visit wizard |
| `INSTANCES` | Built-in compose seats (`a` by default). Extra desks are added in the panel |
| `TAB_SEATS_MAX` | Total page slots per browser environment used by its assigned member and scripts (default `3`, range 1–8). Connected workspaces and running jobs retain their slots; other idle pages close after about 45–60 seconds |
| `BIND_ADDR` | Address the gateway publishes on; `127.0.0.1` when tunneling, LAN or VPN address on a private network |
| `PROXY_URL_A` | Default proxy for the built-in account; a value saved in Settings takes precedence and applies immediately |
| `PROXY_URL` | Default proxy shared by every account |
| `DEFAULT_PROXY` | Proxy for every account that has none saved in the panel; a new account inherits it and gets its browser environment synced automatically. Empty disables the default; saving an empty proxy for an account keeps that account direct |
| `TZ` | Default browser timezone; each account can override it in Settings |
| `BROWSER_LOCALE` | Default Chromium language (default `en-US`); each account can override it in Settings |

A proxy is only needed when the server cannot reach ChatGPT directly (for example, hosts in mainland China); leave it empty otherwise. The prerequisite is an `http://` / `https://` / `socks5://` endpoint reachable from the server — for a proxy client running on the host, a loopback address like `http://127.0.0.1:7890` works and is rewritten to a container-reachable one automatically.

On **Settings**, **Apply to all** writes the same address to every ChatGPT desk and pushes it live the same way as saving one row (clipd / `--proxy-server`, Chromium restarts). Addresses you have saved stay as chips so you can pick one again without retyping.

The **Browser environment** is derived automatically from each account's fixed proxy. Every proxy save or replacement first clears the timezone, language, coordinates and exit IP derived from the previous proxy. Chromium then contacts FreeIPAPI through the new proxy using a temporary profile with no ChatGPT cookies, cache or service workers. Only after detection succeeds are the complete new values written and the main ChatGPT profile restored; the temporary profile is deleted. If detection fails, that account stays quarantined on a blank page and member opens are refused. **Resync current proxy** retries the process. At startup the gateway also syncs every account that has a proxy but no complete environment; until the environment is ready the browser stays on a blank page in a quarantined profile and does not open ChatGPT.

The Settings runtime check reads the active Chromium proxy, quarantine state, timezone, language, location override, sandbox, WebRTC, QUIC and persistent-profile state; it reports enabled only after every item is active. **Live browser check** opens a temporary background page and reads the exit, timezone, language, coordinates, `navigator.webdriver` and WebRTC STUN candidates from inside Chromium, then closes it. The exit is verified by **country** (the country detected when the proxy was synced), not by an exact IP: the exit may be reached over IPv4 or IPv6 and a residential address may rotate; an exact-IP comparison is only the fallback when the location service returns no country. WebRTC candidates are reported but never fail the check on their address — a dual-stack host legitimately shows an IPv4 candidate next to an IPv6 exit, and the configuration check is what verifies the WebRTC policy. The page receives a fixed coarse `navigator.geolocation` value from document start with 50 km reported accuracy. The project deliberately does not randomize the user agent or inject Canvas/WebGL overrides: those values stay native to the pinned Linux Chromium build. IP geolocation is approximate and must not be treated as a precise physical location. Browser-side cleanup cannot erase login IP history already retained by ChatGPT's servers.

Admins can also import their own ChatGPT session from **Settings > ChatGPT session login**. The field accepts a raw session token, a complete `Cookie` request header, or exported cookie JSON. Imports must contain a cookie whose name ends in `session-token`, and cookie domains are restricted to `chatgpt.com` / `openai.com`. The gateway never stores or logs the submitted text; it replaces old session-token fragments in that Chromium profile through the internal CDP connection and reloads ChatGPT. Treat session cookies as account credentials and submit them only through the HTTPS settings page.

The exclusive desktop toolbar has an **EN / 中** input-method button. **EN** is the English keyboard and **中** enables Fcitx5 Pinyin; click it to switch, or use `Ctrl+Space` inside the desktop. This does not change the browser language, timezone, or location synchronized from the proxy. Multi-user tab seats receive keyboard events directly from the local browser, so use the local input method there.

## Concurrent workspace windows

One browser environment is one desktop container, one Chromium process, and one Profile (`--user-data-dir=/config/chromium`). Its assigned member can open independent page workspaces from a three-slot pool. The home card counts actual windows: one member with three windows uses 3/3 slots.

- One member may open several workspaces for the same account. Each gets a rendered `chatgpt.com` window (`newWindow: true`) in the same Chromium and therefore shares the login, proxy, fingerprint, and profile. The gateway parks the window off-screen and streams only that target with `Page.startScreencast`.
- The environment remains assigned to one member. Full-desktop VNC stays exclusive, while that member can switch between the page view and the complete browser without changing Profile or proxy.
- **断开** on the account card is per-seat: it drops that member's tab (or VNC) without killing the other tab or the container.
- Cap: `TAB_SEATS_MAX` (currently 3 pages). A fourth page is rejected; refreshing an existing workspace does not allocate another slot. Returning home releases that page. Closing the local window releases its slot after about 45–60 idle seconds.
- ChatGPT's own sidebar may still list the other member's chats. Other *projects* are hidden first; a navigation to another `/g/g-p-…/project` is bounced back. Page assist still attaches to the member's tab when they first enter and lands them on their project URL.
- Every web workspace receives only its target's page viewport, never Chromium browser chrome or another target.

A Cloud / CI VM cannot run the real desktop image. Unit tests cover seat assignment, target isolation, disconnect-one-tab, and the occupancy cap. Phoenix should confirm two members on one signed-in account each see only their tab.

## Architecture

```
browser ──▶ gateway (:36090) ──▶ desktop-a / extra desks
            login · picker · admin    one Chromium profile per account
                                     ├─ CDP off: exclusive KasmVNC (second occupant 409)
                                     └─ CDP on: every occupant is a CDP tab seat (page pixels only)
```

The gateway is the only published port. VNC and Chromium DevTools stay on the container network and are unreachable from outside. The whole desktop is served only to the member holding that account's seat: an authorised member without a seat gets the panel page, and a released seat loses its desktop connection at once. State lives in `./data/` (Chromium profiles) and `./data-panel/` (members, sessions, settings); both are git-ignored and never leave the host.

## Security

The panel speaks plain HTTP. Everything, including the sign-in password, travels unencrypted, so direct access is only for a LAN or a VPN. Public access is HTTPS via Cloudflare Tunnel — see [Public access](#public-access). When tunneling, set `BIND_ADDR=127.0.0.1`; on a private network on a public-IP host, bind the LAN or VPN address — never `0.0.0.0` on a public NIC.

The setup wizard only appears while no administrator exists. Finish it on localhost or the LAN, or pre-seed with `AUTH_PASSWORD`, before starting the tunnel.

Rate limits and audit logs trust `CF-Connecting-IP` for requests that arrive through the tunnel.

Chromium's setuid sandbox is installed and `--no-sandbox` is not used. Desktop containers add `SYS_ADMIN` so that sandbox helper can create its inner PID/network namespaces under Docker's default seccomp policy; Chromium itself runs as the unprivileged `abc` user, and renderer processes use no-new-privileges plus Chromium seccomp. Keep the desktop image dedicated to this application. QUIC is disabled, WebRTC is restricted to proxied UDP paths, and the DevTools endpoint rejects arbitrary web origins.

## Development

```bash
docker compose up -d --build
docker compose logs -f gateway
```

The gateway is Node 22 with no build step. `docker/` holds the desktop image with a pinned Chromium version — bump it there, not at runtime. [Deploy.md](Deploy.md) covers rollout, rollback, health checks and log locations.

## License

MIT. See [LICENSE](LICENSE). Built on [KasmVNC](https://kasmweb.com/kasmvnc) and the [LinuxServer.io](https://www.linuxserver.io/) base image. Not affiliated with OpenAI; ChatGPT is a trademark of OpenAI.

## Links

[![认可linux.do](https://ld.xh.do/ld-badge.svg)](https://linux.do)
