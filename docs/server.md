# 运行 Steward Go 服务

从项目根目录执行下列命令。服务使用 Go 1.25 或更高版本，支持 Linux、macOS 及提供目录文件锁的 BSD 系统。构建前端需要 Node.js 24 和 npm。

## 构建前端

```sh
npm --prefix web ci
npm --prefix web run build
```

## 初始化第一个管理员

每个数据目录只需初始化一次。将示例邮箱换成实际的管理员邮箱。密码必须恰好 32 个字符，包括大写字母、小写字母、数字和符号。下面的命令适用于 Bash 和 zsh，输入密码时终端会隐藏字符。

```sh
printf '管理员密码：'
IFS= read -rs steward_password
printf '\n'
printf '%s\n' "$steward_password" | go run ./cmd/steward init -email admin@example.com
unset steward_password
```

初始化成功时，终端会显示一次随机生成的 Base32 设置密钥。将它添加到身份验证器，选择基于时间的 6 位验证码，周期为 30 秒。初次登录会核对该验证码，成功后账号会显示已绑定 TOTP。

自动化环境可以通过 `STEWARD_ADMIN_PASSWORD` 提供密码，也可通过 `STEWARD_ADMIN_TOTP_SECRET` 指定已有的 Base32 设置密钥。使用预置设置密钥时，命令仅输出管理员邮箱。

## 启动与登录

```sh
go run ./cmd/steward serve
```

打开 [Go 服务工作空间](http://127.0.0.1:8080/live)，输入管理员邮箱、密码和当前动态验证码。浏览器使用 HttpOnly 会话 Cookie。会话最长为 8 小时，服务重启后需重新登录。同一验证码只可成功登录一次，短时间内重新登录时需等待身份验证器显示新验证码。

此版本面向本机单实例运行，监听回环地址。Go 服务托管 `web/dist` 中的前端以及 `/api/v1/` 接口。交互原型仍可从[原型首页](http://127.0.0.1:8080/)进入。按 Ctrl+C 可停止服务，正在处理的请求最多有 30 秒完成。

| 参数 | 默认值 | 用途 |
| --- | --- | --- |
| `init/serve -data` | `.steward-data` | 账户、目录元数据与对象文件的私有目录。两个命令使用同一个目录，权限为 0700 |
| `init -name` | `Administrator` | 初始管理员的显示名称 |
| `serve -addr` | `127.0.0.1:8080` | 回环 IP 或 localhost 加端口 |
| `serve -web` | `web/dist` | 前端构建目录，传入空字符串即可只运行 API |
| `serve -max-upload` | `67108864` | 单次上传的字节上限，默认 64 MiB |

服务在启动时独占数据目录并清理异常退出留下的隔离区临时上传。进程退出后，系统自动释放目录锁。备份时先停止服务，再复制完整数据目录，并保持其私有权限。

开发前端时，在一个终端执行 `go run ./cmd/steward serve -web ''`，在另一个终端执行 `npm --prefix web run dev`。Vite 将 API 请求代理到本机 8080 端口。[开发工作空间](http://127.0.0.1:5173/live)

## 首次文件接入

1. 管理员登录工作空间，创建本地桶。在「用户与授权」中创建账户、分发其 TOTP 注册密钥，并按桶授予用户或组只读、只写或读写权限。
2. 持有人签发访问 Key，填写桶、可选的子目录、访问模式、到期时间和用途。写入权限需要至少一条启用的文件头规则。签发时展示一次 Secret Key，服务端保存其摘要。
3. 在「文件传输」选择 Key 和桶内相对路径进行上传，随后使用有读权限的 Key 下载。服务端根据真实文件头判定类型，同名路径返回 HTTP 409。可在「操作记录」中查看对应 Key 的授权、拦截及读取事件。

外部业务的服务端可以用 HTTP Basic（用户名为 Key ID，密码为 Secret Key）向 `POST /api/v1/tickets` 发送 JSON。请求中的 `keyId` 必须和凭据相符，例如：

```json
{"keyId":"<公开 Key ID>","path":"images/banner.png","operation":"upload"}
```

成功响应包含 `token` 和 `expiresAt`。浏览器持该票据向 `POST /api/v1/transfer` 发送 `Authorization: Bearer <token>` 及文件原始字节。票据绑定 Key、对象路径和操作，有效期最长五分钟，使用一次即失效。下载时以 `download` 申请票据，再向同一传输端点提交空请求体。业务服务端保管长期 Secret Key。真实服务目前通过同源页面提供浏览器传输。
