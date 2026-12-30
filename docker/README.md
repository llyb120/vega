# Docker：自动加载容器内 Chromium 扩展

镜像包含 Nitro、Linux 原生构建的前端/`sharp`、Go 1.26、Python 3、Debian Chromium 和现有 Vega Chrome 扩展。只运行一个容器：受信启动器管理系统身份，网站服务降权为 UID 1000，云端文件工具、shell、技能、MCP 子进程和 Chromium 使用所属用户的独立 UID/GID。浏览器按需启动并自动加载扩展，不要求先启动公共浏览器。

**这是容器里的专用浏览器，不是给宿主机或访问网页的客户端浏览器静默安装扩展。** 使用 Debian Chromium 而不是受近年扩展命令行限制影响的品牌版 Google Chrome，不篡改用户 Preferences，也不需要签名私钥或 Web Store 发布。

## 字体

镜像内置常用字体，网页截图和导出 PDF 不出现方块字：Noto（含中日韩 CJK、等宽、彩色 emoji）、文泉驿微米黑/正黑、DejaVu、Liberation 与 Croscore（与 Arial/Times/Courier 等宽）、Carlito/Caladea（与 Calibri/Cambria 等宽）、Symbola（符号）。`docker/fonts.conf` 把网页常写的微软雅黑、PingFang SC、宋体、黑体、Segoe UI 等字体名映射到对应的 Noto 字体。

## 构建和启动（Linux）

在项目根目录执行：

```sh
docker build --pull -t vega:local .

# 首次生成访问令牌；保留已有文件，不要覆盖生产凭据。
if [ ! -e .env.docker ]; then
  (umask 077; printf 'VEGA_TOKEN=%s\n' "$(openssl rand -hex 32)" > .env.docker)
fi

docker run -d --name vega --restart unless-stopped \
  --shm-size=1g \
  -p 127.0.0.1:8080:8080 \
  --env-file .env.docker \
  -v vega-data:/data \
  -v vega-workspace:/workspace \
  vega:local
```

访问 `http://127.0.0.1:8080`。首次使用`.env.docker`中的`VEGA_TOKEN`初始化管理员用户名和密码，后续使用账号登录并在「账号与权限」管理其他用户；此Token不再允许绕过账号访问普通API。Docker模式要求显式设置至少16字符的初始化/健康检查令牌，不能将真实密码写进镜像。跨设备访问使用HTTPS反向代理，并在`.env.docker`中设置`VEGA_PUBLIC_URL=https://你的域名`以启用Secure Cookie和精确Origin校验，不直接暴露无TLS的管理API。

```sh
docker logs vega
docker inspect --format '{{.State.Health.Status}}' vega
```

成功启动日志包含 `Per-user cloud execution ready`；`healthy`通过专用`/api/health`确认身份执行器可用。首次使用浏览器时才会启动相应的 Chromium 并检查扩展连接。

- 只发布 **8080**；扩展桥接固定在容器内 `127.0.0.1:47753`，不发布桥接或远程调试端口。
- `tini` 管理子进程；Nitro 退出时停止执行器并退出容器。单个用户的浏览器退出不拖垮网站，后续操作按原恢复机制处理；SIGTERM 关闭执行进程组。
- 不挂宿主机 X11/Wayland socket，不挂 Docker socket，不使用 `--privileged`。

## 客户端下载

镜像构建会在独立 Go 阶段交叉编译 Windows x64、Linux x64/ARM64、macOS Intel/Apple Silicon 五个客户端，并在前端构建前放入 `web/public/clients/`，最终随 Nitro 静态资源发布。登录后打开主导航「资源」即可下载；文件来自当前部署，与镜像内服务使用同一份源码，不依赖 GitHub Release，也不复制宿主机已编译的客户端。Windows 保留系统托盘和无控制台窗口，Linux/macOS 为命令行版本。`go`、`gofmt` 和 `python3` 也可在容器内的隔离任务环境中直接调用；Go 工具链使用运行镜像的目标架构，不复用构建机架构的编译器。

升级客户端前先退出旧进程。Linux/macOS 下载后需 `chmod +x 文件名` 再执行 `./文件名`；文件未签名，Windows/macOS 可能要求用户确认来源。首次在同一台电脑打开网站登录并确认本地站点授权，之后保持客户端运行即可。

## 数据和权限

