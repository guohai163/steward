package platform

import (
	"context"
	"crypto/tls"
	"fmt"
	"mime"
	"net"
	"net/mail"
	"net/smtp"
	"strconv"
	"strings"
	"time"
)

func validateMail(n NotificationSettings) error {
	if n.Port < 1 || n.Port > 65535 || n.Threshold < 1 || n.Threshold > 100 {
		return bad(400, "端口或告警阈值无效。")
	}
	if n.Encryption != "TLS" && n.Encryption != "STARTTLS" {
		return bad(400, "请选择 TLS 或 STARTTLS。")
	}
	if n.Host == "" || strings.ContainsAny(n.Host, " /\t\r\n@") || strings.ContainsAny(n.Username+n.From+n.Recipients, "\r\n") {
		return bad(400, "SMTP 服务地址无效。")
	}
	if _, err := mail.ParseAddress(n.From); err != nil {
		return bad(400, "发件地址无效。")
	}
	if addrs, err := mail.ParseAddressList(n.Recipients); err != nil || len(addrs) == 0 {
		return bad(400, "请输入有效的收件地址。")
	}
	return nil
}
func deliverMail(ctx context.Context, n NotificationSettings, password, subject, body string, config *tls.Config) error {
	if err := validateMail(n); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort(n.Host, strconv.Itoa(n.Port)))
	if err != nil {
		return err
	}
	defer conn.Close()
	return smtpExchange(ctx, conn, n, password, subject, body, config)
}
func smtpExchange(ctx context.Context, conn net.Conn, n NotificationSettings, password, subject, body string, config *tls.Config) error {
	deadline, _ := ctx.Deadline()
	_ = conn.SetDeadline(deadline)
	if config == nil {
		config = &tls.Config{ServerName: n.Host, MinVersion: tls.VersionTLS12}
	}
	if n.Encryption == "TLS" {
		conn = tls.Client(conn, config)
	}
	client, err := smtp.NewClient(conn, n.Host)
	if err != nil {
		return err
	}
	defer client.Close()
	if n.Encryption == "STARTTLS" {
		if err = client.StartTLS(config); err != nil {
			return err
		}
	}
	if n.Username != "" {
		if err = client.Auth(smtp.PlainAuth("", n.Username, password, n.Host)); err != nil {
			return err
		}
	}
	from, _ := mail.ParseAddress(n.From)
	recipients, _ := mail.ParseAddressList(n.Recipients)
	if err = client.Mail(from.Address); err != nil {
		return err
	}
	for _, r := range recipients {
		if err = client.Rcpt(r.Address); err != nil {
			return err
		}
	}
	out, err := client.Data()
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(out, "From: %s\r\nTo: %s\r\nSubject: %s\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n%s\r\n", from.String(), n.Recipients, mime.QEncoding.Encode("UTF-8", subject), body)
	if err != nil {
		return err
	}
	if err = out.Close(); err != nil {
		return err
	}
	// DATA has already received its final 250 response. A disconnect during
	// QUIT does not undo delivery and must not trigger a duplicate alert.
	_ = client.Quit()
	return nil
}
