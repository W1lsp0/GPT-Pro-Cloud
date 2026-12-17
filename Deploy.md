# GPT-Pro Cloud deployment

This file covers the operational details for the current browser-environment model. The end-user overview is in [README.zh-CN.md](README.zh-CN.md) and [README.md](README.md).

## Services

| Service | Purpose |
| --- | --- |
| `gpt-pro-cloud-gateway` | The only published entry point. It serves authentication, the workbench, administration, workspace streaming, proxy synchronization, and desktop forwarding. |
| `gpt-pro-cloud-a` | The built-in browser environment. It owns one Chromium process and `/config/chromium`. |
| `gpt-pro-cloud-<id>` | An extra environment created from `desktop-a` through the Docker Engine API. |

The gateway reaches the desktop containers over the Compose network. Chromium DevTools and the desktop control service stay on container-local addresses. The host publishes only the gateway port.

## Persistent data

- `./data/<id>/` contains the Chromium Profile, cookies, cache, site data, and desktop state for one environment.
- `./data-panel/` contains users, gateway sessions, environment names, proxies, and browser environment profiles.

Both paths are ignored by Git. Treat the `data` directory as sensitive because it contains browser login state.

## First deployment

```bash
cp .env.example .env
# edit .env when you need a non-default bind address, port, or proxy
docker compose up -d --build
```

The first visit to `http://127.0.0.1:36090` opens the administrator setup wizard unless `AUTH_PASSWORD` already created an administrator. The gateway needs `/var/run/docker.sock` to create environments added from the management page.

For a published image workflow, use:

```bash
docker compose pull
docker compose up -d
./scripts/up.sh
```

The default images are `ghcr.io/jingxuankang/gpt-pro-cloud-gateway:latest` and `ghcr.io/jingxuankang/gpt-pro-cloud-desktop:latest`. The helper loads `.env`, pulls the GHCR images, and starts Compose. Build locally when the image tag does not match the source tree.

## Browser environment lifecycle

1. The administrator creates an environment and optionally imports its Session Cookie.
2. The gateway creates a dedicated desktop container and bind-mounted `./data/<id>` directory.
3. The environment starts at `START_URL`, which defaults to `https://chatgpt.com`.
4. The member assigned to the environment opens a page workspace or the full browser desktop.
5. The same Chromium Profile is used while moving between page windows and the complete desktop.
6. Removing an extra environment stops its container and deletes its bind-mounted data directory.

A normal restart keeps the Profile. A hard reset clears the Profile's cookies, cache, and site data before starting Chromium again.

## Proxy environment synchronization

A proxy can be set globally, per built-in environment, or per environment from Settings. Accepted schemes are `http://`, `https://`, and `socks5://`.

When a proxy is saved or replaced, the gateway clears old proxy-derived fields. A temporary clean Profile requests location data through the new proxy. Only a successful result is written to the main Profile. The result contains the exit country, timezone, BCP 47 locale, and coarse coordinates.

A failed synchronization quarantines the environment on a blank page. The gateway refuses member opens until the administrator retries **Resync current proxy**. This prevents a new route from inheriting the previous route's browser environment.

## Workspace and desktop behavior

The assigned member can use up to `TAB_SEATS_MAX` page workspaces in one environment. Each page workspace streams its own Chromium target. The windows share the environment's Profile, login, proxy, and browser properties.

The full KasmVNC desktop shows the browser chrome and all windows. It is exclusive to the member currently using the environment. Switching between the page view and desktop view keeps the same Chromium process and Profile.


## Proxy and browser checks

Settings exposes a runtime check and a live browser probe. They cover the running browser, persistent Profile, `--proxy-server`, timezone, locale, location override, sandbox, QUIC, WebRTC, `navigator.webdriver`, and an environment fingerprint summary.

The project keeps Chromium's native User-Agent, Canvas, and WebGL values. It supplies proxy-aware location and network privacy controls without claiming to spoof every hardware fingerprint field.

## Public access

Use a VPN or an HTTPS tunnel. For Cloudflare Tunnel, bind the gateway to localhost first:

```dotenv
BIND_ADDR=127.0.0.1
```

```bash
cloudflared tunnel --url http://127.0.0.1:36090
```

Create the administrator before exposing the tunnel. Do not publish the gateway's plain HTTP port directly to the public internet.

## Health and logs

```bash
curl -fsS http://127.0.0.1:36090/healthz
docker compose ps
docker compose logs -f gateway
docker compose logs -f desktop-a
docker logs -f gpt-pro-cloud-<id>
```

The browser environment probe can be run from the gateway container:

```bash
docker exec -i gpt-pro-cloud-gateway node < scripts/browser-environment-probe.cjs
```

## Updates

```bash
git pull
docker compose up -d --build
```

The `data` and `data-panel` directories are bind mounts and are not replaced by an image rebuild. Back them up before destructive maintenance or a hard reset.