| 路径 | 内容 |
|---|---|
| `/data/vega.db` | 会话、任务、配置与技能资源的 SQLite 权威存储 |
| `/data/.vega-identities/users.sqlite` | 受信启动器独占的用户ID→UID/GID映射，SQLite/MySQL部署都必须保留 |
| `/workspace/.vega-users/<用户ID>/workspace` | 该用户的默认云端工作区，权限0700 |
| `/workspace/.vega-users/<用户ID>/home` | 私有 HOME，包含技能缓存、浏览器 Profile；原 `Downloads` 中的文件不迁移 |
| `/workspace/.vega-users/<用户ID>/workspace/downloads` | 服务端私有浏览器的新下载；以该账号身份写入，不共享目录 |
| `/workspace/.vega-users/<用户ID>/tmp` | 私有临时目录，SSH 临时私钥正常结束/重启时清理 |
| `/data/chromium`、`/data/downloads`、`/data/skill-cache`、旧 `/workspace` 内容 | 旧数据原位保留，不自动迁移给某个用户 |

`browser_debug(kind="downloads")` 可查询下载记录；根据时间和文件名确定 ID 后，用 `downloadId` 查询实际保存路径。空列表不代表可以重试导出。更新镜像并重启服务后，新启动的浏览器使用新的保存目录。

如果已确认某站点使用 `showSaveFilePicker()` **只导出新副本**，管理员可以为服务设置 `VEGA_HEADLESS_EXPORT_ORIGINS=https://export.example.com`（多个精确来源用逗号分隔，默认关闭）。私有无头浏览器会在这些站点的顶层页面把新文件写入临时站点存储，关闭写入流时转成普通下载。以下载记录为准；不支持编辑已有文件、持久文件句柄、目录选择或嵌入页。不要给不明确的站点启用；页面在写入期间退出可能留下该站点的临时数据。

重建或删除容器不会删除命名卷。不要用多个运行中的容器同时共享同一个 Chromium profile。浏览器登录态**不会自动导入宿主机**，在容器浏览器中登录后由 profile 卷保留；订阅 CLI 凭据同样不会从宿主机自动复制。

网站账号仍在「账号与权限」创建。首次进入可执行工作台时自动分配 UID/GID（从10001起，避开已有系统账号），创建禁止交互登录的 `vega_u<UID>` 系统账号；重建镜像时按映射恢复，不回收旧 UID。用户私有目录外还有 root 拥有的组可遍历保护目录，因此任务不能靠 chmod 自己的工作区把它开放给其他用户。

入口需要容器内 root 管理身份，随后网站服务降权到 `node`（UID/GID1000），并将 HOME/USER/LOGNAME 设置为该服务账号，避免 CLI 配置探测误读 `/root`；任务清空额外组/capabilities并禁止提权。**不要覆盖入口或使用 `--user` 强制普通身份，也不需要 `--privileged`、Docker socket 或宿主机管理权限。** 身份执行器失败时请求报错，不以公共身份重试。云端 MCP 不继承或插值网站服务的环境变量；所需环境变量/凭据在相应热心市民的 MCP 配置中显式提供。

升级前备份两个卷。启动器会收紧旧数据顶层条目的组/其他用户权限，保留内容和原属主；遇到顶层符号链接或未知 UID 的旧数据会拒绝启动，需管理员先处理。热心市民原先隐式使用的服务端默认目录及沟通会话，会自动指向归属用户的私有工作区，聊天记录保留；已有任务绑定和显式项目路径不会自动转换，需确认文件归属后迁移，或在私有工作区新建任务。旧浏览器登录态也不会自动复制给新用户。

继续使用原来的两个命名卷即可；卷必须真实支持 POSIX UID/GID 和权限，设置后校验不符会拒绝启动。不要将多个服务共用的项目目录直接作为整个 `/workspace` bind mount：上述权限收紧会影响宿主文件。迁移既有项目应按用户 UID 放入其私有 workspace，保留身份数据库与工作区卷成对备份；不要挂整个 home、SSH目录、系统根目录或其他用户卷。

镜像构建后、挂生产卷之前可运行权限自检：

```sh
docker run --rm --entrypoint node vega:local /app/docker/isolation-check.mjs
```

该检查用临时目录验证不同 UID、文件/shell/符号链接/切目录越权拒绝、启动器不可访问、环境清理、浏览器管道、重启后身份稳定和身份数据库丢失时拒绝启动。Windows 单元测试不能替代此 Linux 检查。文件权限隔离不隔离网络、进程可见性、CPU/内存或内核；不要把凭据放在命令行参数里，强对抗代码仍需更强执行沙箱。

`/data` 中含会话、配置和敏感浏览器登录态。无桌面 keyring，Chromium 使用 basic password store；必须保护数据卷和备份，不能把本机加密当成数据库/卷被窃取后的保障。密码本可通过 `.env.docker` 设置独立 `VEGA_VAULT_KEY`（32字节 Base64 或64位hex），保存在数据库外，升级时保持不变。

## Chromium 沙箱

**默认保留 Chromium 沙箱，没有失败后自动加 `--no-sandbox`。** 宿主内核/容器运行时必须允许 Chromium 所需的 namespace/sandbox。某些 Docker 的 seccomp、AppArmor 或 user namespace 策略会拦截它；此时 Chromium 会退出，启动器会停止 Nitro 并报错，而不是假装扩展已安装。

