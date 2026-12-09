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
	const usage = "用法：steward init -email 邮箱 [-name 名称] [-data 目录] 或 steward serve [-addr 地址] [-data 目录] [-web 构建目录] [-max-upload 字节数]"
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
		return initialize(*data, *name, *email, in, out)
	case "serve":
		addr := flags.String("addr", "127.0.0.1:8080", "回环监听地址")
		web := flags.String("web", "web/dist", "前端构建目录；空值仅启动 API")
		limit := flags.Int64("max-upload", 64<<20, "每次上传的最大字节数")
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		if flags.NArg() != 0 || *limit <= 0 || *limit == 1<<63-1 {
			return errors.New("请使用有效的 serve 参数和上传大小")
		}
		return serve(ctx, *data, *addr, *web, *limit, errOut)
	default:
		return errors.New(usage)
	}
}

func initialize(data, name, email string, in io.Reader, out io.Writer) error {
	lock, err := lockDataDir(data)
	if err != nil {
		return err
	}
	defer lock.Close()
	users, err := auth.Open(data, false)
	if err != nil {
		return err
	}
	if len(users.Users()) != 0 {
		return errors.New("此数据目录已初始化")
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

func localHost(host string) bool {
	return strings.EqualFold(host, "localhost") || net.ParseIP(host).IsLoopback()
}

func listenAddress(addr string) (string, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || !localHost(host) {
		return "", errors.New("请指定回环监听地址与端口，例如 127.0.0.1:8080")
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

func serve(ctx context.Context, data, addr, web string, limit int64, output io.Writer) error {
	addr, err := listenAddress(addr)
	if err != nil {
		return err
	}
	lock, err := lockDataDir(data)
	if err != nil {
		return err
	}
	defer lock.Close()
	users, err := auth.Open(data, false)
	if err != nil {
		return err
	}
	if len(users.Users()) == 0 {
		return errors.New("请先执行 steward init -email 邮箱 初始化管理员")
	}
	blobs, err := objects.New(filepath.Join(data, "objects"))
	if err != nil {
		return err
	}
	defer blobs.Close()
	p, err := platform.Open(data, users, blobs, limit)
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
	mux.Handle("/", frontend(static))
	server := &http.Server{
		Handler:           localRequests(mux),
		ReadHeaderTimeout: 8 * time.Second, ReadTimeout: 5 * time.Minute, WriteTimeout: 5 * time.Minute, IdleTimeout: 60 * time.Second,
		MaxHeaderBytes: 64 << 10,
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	defer ln.Close()
	fmt.Fprintf(output, "Steward 服务已启动  http://%s/live\n", ln.Addr())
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

// Only the listening machine can open the service. Reject arbitrary Host names
// as well to protect browser clients against DNS rebinding.
func localRequests(next http.Handler) http.Handler {
	guard := http.NewCrossOriginProtection().Handler(next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if name, _, err := net.SplitHostPort(host); err == nil {
			host = name
		} else if host == "[::1]" {
			host = "::1"
		}
		if !localHost(host) {
			http.Error(w, "请求主机不在本机范围", http.StatusForbidden)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "same-origin")
		guard.ServeHTTP(w, r)
	})
}
