# 运行 Steward Go 服务

从项目根目录执行下列命令。服务使用 Go 1.25 或更高版本，支持 Linux、macOS 及提供目录文件锁的 BSD 系统。构建前端需要 Node.js 24 和 npm。容器方式见 [Docker Compose 部署说明](deployment.md)。

## 构建前端

```sh
npm --prefix web ci
npm --prefix web run build
```

## 配置 PostgreSQL

创建一个专用数据库并让 Steward 的数据库用户拥有该库的建表权限。启动、初始化和迁移都使用环境变量 `STEWARD_DATABASE_URL`。以下示例使用本机 PostgreSQL 的 Unix socket 和当前系统用户；将 socket 目录替换为本机实际路径。

```sh
createdb steward
export STEWARD_DATABASE_URL="dbname=steward host=/tmp"
```

也可以提供 pgx 支持的 PostgreSQL 连接 URL。远程数据库可使用 `sslmode=verify-full` 并配置可信根证书。服务首次连接时创建 `steward` schema。账户、授权、组成员、桶、对象目录、访问 Key、审核配置和审计事件分别持久化到对应表中。对象内容保存在桶配置的磁盘或远端存储。

### 从旧 JSON 存储迁移

停止旧版本并备份完整数据目录，把连接配置指向新建的空数据库。已有数据请直接执行迁移命令。

```sh
go run ./cmd/steward migrate -data .steward-data
go run ./cmd/steward serve -data .steward-data
```

导入事务保留账户 ID、密码校验信息、TOTP 状态、对象路径、授权、Key 和审计历史；任何一项写入失败都会回滚整次导入。已有目标账户或目录时会拒绝重复导入。原始 JSON 文件仍在原位置。完成后继续使用同一数据目录，`.catalog-id` 是与数据库记录配对的目录标识。

每日统计按上海时间结算。迁移时依据旧目录中现存文件的创建或首次发现时间回填；升级前已删除且没有历史统计的对象无法回填。迁移后，每次目录变更同步保存当日新增数量、体积与容量净变化，远程删除保留原有新增记录。

## 初始化第一个管理员

首次启动时，程序读取环境变量 `STEWARD_ADMIN_EMAIL`，在空账户库中自动创建管理员。将示例邮箱换成实际地址。

```sh
export STEWARD_ADMIN_EMAIL=admin@example.com
go run ./cmd/steward serve
```

Docker Compose 从部署目录的 `.env` 读取并传入 `STEWARD_ADMIN_EMAIL`。直接运行二进制时，通过进程环境传入。创建成功后，服务日志输出随机生成的 32 位复杂密码、Base32 TOTP 设置密钥和带过期时间的当前六位验证码。将设置密钥添加到身份验证器，选择基于时间的 6 位验证码，周期为 30 秒。初次登录会核对验证码，成功后账号显示已绑定 TOTP。

自动初始化仅在数据库账户表为空时执行。后续启动复用已保存的账户，初始化凭据只在创建成功时输出一次。数据目录中存在旧版 `accounts.json` 或 `catalog.json` 时，先通过 `migrate` 导入已有账户。

### 手动指定初始凭据

需要指定初始密码时，可以在首次启动前使用 `init` 命令。密码必须恰好 32 个字符，包括大写字母、小写字母、数字和符号。下面的命令适用于 Bash 和 zsh，输入密码时终端会隐藏字符。

```sh
printf '管理员密码：'
IFS= read -rs steward_password
printf '\n'
printf '%s\n' "$steward_password" | go run ./cmd/steward init -email admin@example.com
unset steward_password
```

初始化成功时，终端会显示一次随机生成的 Base32 设置密钥。将它添加到身份验证器，选择基于时间的 6 位验证码，周期为 30 秒。初次登录会核对该验证码，成功后账号会显示已绑定 TOTP。

`init` 命令也可以通过 `STEWARD_ADMIN_PASSWORD` 提供密码，通过 `STEWARD_ADMIN_TOTP_SECRET` 指定已有的 Base32 设置密钥。使用预置设置密钥时，命令仅输出管理员邮箱。容器内手动执行 `init` 时，使用 `-data /var/lib/steward/data`，与服务启动的数据路径一致。