优先按宿主安全策略允许非特权 Chromium 沙箱，不要直接授予 `--privileged` 或整个 `SYS_ADMIN`。如果只是隔离的可信测试环境，并且明确接受浏览器沙箱缺失的风险，可在启动参数中**显式**增加：

```sh
-e VEGA_CHROMIUM_NO_SANDBOX=1
```

此开关会在日志中告警。容器隔离不等于 Chromium 渲染器沙箱；关闭后访问恶意网页可能危及同容器的服务、数据库和挂载项目，不建议用于生产。

## 热心市民与系统状态

启动器只给同容器 Nitro 设置 `VEGA_BROWSER_MODE=isolated`：该模式明确声明控制对象是容器私有 Chromium，没有可抢占的宿主桌面，因此不依赖 `loginctl`/锁屏状态、不弹桌面接管倒计时。普通 Linux/Windows/macOS 运行方式不变，仍按实际桌面状态排队。不要对连接真实用户浏览器的常规部署设置此变量。

## 优雅停机、滚动发布与资源隔离

### 优雅停机与滚动发布（Graceful Shutdown & Drain）

容器默认以 `tini` → `cloud-supervisor.mjs` → `start.mjs` → Nitro 的层级运行。收到 `SIGTERM`/`SIGINT` 时，Nitro 会在进入 HTTP 停机等待前立即向所有活跃 SSE 流下发 `retry: 2000` 并关闭连接，使 Nitro 能够完整执行 `close` 钩子（等待活跃任务收尾、关闭私有浏览器与快照、SQLite WAL checkpoint、释放 MySQL 单活锁）。

- **编排器停机宽限期**：推荐在 Docker Compose / Kubernetes 中配置 `stop_grace_period: 35s`（`docker run --stop-timeout 35`），确保大于容器内进程停机预算。
- **停机超时参数**：
  - `VEGA_SHUTDOWN_GRACE_MS`（默认 `25000`）：`docker/start.mjs` 在向子进程组发送 `SIGTERM` 后等待 `SIGKILL` 的宽限时间（毫秒）。
  - `NITRO_SHUTDOWN_TIMEOUT`（未设置时默认 `10000`）：Nitro 自身 HTTP 排空与 `close` 钩子超时时间（毫秒），默认不超过 `VEGA_SHUTDOWN_GRACE_MS` 的一半，确保 Nitro 总能在被 `SIGKILL` 前优雅退出。
- **滚动发布排空（Drain Mode）**：
  1. 发布前使用管理员会话调用 `POST /api/admin/drain`（可选请求体 `{"waitMs": 15000}`，上限 `30000`）：服务进入排空状态，停止调度新任务/新定时运行并让已在进行中的任务与对话轮次自然完成，返回 `{ ok, draining, drained, activeTurns, busyTasks }`。
  2. 就绪探针 `GET /api/health?ready=1` 在排空或 MySQL 单活锁丢失时返回 HTTP `503`（并在 JSON 中携带 `draining` 与 `lockLost` 字段），便于负载均衡器提前摘除流量。
  3. 存活探针 `GET /api/health` 在 MySQL 单活锁丢失时同样返回 HTTP `503`，促使容器编排器重启异常实例而非保留静默僵尸节点；如需在锁丢失时立即主动触发进程退出，可额外设置 `VEGA_EXIT_ON_LOCK_LOST=1`。

```yaml
services:
  vega:
    image: vega:local
    stop_grace_period: 35s
    shm_size: 1g
    mem_limit: 4g
    pids_limit: 1024
    environment:
      VEGA_SHUTDOWN_GRACE_MS: "25000"
      NITRO_SHUTDOWN_TIMEOUT: "10000"
      VEGA_HEADLESS_MAX_OLD_SPACE_MB: "512"
      VEGA_HEADLESS_RENDERER_LIMIT: "4"
```

### 多用户 Chromium 内存与 cgroup 隔离建议

云端多用户隔离基于独立 POSIX UID/GID，本身不限制单用户的 CPU/内存用量。由于多个用户的私有无头 Chromium 与 Nitro、SQLite、`sharp` 共享同一个容器 cgroup，重型 SPA 或大图表页面可能导致单个浏览器进程的内存尖峰触发容器级 OOM 并波及 Nitro：

