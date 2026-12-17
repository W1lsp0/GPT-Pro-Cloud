# ProfileDock Browser Cloud

**English** · [简体中文](README.md)

![ProfileDock](assets/hero.svg)

A self-hosted browser environment console. Every environment runs its own Docker desktop and persistent Chromium Profile. Its fixed proxy, proxy-derived location values, cookies, cache, and site data stay with that environment. ChatGPT is the default landing site, while the full browser can visit any URL.

> This project provides browser infrastructure only. Session cookies and ChatGPT accounts are sensitive credentials. Follow the target service's terms and the laws that apply to your deployment.

## Product model

- The gateway is the only entry point for authentication, environment selection, administration, workspaces, and desktop forwarding.
- One browser environment means one Docker desktop container and one `/config/chromium` Profile.
- Each environment can keep its own fixed proxy and derive timezone, locale, coarse location, and exit country from that proxy.
- A regular member is assigned one environment at a time. Administrators can manage every environment.
- The assigned member can open up to `TAB_SEATS_MAX` page workspaces in the same environment. The default is 3.
- Page workspaces and the full browser desktop use the same Chromium process, Profile, proxy, and login state.
- ChatGPT is only the default URL. A page workspace can navigate to other websites.

## UI previews

These images are clean previews of the current interface. They contain no real accounts, cookies, proxy addresses, or conversation data.

### Browser environment home

The home page shows each environment's isolated Profile, proxy sync state, location summary, and window occupancy. ChatGPT is the default URL, while the environment can navigate to any website.

![Browser environment home preview](assets/overview.svg)

### Page workspace

A workspace shows the current page, window ID, conversation ID, and Profile. The same toolbar can create another window or switch to the complete browser desktop.

![Page workspace preview](assets/workspace.svg)

### Proxy and environment checks

Settings shows the proxy, timezone, locale, location, WebRTC, QUIC, sandbox, and persistent Profile state, with a live browser probe.

![Proxy and environment checks preview](assets/environment-check.svg)

## Features

### Isolated browser environments

Administrators can create, rename, and remove extra environments. They can restart an environment while keeping its login state or perform a hard reset that removes cookies, cache, and site data.

An environment can import a Session Cookie during creation. The administrator session endpoint can re-import one for an existing environment when needed. The importer accepts a Session Token, a Cookie request header, or Cookie JSON. Values are written directly into that Chromium Profile. They are never stored in `users.json` or printed in logs.

### Proxy-aware browser environment

Proxies use `http://`, `https://`, or `socks5://`. Chromium receives the proxy through `--proxy-server`, so the entire browser environment uses the same route for ChatGPT and other websites.

When a fixed proxy is saved or replaced, the gateway clears the previous proxy-derived timezone, locale, location, and exit values. It then uses a temporary Profile with no ChatGPT cookies to query FreeIPAPI through the new proxy. The main Profile is updated only after detection succeeds. A failed sync quarantines the environment on a blank page and refuses new opens instead of carrying old environment values into the new route.

Settings exposes two checks.

- **Browser environment check** verifies the running state, persistent Profile, proxy, timezone, locale, location override, sandbox, WebRTC, and QUIC.
- **Live browser check** reads the exit country, timezone, locale, location, `navigator.webdriver`, WebRTC candidates, and a device fingerprint summary from inside Chromium.

QUIC is disabled and WebRTC is restricted to non-proxied UDP paths. Timezone, locale, and coarse location follow the proxy sync. User-Agent, Canvas, and WebGL remain native to the Chromium build. The project does not claim to spoof every hardware fingerprint field.

### Workspaces and the full browser

An environment opens a page workspace that streams only the current page. **New window** creates another window in the same Chromium Profile until `TAB_SEATS_MAX` is reached. The windows share the login, proxy, and Profile, while each workspace receives only its own page target.

**Browser desktop** switches the current environment to the complete KasmVNC desktop with tabs and an address bar. **Page window** returns to the page view without changing the Profile or proxy.

The full desktop is exclusive to the current member. Page workspaces belong to the member assigned to that environment, and the environment Profile remains isolated.

### Files, clipboard, and Chinese input

- Upload files from the workspace toolbar.
- Use the full desktop for bidirectional text and image clipboard support.
- Toggle the full desktop's `EN / 中` input method and use Fcitx5 Pinyin.
- Page workspaces use the current window's CDP input path. Chromium's debugging port is never published to the host.

### Python automation

`scripts/chatgpt_ask.py` uses only the Python standard library. It signs into the gateway, sends a prompt and attachments to an already open ChatGPT page, waits for the answer, and writes it to a local file.

```bash
python3 scripts/chatgpt_ask.py \
  --url http://127.0.0.1:36090 \
  --username admin \
  --desk a \
  --workspace-id 'window-id-from-the-toolbar' \
  --prompt 'Analyze these files and summarize the result' \
  --file ./report.pdf \
  --output ./answer.md
```

Provide the password through `GPT_PRO_PASSWORD` or `--password`. With neither value, the client prompts securely. Do not commit a real password or Session Cookie to a public repository.

The client accepts these target modes.