## 启动与登录

在项目根目录的私有 `.env` 中设置 `STEWARD_LOGIN_TOKEN`，值由 `openssl rand -hex 16` 生成。直接运行 Go 服务时，从已配置的 `.env` 导出该变量。

```sh
set -a
. ./.env
set +a
go run ./cmd/steward serve
```

访问本机的 `http://127.0.0.1:8080/login/<随机值>`，将占位符换成部署时配置的值。输入管理员邮箱、密码和当前动态验证码后进入 `/live`。浏览器使用 HttpOnly 会话 Cookie。会话最长为 8 小时，服务重启后需重新登录。同一验证码只可成功登录一次，短时间内重新登录时需等待身份验证器显示新验证码。

此版本面向本机单实例运行，监听回环地址。Go 服务托管 `web/dist` 中的前端以及 `/api/v1/` 接口。交互原型仍可从[原型首页](http://127.0.0.1:8080/demo/)进入。按 Ctrl+C 可停止服务，正在处理的请求最多有 30 秒完成。

| 参数 | 默认值 | 用途 |
| --- | --- | --- |
| `init/serve/migrate -data` | `.steward-data` | 本地对象、隔离区和目录标识的私有目录。所有命令使用同一个目录，权限为 0700 |
| `init -name` | `Administrator` | 初始管理员的显示名称 |
| `serve -addr` | `127.0.0.1:8080` | 回环 IP 或 localhost 加端口 |
| `serve -container` | 关闭 | 容器内使用时允许 `-addr 0.0.0.0:8080` |
| `serve -web` | `web/dist` | 前端构建目录，传入空字符串即可只运行 API |
| `serve -max-upload` | `67108864` | 单次上传的字节上限，默认 64 MiB |

服务在启动时独占数据目录并清理异常退出留下的隔离区临时上传。进程退出后，系统自动释放目录锁。备份时先停止服务，用 pg_dump 备份数据库，同时复制完整数据目录和额外配置的磁盘目录。恢复时使用同一批次的数据库与对象备份。

开发前端时，在一个终端执行 `go run ./cmd/steward serve -web ''`，在另一个终端执行 `npm --prefix web run dev`。Vite 将 API 请求代理到本机 8080 端口。Vite 从项目根目录的 `.env` 读取同一配置，在 `http://127.0.0.1:5173/login/<随机值>` 提供正式登录页。

供其他业务服务器接入时，可以在同机配置 HTTPS 反向代理，将请求转发至 Go 回环监听地址。设置 `STEWARD_PUBLIC_ORIGIN=https://storage.example.com`，代理转发时保留客户端的 Host、路径和查询参数，以便校验 S3 签名。代理应以实际客户端 IP 覆盖 `X-Real-IP`，供审计与登录限流使用。此模式启用 Secure 会话 Cookie，S3 Endpoint 为该站点下的 `/s3`。

## 首次文件接入

1. 管理员创建本地桶或登记现有远程桶，创建用户并分发 TOTP 注册密钥，按桶授予用户或组只读、只写或读写权限。管理菜单可单独授权给组。登录用户可在账户安全页重绑验证器或生成一次性恢复码。
2. 持有人签发访问 Key，选择桶、可选子目录、权限和协议，并填写到期时间与用途。可写 Key 选择文件头白名单或 AI 加关键词策略。Secret Key 只在签发响应中返回。服务端保存 POST Key 的摘要，并为 S3 Key 保存验签所需的密钥。
3. 在文件目录中使用 POST Key 上传，或从 S3 客户端使用 S3 Key。上传成功后可按桶权限或 Key 权限下载。相同逻辑路径再次上传返回 HTTP 409。文件详情显示待审核、已拦截、已放行或远程已索引状态。可在个人记录中按 Key 查询实际访问与样本验证结果。

外部业务的服务端可以用 HTTP Basic（用户名为 Key ID，密码为 Secret Key）向 `POST /api/v1/tickets` 发送 JSON。请求中的 `keyId` 必须和凭据相符，例如：

```json
{"keyId":"<公开 Key ID>","path":"images/banner.png","operation":"upload"}
```

成功响应包含 `token` 和 `expiresAt`。浏览器持该票据向 `POST /api/v1/transfer` 发送 `Authorization: Bearer <token>` 及文件原始字节。票据绑定 Key、对象路径和操作，有效期最长五分钟，使用一次即失效。下载时以 `download` 申请票据，再向同一传输端点提交空请求体。业务服务端保管长期 Secret Key。真实服务目前通过同源页面提供浏览器传输。

## 本地磁盘和远程桶索引

默认磁盘位于数据目录下的 `bucket-data`。可在启动前通过 `STEWARD_STORAGE_ROOTS` 登记其他已挂载的磁盘，例如 `{"archive":"/mnt/steward-archive"}`。根目录需要预先存在，且仅目录所有者可写。创建本地桶时选择磁盘、相对目录和逻辑配额。监控分别显示桶剩余配额和挂载卷的实际可用空间。

远程代理桶需要 S3 服务根地址、区域、物理桶名和访问凭据。索引默认每 15 分钟运行一次，可以在桶管理调整间隔、立即索引、取消或重试。服务按页读取对象列表，完整扫描成功后才替换目录。已索引对象的下载校验 ETag，远端内容发生变更时需要重新索引。远程写入要求后端支持条件创建，以避免覆盖已有对象。

## S3 客户端

将 Endpoint 配置为 `http://127.0.0.1:8080/s3`，使用 path-style 寻址和平台签发的 S3 Key，桶名填写 Steward 中的逻辑桶名。服务器支持采用 Authorization 请求头的 AWS Signature Version 4。

| 操作 | 支持范围 |
| --- | --- |
| `ListObjectsV2` | 前缀、分隔符和分页，结果限于 Key 的授权目录 |
| `PutObject` | 单次请求上传，`x-amz-content-sha256` 提供完整文件的 SHA-256，服务端核对摘要并执行所选审核 |
| `GetObject`、`HeadObject` | 读取完整对象或查询元数据，必须具有读权限 |

当前协议范围不含分片上传、流式分块签名、预签名 URL、Range 下载和对象删除。客户端需配置单次上传并发送实际内容摘要。

## 审核、告警与审计

- **文件头**。提供 PNG、JPEG、PDF、ZIP 预设，可自定义 MIME、十六进制签名和字节偏移。「验证文件头」可以在保存规则后上传样本查看匹配结果。
- **AI 加关键词**。管理员配置模型服务的完整 HTTP(S) 接口地址、模型标识和按需使用的凭据，将提示词绑定到已启用的模型。专用审核接口读取 `results[].flagged`，通用多模态接口使用聊天消息、管理员提示词和结构化判定。支持 UTF-8 文本（128 KiB 以内）、PNG 和 JPEG（8 MiB 以内）。图片策略还要求模型返回 OCR 文本用于关键词比对。模型不可用、响应不完整或策略变化都会阻止文件放行。上传请求等待核查完成。
- **告警**。设置 SMTP 发件人、收件人以及 TLS 或 STARTTLS 后可发送测试邮件。服务检查容量阈值、远程索引失败和最近一小时的异常请求，记录投递结果。持续告警在首次成功投递后去重，恢复后再次触发时会重新投递。
- **审计**。管理审计支持按 Key、日期、类型、结果或关键字检索。普通用户仅能查询本人 Key 的记录。已拦截的文件保留审核元数据供查询。

## 验证

运行 `go test -race ./...`、`go vet ./...`、`npm --prefix web test` 和 `npm --prefix web run build`。要执行 PostgreSQL 迁移及重启的集成测试，另设 `STEWARD_TEST_DATABASE_URL` 指向独立测试实例上具备创建数据库权限的连接。测试创建随机命名的数据库并在结束时清理。
