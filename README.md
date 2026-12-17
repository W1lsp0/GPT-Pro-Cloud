# ProfileDock 独立浏览器云

**简体中文** · [English](README.en.md)

![ProfileDock](assets/hero.svg)

一个自托管的浏览器环境控制台。每个环境运行独立的 Chromium 容器和持久化 Profile，固定代理、代理派生的位置参数、Cookie、缓存和站点数据都跟随环境保存。ChatGPT 是默认启动网址，进入完整浏览器后可以访问任意网站。

> 本项目只提供自托管浏览器基础设施。Session Cookie 和 ChatGPT 账号属于敏感凭据，请遵守目标服务的条款和所在地区的法律要求。

## 当前模型

- 网关是唯一入口，负责登录、环境选择、成员管理、工作台和桌面转发
- 一个浏览器环境对应一个 Docker 桌面容器和一个 `/config/chromium` Profile
- 每个环境可以保存自己的固定代理，并据此同步时区、语言、粗粒度位置和出口国家
- 普通成员一次只分配一个环境，管理员可以管理全部环境
- 一个成员可以在同一个环境中打开最多 `TAB_SEATS_MAX` 个页面工作台窗口，默认上限为 3
- 页面工作台和完整浏览器桌面使用同一个 Chromium、同一个 Profile、同一个代理
- ChatGPT 只是默认网址，页面窗口可以切换到其他网站

## 界面预览

以下图片是根据当前界面绘制的无敏感数据预览，用于说明布局和信息层级，不包含真实账号、Cookie、代理地址或会话内容。

### 浏览器环境首页

首页展示每个环境的独立 Profile、代理同步状态、位置摘要和窗口占用。ChatGPT 只是默认网址，不会把环境限制成单一网站。

![浏览器环境首页预览](assets/overview.svg)

### 页面工作台

工作台显示当前页面、窗口 ID、会话 ID 和 Profile 信息。可以新建窗口，也可以切换到同一环境的完整浏览器桌面。

![页面工作台预览](assets/workspace.svg)

### 代理与环境检测

设置页展示代理、时区、语言、位置、WebRTC、QUIC、沙箱和持久化 Profile 的状态，并提供浏览器内实测入口。

![代理与环境检测预览](assets/environment-check.svg)

## 功能

### 独立浏览器环境

管理员可以创建、重命名、删除额外环境，也可以重启或深度重置环境。每个环境的数据目录独立保存，重启会保留登录态，深度重置会清理 Cookie、缓存和站点数据。

创建环境时可以导入 Session Cookie。管理员也可以通过 Session 接口为已有环境重新导入。支持 Session Token、Cookie 请求头和 Cookie JSON。Cookie 直接写入对应的 Chromium Profile，不写入 `users.json`，也不会打印到日志。

### 代理和浏览器环境同步

代理支持 `http://`、`https://` 和 `socks5://`。代理通过 Chromium 的 `--proxy-server` 应用到整个浏览器环境，普通网站和 ChatGPT 使用同一条出口链路。

保存或更换代理时，系统会先清除旧代理派生的时区、语言、位置和出口信息，再用一个没有 ChatGPT Cookie 的临时 Profile 通过新代理访问 FreeIPAPI。识别成功后才写入主 Profile。识别失败时环境会保持暂停状态并停在空白页，不会带着旧环境打开网站。

设置页提供两层检测。

- **浏览器环境检测** 检查运行状态、持久化 Profile、固定代理、时区、语言、位置覆盖、沙箱、WebRTC 和 QUIC
- **浏览器实测** 从 Chromium 内部读取出口国家、时区、语言、位置、`navigator.webdriver`、WebRTC 候选和设备指纹摘要

项目会关闭 QUIC，并限制 WebRTC 使用非代理 UDP。时区、语言和粗粒度位置跟随代理同步。User-Agent、Canvas 和 WebGL 保持 Chromium 原生值，项目不会伪造完整的硬件指纹。

### 工作台和完整浏览器

打开环境后，页面工作台只显示当前窗口的页面内容。点击「新窗口」会在同一个 Chromium Profile 中创建另一个窗口，最多占用 `TAB_SEATS_MAX` 个名额。窗口之间共享登录态、代理和 Profile，但每个工作台只接收自己的页面画面。

点击「浏览器桌面」可以切换到带标签栏和地址栏的完整 KasmVNC 桌面。切回「页面窗口」不会更换 Profile，也不会重新配置代理。

完整桌面同一时间只允许当前成员使用。页面工作台由已分配该环境的成员使用，环境 Profile 始终保持独立。

### 文件、剪贴板和中文输入

- 工作台顶栏支持上传文件
- 完整桌面支持双向文字和图片剪贴板
- 完整桌面提供 `EN / 中` 输入法切换，支持 Fcitx5 拼音
- 页面工作台使用当前窗口的 CDP 输入通道，不暴露 Chromium 调试端口到宿主机

### Python 自动问答

`scripts/chatgpt_ask.py` 使用标准库登录网关，把问题和附件发送到已经打开的 ChatGPT 页面，并等待回答写入本地文件。

```bash
python3 scripts/chatgpt_ask.py \
  --url http://127.0.0.1:36090 \
  --username admin \
  --desk a \
  --workspace-id '工作台顶部显示的窗口ID' \
  --prompt '分析这些文件并给出结论' \
  --file ./report.pdf \
  --output ./answer.md
```

密码可以通过 `GPT_PRO_PASSWORD` 或 `--password` 提供。两者都没有提供时，脚本会交互式询问。不要把真实密码或 Session Cookie 写入公开仓库。

脚本支持以下目标方式。