- **`VEGA_HEADLESS_MAX_OLD_SPACE_MB`**：为每个私有 Chromium 渲染进程设置 V8 老生代堆上限（默认 `512`，范围 `128`–`8192`，设 `0`/`off` 关闭，对应 `--js-flags=--max-old-space-size=<MB>`），避免单个重页面无限膨胀。
- **`VEGA_HEADLESS_RENDERER_LIMIT`**：限制每个私有 Chromium 实例的渲染进程数上限（默认 `4`，范围 `1`–`32`，设 `0`/`off` 关闭，对应 `--renderer-process-limit=<N>`），防止多标签页并发耗尽进程数与内存。
- **`VEGA_HEADLESS_DISABLE_BG_THROTTLING`**：私有无头浏览器默认允许后台标签页节流以节省 CPU；仅在确实需要后台定时器不降频时显式设置 `VEGA_HEADLESS_DISABLE_BG_THROTTLING=1`。
- **容器与 cgroup 建议**：
  - 始终配置容器内存上限（`--memory` / `mem_limit`）、合理共享内存（`--shm-size=1g`）与进程数上限（`--pids-limit=1024` 或按并发用户数调整）。
  - 在高密度多租户生产环境中，建议启用宿主机 cgroup v2 内存软限（`memory.high`）与硬限（`memory.max`），并对容器配置重启策略（`--restart unless-stopped`）及健康检查；若存在高对抗或超大内存渲染负载，建议将浏览器执行层拆分至独立 cgroup / 独立工作节点以彻底隔离主 Nitro 服务。

## 更新和限制

重新构建镜像、保留数据卷后替换容器即可；扩展随镜像更新，下一次启动仍自动加载。镜像在 Linux 中执行 `npm ci` 和构建，不复制本机 `.output`/`node_modules`，避免把 Windows 的 `sharp` 二进制带进 Linux；`.dockerignore` 只允许构建输入，排除数据库和密钥。

无头镜像不附带 VNC/noVNC 桌面，也不能操作系统原生对话框。人工需要可视浏览器时应另行部署受控桌面，不能把这个镜像当作宿主浏览器的自动安装器。构建/启动需要能访问 npm、Go 模块代理和 Debian 软件源；Linux Chromium 的实际扩展加载与沙箱兼容性仍须在目标 Docker 环境验收。

## GitHub Actions 构建应用镜像

独立的 **Build Vega application image** 工作流在合入 `master` 后，用 GitHub 托管 Linux x64 runner 从该次提交的 `Dockerfile` 构建 `linux/amd64` 应用镜像。它与 Deploy 8317 完全分开，不连接服务器、不改动现有部署脚本、配置或数据卷。PR 执行构建和容器验收但不发布；master 上只有通过验收的镜像才会自动推送到仓库的 GHCR 包，包的可见性保持原有权限。

标准应用镜像支持默认 SQLite，也支持显式设置 `DB_TYPE=mysql`、`MYSQL_HOST`、`MYSQL_USER`、`MYSQL_DATABASE`、`MYSQL_PASSWORD` 的 MySQL 8.4 部署。工作流通过两种真实数据库容器运行方式、持久数据及工作区在容器替换后恢复、私有 UID 隔离与客户端二进制清单检查后，才保留正式镜像。现有 `Dockerfile.mysql` 和 Compose 配置保持不变。

对应 master workflow run 的最后一项 **Verify a fresh registry pull** 会打印提交、平台、镜像大小及经过另一个全新 runner 实际拉取验证的 digest。镜像使用唯一的 `sha-<commit>-run-<run-id>-<attempt>` 标签，不推送浮动 `latest`；任意机器仍应以固定 digest 为准。公开包可直接拉取，私有包需已授权的只读访问，不改变包可见性。

```sh
# 使用流水线给出的完整 sha256 digest（不是这个占位符）
docker pull --platform linux/amd64 ghcr.io/llyb120/vega@sha256:<digest>
```

同一次 workflow run 还短期保留实际受测试镜像压缩包及 SHA256 校验文件。只重试失败的发布 job 时，复用该次 run 中已通过验收的构建产物；若保留期已过，请重新运行全部 jobs。可在发布前后的故障诊断中下载并解压 ZIP 后执行：

```sh
sha256sum -c vega-image.sha256
docker load -i vega-image.tar.gz
docker image inspect vega-ci-image:tested --format '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}'
```

上述命令只下载/载入并检查镜像，不启动或替换正在运行的服务。镜像中没有实际部署密码、数据库与用户工作区；后续部署继续使用各自现有的配置与持久卷。

## 可选：每用户一个独立 Docker 执行容器（单机）

原来单容器的隔离 UID/GID 方式是默认配置，原 `docker run`、SQLite、MySQL Compose 以及 `.env.docker` 不需要改。只有显式选择 `VEGA_CLOUD_BACKEND=owner-docker` 并启动独立 manager 才会使用新方式。此次不支持 Kubernetes，也不修改现有任务与会话归属。

详细配置、迁移、回退和新模式网络限制见 [每用户 Docker 执行后端](owner-docker.md)。
