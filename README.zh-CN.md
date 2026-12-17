<div align="center">

<img src="assets/hero.svg" alt="GPT-Pro Cloud —— 把已登录的 ChatGPT Pro 跑在自己的机器上" width="100%">

# GPT-Pro Cloud — 一个 Pro 席位，团队设备通用

[![Docker](https://img.shields.io/badge/docker-compose-2496ED?style=flat-square&logo=docker&logoColor=white)](docker-compose.yml)
[![Node.js](https://img.shields.io/badge/node.js-22-339933?style=flat-square&logo=nodedotjs&logoColor=white)](gateway/)
[![Chromium](https://img.shields.io/badge/chromium-tab_seats-4587F3?style=flat-square&logo=googlechrome&logoColor=white)](docker/)
[![KasmVNC](https://img.shields.io/badge/kasmvnc-web_desktop-5257CF?style=flat-square)](https://kasmweb.com/kasmvnc)
[![Self-hosted](https://img.shields.io/badge/self--hosted-yes-178F5F?style=flat-square)](Deploy.md)
[![License](https://img.shields.io/badge/license-MIT-1a1a18?style=flat-square)](LICENSE)

[English](README.md) | **简体中文**

</div>

---

GPT-Pro Cloud 是一套 Docker 网关加浏览器桌面，把已登录的 ChatGPT 会话跑在你自己的机器上。它面向需要一个 Pro 席位随处可达的个人和小团队：无需安装客户端，也不必再登录一次。

> **免责声明** —— 多人共用 ChatGPT 账号可能违反 OpenAI 的条款与政策。本仓库只提供自托管技术方案；是否使用、如何使用及一切后果由使用者自行承担，与本仓库无关。

<img src="assets/screenshot-home.jpg" alt="账号选择页：账号卡片显示实时占用、分屏席位和管理入口" width="100%">

每个账号独占一个带持久化 profile 的 Chromium。一个网关提供登录、账号选择、成员管理和远程桌面——全部在浏览器里完成。

绑定成员可以通过独立工作台窗口使用一个浏览器环境，最多打开三个页面名额。旧版整桌 VNC 仍为单人独占；DevTools 不映射到宿主机，网络转发器只接受 gateway。

## 安装

运行环境：Docker Compose（Linux 服务器；macOS / Windows 用 Docker Desktop），每个账号约 1 GB 内存。

仓库是公开的。`./scripts/up.sh` **拉取**已发布的 GHCR 镜像（`ghcr.io/jingxuankang/gpt-pro-cloud-gateway:latest` 与 `ghcr.io/jingxuankang/gpt-pro-cloud-desktop:latest`）再启动，不会在你的机器上 `--build`。

```bash
git clone https://github.com/JingxuanKang/GPT-Pro-Cloud.git
cd GPT-Pro-Cloud
cp .env.example .env
./scripts/up.sh
```

或者只拉取 compose，再 pull 同一套公开镜像：

```bash
mkdir gpt-pro-cloud && cd gpt-pro-cloud
curl -fsSLO https://raw.githubusercontent.com/JingxuanKang/GPT-Pro-Cloud/main/docker-compose.yml
curl -fsSLo .env.example https://raw.githubusercontent.com/JingxuanKang/GPT-Pro-Cloud/main/.env.example
cp .env.example .env
docker compose pull && docker compose up -d
```

若 pull 失败（镜像尚未发布），本地构建用 `docker compose up -d --build`，或等 `main` 上的发布工作流跑完。

内网访问走局域网或 Tailscale 这类 VPN（明文 HTTP）。公网访问用 Cloudflare Tunnel，且必须先建好管理员——见[公网访问](#公网访问)。

## 快速开始

打开 `http://127.0.0.1:36090`（或局域网 / VPN 地址），首次访问会引导你创建管理员账号（也可以在 `.env` 里用 `AUTH_PASSWORD` 预设，适合自动化部署）。然后逐个打开账号卡片，在桌面里登录 ChatGPT——这一步要你自己完成，没有自动化。profile 跨重启保留，所以每个账号只需要做这一次。

之后同一内网里的任何设备打开同一个地址，进去就是已登录的会话。开公网隧道之前，先在本机或局域网建好管理员——否则陌生人打开公网地址就能抢注。

账号卡片打开一个浏览器工作区；顶栏的「新窗口」会在同一个独立 Chromium Profile 里再开一个窗口。工作区可以切换到带标签栏和地址栏的完整浏览器桌面，也可以回到页面窗口。两种视图使用同一个浏览器、同一个 Profile、同一个代理环境，浏览器里可以自由访问 ChatGPT 或其他网站。每个环境只绑定一位成员，同一成员可以在这个环境里打开多个工作区窗口。

账号卡片上有「重启浏览器」和「深度重置」（仅管理员），不用先打开浏览器就能操作。「重启浏览器」重启这个账号的 Chromium 并保留登录状态；「深度重置」额外清除该账号 Profile 的 Cookie、缓存和站点数据，ChatGPT 需要重新登录。两者都只在没有其他成员使用该账号时可用；重置后浏览器停在空白页，不自动打开任何网站，也不会恢复上次的页面，需要你手动打开。

## 公网访问

公网入口是 Cloudflare Tunnel（HTTPS）。管理员必须已经存在（向导或 `AUTH_PASSWORD`），再开隧道。打开公网 URL 必须是登录页，不能是首次访问向导。

`.env` 里设 `BIND_ADDR=127.0.0.1`，避免面板同时以明文 HTTP 挂在公网网卡上，然后：

```bash
# 临时域名，不需要自己的域名
cloudflared tunnel --url http://127.0.0.1:36090
```

把打印出的 `https://` 地址发出去。部署者用已建好的管理员登录；成员用「管理」页创建的网关用户名/密码，不是 ChatGPT 密码。

要固定主机名，把 named tunnel 指到同一个本地端口（需要 Cloudflare 上有域名）。

## 添加账户与 Cookie

一个浏览器环境对应一个桌面容器和一个独立 Chromium Profile。管理员在首页点 **新增浏览器环境**，可以粘贴或选择这个环境自己的 Session Cookie 文件；Cookie 会直接写入 Profile，不会保存到 `users.json`，也不会打印到日志。ChatGPT 只是默认打开的网站，进入完整浏览器后可以访问任意网址。

网关通过 Docker Engine API 克隆 `desktop-a` 的镜像，接到同一 compose 网络（DNS `desktop-<id>`，卷 `./data/<id>:/config`）。额外账号写在 `data-panel/users.json`，容器 `restart: unless-stopped`，网关重启后不必改 `INSTANCES` 或 `docker-compose.yml`。

一次宿主机配置：`docker-compose.yml` 把 `/var/run/docker.sock` 挂进 gateway。拉下这段改动后执行一次 `docker compose up -d` 让挂载生效。之后加号是面板操作，不要再 SSH 去复制 compose 服务。

`INSTANCES` 和 `desktop-a` 是内置席位；新账号以 `desktop-a` 为模板克隆。

Cloud / CI 虚拟机往往不跑桌面镜像，无法证明 Chromium 是活的。请在真实 Docker 宿主机（phoenix）上验证：面板里加一个账号、`docker ps` 能看到 `gpt-pro-cloud-<id>`、打开卡片并完成 ChatGPT 登录。

## 成员与权限

成员在「管理」页维护（仅管理员可见）：账号与成员都是卡片，每张卡自含操作。

| 目标 | 操作 |
| --- | --- |
| 新增成员 | 邀请后指定其可打开的账号；邀请时可以直接建为管理员 |
| 设为 / 取消管理员 | 在成员卡片上切换；管理员可管理所有账号和成员，至少保留一位管理员 |
| 重置凭证 | 重置该成员密码，其会话同时失效 |
| 收回权限 | 停用或删除成员，在线会话立即断开 |
| 查看占用 | 账号卡片显示谁正在使用与分屏席位占用 |
| 断开席位 | 在占用中的账号卡片上点「断开」，只撤掉**对方**的 VNC 或分屏标签，其他人的标签和容器都还在。对方需重新登录。账号还在 |
| 删除额外账号 | 在面板添加的卡片上点「删除」，拆除容器并清掉 `./data/<id>`，再添加是干净的。内置 a / b 不能删 |

密码以逐用户加盐的 scrypt 哈希存储。登录按 `ip|用户名` 限流（15 分钟 10 次），会话跨重启保留。

## 剪贴板

独占 VNC 路径上，剪贴板在本机和桌面之间是双向的，文字和截图都可以（gpc-clipd / xclip），不依赖调试口。

分屏席位只在该账号开启「多人分屏 / CDP」后才有。它们不能走 X11 剪贴板中继——整台桌面只有一块剪贴板，无法按标签页隔离。文字走 CDP `Input.insertText`，图片（png/jpeg/webp）在当前焦点元素上派发合成的 `ClipboardEvent`。先点一下输入框；没有焦点时界面会提示「点一下输入框再粘贴」。不会写入整桌 X11 剪贴板。

## Python 自动问答

先在工作台 `a` 的浏览器中打开要继续的 ChatGPT 对话，然后可从部署目录运行 `scripts/chatgpt_ask.py`。脚本登录面板、把问题和附件同时交给当前对话、等待回答结束，再把回答写入本地文件；只使用 Python 标准库。

```bash
./scripts/chatgpt_ask.py \
  --desk a \
  --workspace-id '工作台顶部的窗口ID' \
  --prompt '分析这两个文件并给出结论' \
  --file ./report.pdf \
  --file ./data.csv \
  --output ./answer.md
```

也可以使用 `--prompt-file question.txt`，或从标准输入读取问题。最多 8 个附件、总计 12MB，默认等待 900 秒。脚本默认在当前输入框已有草稿或附件时停止；明确需要清空它们时才加 `--replace-draft`。面板地址和账号可以通过 `GPT_PRO_URL`、`GPT_PRO_USERNAME`、`GPT_PRO_PASSWORD` 环境变量提供，也可以用 `--url`、`--username`、`--password` 临时覆盖。密码为空时脚本会安全地提示输入。公开仓库不会包含任何真实账号密码。自签证书使用 `--ca-file`，仅调试时使用 `--insecure`。

该功能复用当前已登录的 Chromium 和当前 ChatGPT 标签，不会创建第二个浏览器，也不需要 OpenAI API Key。运行期间不要手动操作同一个输入框。ChatGPT 页面改版可能导致任务以明确错误结束，不会把空结果当成成功。

每个工作台顶部显示可复制的「窗口 ID」和「会话 ID」，并提供「复制脚本命令」。窗口 ID 绑定当前打开的窗口；会话 ID 来自该窗口实际的 ChatGPT 地址，切换话题后会自动更新。新聊天在 ChatGPT 生成会话地址之前显示「尚未生成」，此时用窗口 ID 发送。`python3 /root/chatgpt_ask.py --desk a --list` 可列出当前用户打开的窗口、会话 ID 和地址，不会提交问题。

同一账号同时处理不同对话时，为每个进程指定不同的 `--workspace-id`，消息和附件会进入对应窗口。窗口已关闭时会报错，不会换到其他窗口。同一账号最多同时运行 3 个不同会话，同一窗口或同一会话仍只允许一个任务。没有指定 `--output` 时，结果会按返回的会话 ID 写入不同文件。

```bash
/root/chatgpt_ask.py --desk a \
  --workspace-id '窗口ID-A' \
  --prompt '问题 A' &

/root/chatgpt_ask.py --desk a \
  --workspace-id '窗口ID-B' \
  --prompt '问题 B' &

wait
```

已有会话也可以指定 `--conversation-id '会话ID'` 或 `--conversation-url 'https://chatgpt.com/c/会话ID'`；这两项与 `--workspace-id` 三选一。按会话选择时优先复用当前用户的对应页面，不存在时占用一个空闲名额创建窗口；三个名额已满时会报错，不会挤掉其他成员的页面。脚本创建的窗口也能用 `--list` 查看；任务期间保留，结束后按空闲规则回收。按窗口选择时始终使用指定窗口。链接失效、跳回首页或发送前切换了话题时任务会停止。未指定任何目标且打开了多个 ChatGPT 页面时，脚本会提示选择目标，不会猜测。

## 分享与记忆隔离

分享对话有两条路。基础路径不依赖任何自动化：在页面里点 ChatGPT 自带的 Share 并复制，链接会经剪贴板链路自动落到你本机。开启**页面协助**后，顶栏会多一个「分享」按钮，由网关代点并直接把链接拷给你。

记忆隔离解决"共用账号但不共用上下文"：开启页面协助后，成员第一次进入某个账号，网关会自动创建（或进入）一个以其用户名命名、设为**仅项目内记忆**的 ChatGPT 项目，并把该席位打开到 `https://chatgpt.com/g/g-p-<id>-<slug>/project`。项目内的对话不读写账号的全局记忆，成员之间互不泄漏上下文，每人的对话也归拢在各自的项目里。

开启多人 / CDP 后，页面会把每位成员留在自己的项目里：侧栏里别人的项目会藏起来，点到或跳到别人的 `/g/g-p-…` 会回到自己的项目页。占用者不能再开 Chrome 标签、窗口、分屏或地址栏（Ctrl/Cmd+T/N/L/W/Tab、Shift+T、Alt+D、F6、F12、Ctrl+Shift+I/J/C、Ctrl+U，以及页面 `window.open`）。网关自己的分屏席位还在——每人一个隔离的 ChatGPT target。复制粘贴（Ctrl/Cmd+C/V）照常。这是页面体验锁定（CDP 注入 + `Page.navigate`），不是服务端权限——Cookie 仍是同一份。对话列表仍可能出现别人的标题。

关闭 CDP 时不做按人锁定（整桌一个 VNC）。若管理员把某个项目 URL 设成桌面起始页，主标签会打开到那里，但那是整桌共用的一个项目，不是按成员隔离。

页面协助不是单独开关：它和「允许多人同时使用 / 开启调试口」是同一个按账号选项（默认关闭）。它靠 DevTools 选择器驱动 chatgpt.com，OpenAI 改版后可能失效；关掉时分享自己点、链接照样拷到本机，但不做自动进项目，也不做按人项目锁定。

## 配置

全部配置在 `.env`，带注释的 [`.env.example`](.env.example) 就是参考。

| 配置项 | 作用 |
| --- | --- |
| `AUTH_PASSWORD` | 可选：预设管理员密码，留空走首次访问向导 |
| `INSTANCES` | compose 内置席位（默认仅 `a`）。额外账号在面板里添加 |
| `TAB_SEATS_MAX` | 每个浏览器环境的页面总名额，由绑定成员和脚本使用（默认 `3`，范围 1–8）。运行中的脚本和连接中的工作台保留名额；其余窗口在约 45–60 秒空闲后回收 |
| `BIND_ADDR` | 网关监听地址；走隧道时填 `127.0.0.1`，内网则填局域网或 VPN 地址 |
| `PROXY_URL_A` | 内置账号的默认出口代理；「设置」页保存的值优先且立即生效 |
| `PROXY_URL` | 所有账号共用的默认代理 |
| `DEFAULT_PROXY` | 面板里没有单独保存代理的账号默认使用的出口；新建账号也用它并自动同步浏览器环境。留空则不设默认；某账号保存空代理 = 该账号强制直连 |
| `TZ` | 浏览器默认时区；可在「设置」里按账号覆盖 |
| `BROWSER_LOCALE` | Chromium 默认语言（默认 `en-US`）；可在「设置」里按账号覆盖 |

代理只在服务器无法直连 ChatGPT 时需要（例如部署在中国大陆）；海外机器留空即可。前置条件是一个服务器可达的 `http://` / `https://` / `socks5://` 端点：宿主机上跑的代理客户端直接填 `http://127.0.0.1:7890` 这类回环地址，会自动改写为容器可达。

「设置」页的「全部应用」会把同一个地址写到每个 ChatGPT 账号，并走与逐行保存相同的即时下发（clipd / `--proxy-server`，浏览器会重启）。保存过的地址会留在上方，点一下即可再用，不用重新输入。

「浏览器环境」由每个账号的固定代理自动生成。每次保存或更换代理时，系统会先清除上一条代理派生的时区、语言、经纬度和出口 IP，再用一个不含 ChatGPT Cookie、缓存或 Service Worker 的临时 Profile 通过新代理访问 FreeIPAPI。识别成功后才把完整新环境写入主 Profile 并恢复 ChatGPT；临时 Profile 随即删除。若定位失败，该账号保持空白页隔离并拒绝成员打开，不会让新代理带着旧环境访问 ChatGPT。设置页的「重新同步当前代理」可用于重试。网关启动时也会自动为「有代理但环境不完整」的账号重新同步；环境未就绪时浏览器停在空白页的隔离 Profile，不会打开 ChatGPT。

设置页的「浏览器环境检测」会读取运行中 Chromium 的固定代理、同步隔离状态、时区、语言、位置覆盖、沙箱、WebRTC、QUIC 与持久化 Profile 状态；所有项目实际生效后才显示「已启用」。「浏览器实测」会另外创建一个后台临时页，从 Chromium 内部核对出口、时区、语言、经纬度、`navigator.webdriver` 和 WebRTC STUN 候选，并显示由原生设备字段生成的短摘要，完成后立即关闭临时页。出口按**国家**核对（与代理同步时识别到的国家一致即可），不要求 IP 完全相等：出口可能是 IPv4 或 IPv6，家宽出口的地址也可能轮换；定位服务没有返回国家时才回退到 IP 比对。WebRTC 候选只做展示，不因地址判失败——双栈主机会在 IPv6 出口旁出现 IPv4 候选，WebRTC 是否绕开代理由配置检测里的策略项保证。每次成功保存或更换代理后也会自动重跑这两层检测。位置覆盖在页面脚本开始时提供固定的粗粒度 `navigator.geolocation`，精度标记为 50 公里。本项目不会随机修改 UA，也不注入 Canvas/WebGL 覆盖：这些值保持为固定 Linux Chromium 的原生值。IP 定位只能近似到城市或地区，不能当作精确物理位置。浏览器侧清理也无法删除 ChatGPT 服务端已经记录的历史登录 IP。

如需从运行中的 Chromium 内部复核出口、时区、语言、位置和 WebRTC STUN 候选，可执行：

```bash
docker exec -i gpt-pro-cloud-gateway node < scripts/browser-environment-probe.cjs
```

输出中的 `ipCountry` 应等于代理同步时识别到的国家；`webrtcCandidates` 里的公网地址只作参考，双栈主机出现 IPv4 候选属正常。

ChatGPT Session 只在创建账户时导入。一个账户只有一种浏览器，ChatGPT 窗口和完整浏览器界面共用同一个 Profile。

独占桌面顶栏提供「EN / 中」输入法按钮：`EN` 为英文键盘，`中` 为 Fcitx5 拼音，点击即可切换；桌面内的 `Ctrl+Space` 也可切换。中文字体、拼音词库和输入法状态保存在桌面环境中，不会修改浏览器随代理同步的语言、时区或位置。多人分屏通过 DevTools 直接发送键盘事件，不使用桌面输入法；需要中文时可使用本机输入法直接输入。

## 同时进入：分屏席位

一个浏览器环境是一台桌面容器、一份 Chromium Profile（`--user-data-dir=/config/chromium`）。绑定成员可以在这个 Profile 里打开最多三个工作区窗口。首页的「窗口 N/3」显示实际窗口占用。

- 同一个成员可以为一个环境打开多个工作区窗口。每个窗口对应**同一只** Chromium 里的窗口，保持同一个 Profile、登录态、代理和指纹；网关只推送该窗口的页面像素。
- 绑定成员可以分别打开多个窗口，无需开启旧版页面协助。旧版整桌 VNC 保持独占。
- 卡片上的「断开」按人生效：只关掉那个人的标签（或 VNC），不杀别人的标签，也不停容器。
- 上限：`TAB_SEATS_MAX`（当前为 3）。第四个页面被拒绝，同一窗口刷新不重复占位。工作台内返回首页会释放当前页面；直接关闭本地窗口后，名额在约 45–60 秒空闲后回收。
- ChatGPT 自己的侧栏仍由网站控制。页面协助属于兼容旧部署的能力，不会改变浏览器 Profile 的隔离边界。
- 每个网页工作台看到的是一个完整页面视口，不是 Chromium 的标签栏或浏览器外壳。

Cloud / CI 虚拟机跑不了真实桌面镜像。单元测试覆盖席位分配、看不到别人的 target、断开其中一个标签、以及占用上限。请在 phoenix 上确认：同一个已登录账号，两个人各自只看到自己的标签。

## 架构

```
浏览器 ──▶ gateway (:36090) ──▶ desktop-a / 额外桌面
           登录 · 选账号 · 管理      每个账号一份 Chromium profile
                                     ├─ 未开多人：独占 KasmVNC（第二人 409）
                                     └─ 开启多人：每个人都是 CDP 分屏（只推页面像素）
```

网关是唯一发布的端口。VNC 与 Chromium DevTools 留在容器网络里，从外部不可达。整桌桌面只提供给持有该账号席位的那位成员：有权限但没有席位的成员拿到的是面板页面，已释放的席位会立即失去桌面连接。状态存在 `./data/`（Chromium profile）和 `./data-panel/`（成员、会话、设置），两者都被 gitignore，不出本机。

## 安全

面板走明文 HTTP，包括登录密码在内的所有流量都不加密，因此直连只适合局域网或 VPN。公网访问走 Cloudflare Tunnel 的 HTTPS，见[公网访问](#公网访问)。走隧道时 `BIND_ADDR=127.0.0.1`；有公网 IP 但仍走内网时绑局域网或 VPN 地址——不要在公网网卡上绑 `0.0.0.0`。

初始化向导只在还没有管理员时出现。请在本机或内网完成，或用 `AUTH_PASSWORD` 预设，然后再开隧道。

经隧道进来的请求，限流与审计使用 `CF-Connecting-IP`。

镜像安装了 Chromium setuid sandbox，启动参数不再使用 `--no-sandbox`。桌面容器增加 `SYS_ADMIN`，用于让 sandbox helper 在 Docker 默认 seccomp 下创建内部 PID/网络命名空间；Chromium 本身仍以非特权用户 `abc` 运行，renderer 使用 no-new-privileges 与 Chromium seccomp。桌面镜像应只用于本项目。另有禁用 QUIC、WebRTC 仅走代理路径，以及 DevTools 拒绝任意网页 Origin 的限制。

## 开发

```bash
docker compose up -d --build
docker compose logs -f gateway
```

网关是 Node 22，没有构建步骤。`docker/` 是桌面镜像，Chromium 版本钉死在 Dockerfile 里——升级时改那里，不要在运行时覆盖。[Deploy.md](Deploy.md) 覆盖部署、回滚、健康检查和日志位置。

## License

MIT，见 [LICENSE](LICENSE)。基于 [KasmVNC](https://kasmweb.com/kasmvnc) 与 [LinuxServer.io](https://www.linuxserver.io/) 基础镜像构建。与 OpenAI 无从属关系；ChatGPT 是 OpenAI 的商标。

## 友情链接

[![认可linux.do](https://ld.xh.do/ld-badge.svg)](https://linux.do)