- `--workspace-id` 指定工作台窗口
- `--conversation-id` 指定 ChatGPT 会话
- `--conversation-url` 指定 ChatGPT 会话地址
- `--list` 列出当前用户的窗口和会话 ID，不发送问题

最多允许 8 个附件，总大小不超过 12 MB。默认等待 900 秒。同一个窗口或会话同时只允许一个自动任务。

## 部署

### 环境要求

- Linux Docker 主机
- Docker Engine 和 Docker Compose v2
- 每个浏览器环境约 1 GB 内存，具体取决于网站和窗口数量
- Gateway 需要访问 Docker Engine Socket，用于创建额外环境

桌面容器需要 `SYS_ADMIN`，用于 Chromium setuid sandbox 的内部命名空间。Chromium 主进程使用非 root 用户运行，启动参数不包含 `--no-sandbox`。

### 从源码启动

```bash
git clone https://github.com/W1lsp0/ProfileDock.git
cd ProfileDock
cp .env.example .env
docker compose up -d --build
```

启动后打开 `http://127.0.0.1:36090`。首次访问会进入管理员创建向导。也可以在 `.env` 设置 `AUTH_PASSWORD`，让部署自动创建管理员。

仓库默认从源码构建，使用辅助脚本即可启动：

```bash
./scripts/up.sh
```

脚本会读取 `.env`，构建 Gateway 和桌面镜像并启动 Compose。也可以直接执行 `docker compose up -d --build`。

### 公网访问

推荐使用 Cloudflare Tunnel、Tailscale 或其他 HTTPS/VPN 入口。公网部署时将 `.env` 的 `BIND_ADDR` 设置为 `127.0.0.1`，再启动 Tunnel。

```bash
cloudflared tunnel --url http://127.0.0.1:36090
```

先在本机完成管理员创建，再开放公网入口。不要把网关的明文 HTTP 端口直接暴露到公网。

## 配置

所有配置位于 `.env`，完整示例见 `.env.example`。

| 配置项 | 作用 |
| --- | --- |
| `AUTH_USER` | 自动创建的管理员用户名，默认 `admin` |
| `AUTH_PASSWORD` | 可选的管理员密码，留空使用首次访问向导 |
| `BIND_ADDR` | 网关绑定地址，Tunnel 场景使用 `127.0.0.1` |
| `HTTP_PORT` | 宿主机入口端口，默认 `36090` |
| `PUID` / `PGID` | 桌面容器文件属主 |
| `TZ` | 默认容器时区，环境保存的浏览器时区由代理同步结果决定 |
| `BROWSER_LOCALE` | Chromium 默认语言，环境可以在设置页覆盖 |
| `PROXY_URL` | 所有环境的默认代理 |
| `PROXY_URL_A` | 内置 `a` 环境的代理，优先级高于 `PROXY_URL` |
| `DEFAULT_PROXY` | 没有单独代理记录的环境使用的默认代理 |
| `START_URL` | Chromium 初始网址，默认 `https://chatgpt.com` |
| `INSTANCES` | 内置环境 ID，默认 `a` |
| `TAB_SEATS_MAX` | 每个环境的页面工作台上限，范围 1–8，默认 3 |
| `VNC_PASSWORD` | 容器内部 VNC 凭据，不对外发布 |

代理支持 `http://`、`https://` 和 `socks5://`。宿主机代理客户端监听 `127.0.0.1` 时，系统会自动改写为容器可访问的地址。

## 数据和架构

```text
用户浏览器
    │ HTTPS / VPN / Tunnel
    ▼
gateway :36090
    ├─ 登录、管理员、成员和环境管理
    ├─ 页面工作台和桌面转发
    ├─ 代理位置同步和浏览器环境检测
    └─ Docker Engine API
         ├─ desktop-a  ── /config/chromium
         ├─ desktop-b  ── /config/chromium
         └─ extra desk ── /config/chromium
```

持久化目录如下。

- `data/<id>/` 保存对应环境的 Chromium Profile 和桌面数据
- `data-panel/` 保存成员、会话、环境名称、代理和浏览器环境配置

这两个目录已经加入 `.gitignore`，不会随代码提交。每个额外环境由 Gateway 通过 Docker Engine API 从 `desktop-a` 模板创建，并加入当前 Compose 网络。

## 安全边界

- Gateway 是唯一对外发布的服务
- Chromium DevTools 只监听桌面容器回环地址，转发器只接受 Gateway
- Session Cookie 等同于账号密码，应使用 HTTPS 传输并限制文件权限
- Docker Socket 赋予 Gateway 创建容器的能力，请只在可信主机部署
- 固定代理、WebRTC、QUIC、沙箱和 Profile 状态都可以在设置页检查
- 浏览器端清理无法删除 ChatGPT 服务端已经记录的历史登录 IP

## 运行检查

```bash
curl -fsS http://127.0.0.1:36090/healthz
docker compose ps
docker compose logs -f gateway
docker compose logs -f desktop-a
```

如果设置页显示代理环境尚未同步，管理员需要在「设置」中保存代理或点击「重新同步当前代理」。环境同步失败时，系统会拒绝打开该环境，防止旧的时区、位置和出口信息继续使用。

## 开发和测试

```bash
npm test
node --check gateway/server.mjs
node --check gateway/web/app.js
bash -n docker/autostart docker/proxy-init.sh
python3 -m py_compile scripts/chatgpt_ask.py docker/clipd.py
```

项目使用原生 HTML、CSS、JavaScript 和 Node.js，没有引入前端框架。Gateway 的运行依赖位于 `gateway/package.json`。

## 许可证

本项目使用 MIT License，详见 [LICENSE](LICENSE)。
