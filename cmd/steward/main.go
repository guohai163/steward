package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"steward/internal/auth"
	"steward/internal/objects"
	"steward/internal/platform"
	"steward/internal/postgres"
)

const defaultData = ".steward-data"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdin, os.Stdout, os.Stderr); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, in io.Reader, out, errOut io.Writer) error {
	const usage = "用法：steward init -email 邮箱 [-name 名称] [-data 目录] 、steward migrate [-data 目录] 或 steward serve [-addr 地址] [-container] [-data 目录] [-web 构建目录] [-max-upload 字节数]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprintln(out, usage)
		return nil
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	flags.SetOutput(errOut)
	data := flags.String("data", defaultData, "私有数据目录")
	switch args[0] {
	case "init":
		email := flags.String("email", "", "初始管理员邮箱")
		name := flags.String("name", "Administrator", "管理员显示名称")
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		if flags.NArg() != 0 || *email == "" {
			return errors.New("init 需要通过 -email 指定初始管理员邮箱")
		}
		return initialize(ctx, *data, *name, *email, in, out)
	case "migrate":
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		if flags.NArg() != 0 {
			return errors.New("migrate 仅接收 -data 数据目录")
		}
		lock, err := lockDataDir(*data)
		if err != nil {
			return err
		}
		defer lock.Close()
		db, err := postgres.Open(ctx, os.Getenv("STEWARD_DATABASE_URL"))
		if err != nil {
			return err
		}
		defer db.Close()
		if err := platform.ImportPostgres(db, *data); err != nil {
			return err
		}
		fmt.Fprintln(out, "旧账户与目录已迁入 PostgreSQL。")
		return nil
	case "serve":
		addr := flags.String("addr", "127.0.0.1:8080", "回环监听地址")
		container := flags.Bool("container", false, "允许通过 Docker 转发端口时监听 0.0.0.0")
		web := flags.String("web", "web/dist", "前端构建目录；空值仅启动 API")
		limit := flags.Int64("max-upload", 64<<20, "每次上传的最大字节数")
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		if flags.NArg() != 0 || *limit <= 0 || *limit == 1<<63-1 {
			return errors.New("请使用有效的 serve 参数和上传大小")
		}
		return serve(ctx, *data, *addr, *web, *limit, *container, errOut)
	default:
		return errors.New(usage)
	}
}

func initialize(ctx context.Context, data, name, email string, in io.Reader, out io.Writer) error {
	lock, err := lockDataDir(data)
	if err != nil {
		return err
	}
	defer lock.Close()
	db, err := postgres.Open(ctx, os.Getenv("STEWARD_DATABASE_URL"))
	if err != nil {
		return err
	}
	defer db.Close()
	users, err := auth.OpenPostgres(db, false)
	if err != nil {
		return err
	}
	if len(users.Users()) != 0 {
		return errors.New("此数据目录已初始化")
	}
	if err := checkLegacyData(data); err != nil {
		return err
	}
	password := os.Getenv("STEWARD_ADMIN_PASSWORD")
	if password == "" {
		scanner := bufio.NewScanner(io.LimitReader(in, 512))
		if !scanner.Scan() {
			return errors.New("请通过标准输入或 STEWARD_ADMIN_PASSWORD 提供密码")
		}
		password = scanner.Text()
	}
	seed := os.Getenv("STEWARD_ADMIN_TOTP_SECRET")
	enroll, err := users.Bootstrap(name, email, password, seed)
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "管理员已创建：%s\n", enroll.User.Email)
	if seed == "" {
		fmt.Fprintf(out, "身份验证器设置密钥（Base32，30 秒，6 位）：%s\n", enroll.TOTPSecret)
	}
	return nil
}