- `--workspace-id` for a specific workspace window
- `--conversation-id` for a ChatGPT conversation
- `--conversation-url` for a ChatGPT conversation URL
- `--list` to list open windows and conversation IDs without sending a prompt

Up to eight attachments are accepted, with a combined limit of 12 MB. The default answer timeout is 900 seconds. A window or conversation accepts one automation job at a time.

## Deployment

### Requirements

- A Linux Docker host
- Docker Engine and Docker Compose v2
- About 1 GB of memory per browser environment, depending on the sites and number of windows
- Access to the Docker Engine socket for the gateway, so it can create extra environments

The desktop container uses `SYS_ADMIN` for the Chromium setuid sandbox to create its inner namespaces. Chromium runs as an unprivileged user and does not use `--no-sandbox`.

### Build from source

```bash
git clone https://github.com/W1lsp0/ProfileDock.git
cd ProfileDock
cp .env.example .env
docker compose up -d --build
```

Open `http://127.0.0.1:36090`. The first visit opens the administrator setup wizard. Set `AUTH_PASSWORD` in `.env` when an automated deployment should create the administrator.

The repository builds its own images by default. Use the helper script:

```bash
./scripts/up.sh
```

The script loads `.env`, builds the gateway and desktop images, and starts Compose. You can also run `docker compose up -d --build` directly. The project does not depend on prebuilt images from the previous project.

### Public access

Use Cloudflare Tunnel, Tailscale, or another HTTPS/VPN entry point. Set `BIND_ADDR=127.0.0.1` before starting a tunnel.

```bash
cloudflared tunnel --url http://127.0.0.1:36090
```

Create the administrator on localhost first, then expose the tunnel. Do not publish the gateway's plain HTTP port directly to the public internet.

## Configuration

All settings live in `.env`. The complete commented example is [.env.example](.env.example).

| Setting | Purpose |
| --- | --- |
| `AUTH_USER` | Administrator created by automation, default `admin` |
| `AUTH_PASSWORD` | Optional administrator password. Empty uses the first-visit wizard |
| `BIND_ADDR` | Gateway bind address. Use `127.0.0.1` for a tunnel |
| `HTTP_PORT` | Host port, default `36090` |
| `PUID` / `PGID` | Desktop container file ownership |
| `TZ` | Default container timezone. The browser environment follows proxy-derived values |
| `BROWSER_LOCALE` | Default Chromium locale. An environment can override it in Settings |
| `PROXY_URL` | Default proxy for every environment |
| `PROXY_URL_A` | Proxy for built-in environment `a`, taking precedence over `PROXY_URL` |
| `DEFAULT_PROXY` | Proxy for an environment without its own saved proxy |
| `START_URL` | Chromium landing URL, default `https://chatgpt.com` |
| `INSTANCES` | Built-in environment IDs, default `a` |
| `TAB_SEATS_MAX` | Page workspace cap per environment, 1–8, default 3 |
| `VNC_PASSWORD` | Internal VNC credential, never published externally |

Proxy URLs use `http://`, `https://`, or `socks5://`. A host proxy listening on `127.0.0.1` is rewritten to a container-reachable address automatically.

## Architecture and data

```text
browser
   │ HTTPS / VPN / tunnel
   ▼
gateway :36090
   ├─ authentication, admin, members, environments
   ├─ page workspaces and desktop forwarding
   ├─ proxy location sync and browser checks
   └─ Docker Engine API
        ├─ desktop-a  ── /config/chromium
        ├─ desktop-b  ── /config/chromium
        └─ extra desk ── /config/chromium
```

Persistent state is kept in these directories.

- `data/<id>/` contains the environment's Chromium Profile and desktop data.
- `data-panel/` contains members, sessions, names, proxies, and browser environment settings.

Both directories are ignored by Git. Extra environments are cloned from `desktop-a` through the Docker Engine API and joined to the Compose network.

## Security boundaries

- The gateway is the only published service.
- Chromium DevTools listens on the desktop container loopback and its forwarder accepts only the gateway.
- A Session Cookie is equivalent to an account password. Use HTTPS and restrictive file permissions.
- The Docker socket gives the gateway container-creation privileges. Deploy it only on a trusted host.
- Proxy, WebRTC, QUIC, sandbox, and Profile state are visible in Settings checks.
- Browser cleanup cannot erase login IP history already retained by ChatGPT.

## Operations

```bash
curl -fsS http://127.0.0.1:36090/healthz
docker compose ps
docker compose logs -f gateway
docker compose logs -f desktop-a
```

If Settings reports that the proxy environment is pending, save the proxy again or click **Resync current proxy**. The gateway refuses the environment until the derived values are complete.

## Development and tests

```bash
npm test
node --check gateway/server.mjs
node --check gateway/web/app.js
bash -n docker/autostart docker/proxy-init.sh
python3 -m py_compile scripts/chatgpt_ask.py docker/clipd.py
```

The project uses native HTML, CSS, JavaScript, and Node.js. No frontend framework is required. Gateway runtime dependencies are listed in `gateway/package.json`.

## License

MIT License. See [LICENSE](LICENSE).