func checkLegacyData(data string) error {
	for _, name := range []string{"accounts.json", "catalog.json"} {
		_, err := os.Stat(filepath.Join(data, name))
		if err == nil {
			return errors.New("发现旧账户或目录，请使用 migrate 导入")
		}
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// The caller holds both the data directory lock and the PostgreSQL session lock.
func bootstrapAdmin(users *auth.Store, data string, output io.Writer) error {
	if len(users.Users()) != 0 {
		return nil
	}
	if err := checkLegacyData(data); err != nil {
		return err
	}
	email := strings.TrimSpace(os.Getenv("STEWARD_ADMIN_EMAIL"))
	if email == "" {
		return errors.New("首次启动请在 .env 中配置 STEWARD_ADMIN_EMAIL，并通过环境变量传入服务以自动初始化管理员")
	}
	password := auth.GeneratePassword()
	enroll, err := users.Bootstrap("Administrator", email, password, "")
	if err != nil {
		return fmt.Errorf("自动初始化管理员失败: %w", err)
	}
	now := time.Now()
	code, err := enroll.TOTPCode(now)
	if err != nil {
		return err
	}
	fmt.Fprintf(output, "管理员已自动创建：%s\n"+
		"初始密码：%s\n"+
		"身份验证器设置密钥（Base32，30 秒，6 位）：%s\n"+
		"当前 OTP 验证码：%s（有效至 %s）\n"+
		"请将设置密钥添加到身份验证器，后续登录使用身份验证器中的动态验证码。\n",
		enroll.User.Email, password, enroll.TOTPSecret, code, now.Truncate(30*time.Second).Add(30*time.Second).Format(time.RFC3339))
	return nil
}

func localHost(host string) bool {
	return strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback()
}

func listenAddress(addr string, container bool) (string, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || !(localHost(host) || (container && host == "0.0.0.0")) {
		return "", errors.New("请指定回环监听地址与端口，例如 127.0.0.1:8080；使用 -container 时也可指定 0.0.0.0")
	}
	number, err := strconv.ParseUint(port, 10, 16)
	if err != nil {
		return "", errors.New("监听端口无效")
	}
	if strings.EqualFold(host, "localhost") {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, strconv.FormatUint(number, 10)), nil
}

func serve(ctx context.Context, data, addr, web string, limit int64, container bool, output io.Writer) error {
	publicHost, err := proxyHost(os.Getenv("STEWARD_PUBLIC_ORIGIN"))
	if err != nil {
		return err
	}
	loginPath, err := configuredLoginPath(os.Getenv("STEWARD_LOGIN_TOKEN"))
	if err != nil {
		return err
	}
	var trustedProxy net.IP
	if value := os.Getenv("STEWARD_TRUSTED_PROXY_IP"); value != "" {
		trustedProxy = net.ParseIP(value)
		if trustedProxy == nil || trustedProxy.IsUnspecified() || publicHost == "" {
			return errors.New("STEWARD_TRUSTED_PROXY_IP 需要指定单个反向代理 IP，并配置 STEWARD_PUBLIC_ORIGIN")
		}
	}
	addr, err = listenAddress(addr, container)
	if err != nil {
		return err
	}
	lock, err := lockDataDir(data)
	if err != nil {
		return err
	}
	defer lock.Close()
	db, err := postgres.Open(ctx, os.Getenv("STEWARD_DATABASE_URL"))
	if err != nil {
		return err
	}
	defer db.Close()
	users, err := auth.OpenPostgres(db, publicHost != "")
	if err != nil {
		return err
	}
	if err := bootstrapAdmin(users, data, output); err != nil {
		return err
	}
	blobs, err := objects.New(filepath.Join(data, "objects"))
	if err != nil {
		return err
	}
	defer blobs.Close()
	p, err := platform.OpenPostgres(db, data, users, blobs, limit)
	if err != nil {
		return err
	}
	static, err := openBuild(web, data)
	if err != nil {
		return err
	}
	if static != nil {
		defer static.Close()
	}
	api := p.Handler()
	mux := http.NewServeMux()
	mux.Handle("/api/v1/", api)
	mux.Handle("/s3/", api)
	mux.Handle("/", frontend(static, loginPath))
	server := &http.Server{
		Handler:           acceptHosts(mux, publicHost, trustedProxy),
		ReadHeaderTimeout: 8 * time.Second, ReadTimeout: 5 * time.Minute, WriteTimeout: 5 * time.Minute, IdleTimeout: 60 * time.Second,
		MaxHeaderBytes: 64 << 10,
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	defer ln.Close()
	workers, cancelWorkers := context.WithCancel(ctx)
	workersDone := make(chan struct{})
	go func() { defer close(workersDone); p.StartWorkers(workers) }()
	defer func() { cancelWorkers(); <-workersDone }()
	origin := "http://" + ln.Addr().String()
	if publicHost != "" {
		origin = "https://" + publicHost
	}
	fmt.Fprintf(output, "Steward 服务已启动  %s/\n", origin)
	done := make(chan error, 1)
	go func() { done <- server.Serve(ln) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		grace, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := server.Shutdown(grace); err != nil {
			server.Close()
			return err
		}
		err := <-done
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

// The reverse proxy preserves Host because it is covered by S3 signatures.
func proxyHost(origin string) (string, error) {
	if origin == "" {
		return "", nil
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return "", errors.New("STEWARD_PUBLIC_ORIGIN 需要完整的 HTTPS 站点地址")
	}
	return u.Host, nil
}

func acceptHosts(next http.Handler, publicHost string, trustedProxy net.IP) http.Handler {
	guard := http.NewCrossOriginProtection().Handler(next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if name, _, err := net.SplitHostPort(host); err == nil {
			host = name
		} else if host == "[::1]" {
			host = "::1"
		}
		if !localHost(host) && (publicHost == "" || !strings.EqualFold(r.Host, publicHost)) {
			http.Error(w, "请求主机未经配置", http.StatusForbidden)
			return
		}
		// Trust the public client's IP only on connections from the reverse proxy.
		if publicHost != "" && strings.EqualFold(r.Host, publicHost) {
			peer, _, _ := net.SplitHostPort(r.RemoteAddr)
			peerIP := net.ParseIP(peer)
			if client := net.ParseIP(r.Header.Get("X-Real-IP")); client != nil && peerIP != nil && (peerIP.IsLoopback() || peerIP.Equal(trustedProxy)) {
				r.RemoteAddr = net.JoinHostPort(client.String(), "0")
			}
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "same-origin")
		guard.ServeHTTP(w, r)
	})
}
