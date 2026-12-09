package platform

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http/httptest"
	"net/textproto"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"steward/internal/auth"
)

func TestSMTPAlertDeliveryAndDeduplication(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		DNSNames: []string{"mail.example.test"}, KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(leaf)
	tlsServer := &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, MinVersion: tls.VersionTLS12}
	st := emptyState()
	st.Buckets["b"] = Bucket{ID: "b", Name: "quota-test", Quota: 100}
	st.Files["b"] = map[string]File{"p": {Path: "p", Size: 90}}
	st.Notifications = NotificationSettings{Host: "mail.example.test", Port: 465, Encryption: "TLS", From: "alerts@example.test", Recipients: "operator@example.test", CapacityEnabled: true, Threshold: 80}
	s := &Server{state: st, catalogPath: filepath.Join(t.TempDir(), "catalog.json")}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	deliveries := 0
	send := func(ctx context.Context, n NotificationSettings, password, subject, body string) error {
		deliveries++
		client, server := net.Pipe()
		done := make(chan error, 1)
		go func() { defer server.Close(); done <- receiveAlert(tls.Server(server, tlsServer)) }()
		err := smtpExchange(ctx, client, n, password, subject, body, &tls.Config{ServerName: n.Host, RootCAs: roots, MinVersion: tls.VersionTLS12})
		client.Close()
		if peerErr := <-done; peerErr != nil {
			t.Error(peerErr)
		}
		if err != nil {
			t.Errorf("SMTP exchange: %v", err)
		}
		return err
	}
	s.deliverAlerts(ctx, send)
	s.deliverAlerts(ctx, send)
	if deliveries != 1 || len(s.state.Events) != 1 || s.state.Events[0].Result != "success" || s.state.AlertState["quota/b"] == "" {
		t.Fatalf("TLS alert was not delivered exactly once: %d, %+v, %+v", deliveries, s.state.Events, s.state.AlertState)
	}
	delete(s.state.Files["b"], "p")
	s.deliverAlerts(ctx, send)
	if len(s.state.AlertState) != 0 {
		t.Fatal("resolved alert not cleared")
	}
	s.state.Files["b"]["p"] = File{Path: "p", Size: 96}
	s.deliverAlerts(ctx, send)
	if deliveries != 2 || len(s.state.Events) != 2 {
		t.Fatal("new threshold crossing not delivered")
	}
}

func receiveAlert(conn net.Conn) error {
	reader := textproto.NewReader(bufio.NewReader(conn))
	reply := func(line string) error { _, err := fmt.Fprint(conn, line+"\r\n"); return err }
	if err := reply("220 mail.example.test ESMTP"); err != nil {
		return err
	}
	for {
		line, err := reader.ReadLine()
		if err != nil {
			return err
		}
		switch {
		case strings.HasPrefix(line, "EHLO "), line == "MAIL FROM:<alerts@example.test>", line == "RCPT TO:<operator@example.test>":
			if err := reply("250 ok"); err != nil {
				return err
			}
		case line == "DATA":
			if err := reply("354 send"); err != nil {
				return err
			}
			buf, err := reader.ReadDotBytes()
			if err != nil {
				return err
			}
			if !strings.Contains(string(buf), "quota-test") || !strings.Contains(string(buf), "operator@example.test") {
				return errors.New("incorrect alert body or recipient")
			}
			if err := reply("250 delivered"); err != nil {
				return err
			}
		case line == "QUIT":
			return reply("221 bye")
		default:
			return fmt.Errorf("unexpected SMTP command %q", line)
		}
	}
}

func TestMonitorBucketDaysAndPermissions(t *testing.T) {
	now := time.Now()
	st := emptyState()
	st.Buckets["a"] = Bucket{ID: "a", Name: "remote", Mode: "remote"}
	st.Buckets["b"] = Bucket{ID: "b", Name: "local"}
	st.Files["a"] = map[string]File{"earlier": {Size: 80, CreatedAt: now.AddDate(0, 0, -100), DiscoveredAt: now}}
	st.Files["b"] = map[string]File{"today": {Size: 20, CreatedAt: now}}
	member := auth.User{ID: "member", Enabled: true}
	request := httptest.NewRequest("GET", "/api/v1/monitor?days=7&bucketId=a", nil)
	if mayManage(st, member, request) {
		t.Fatal("ungranted monitor")
	}
	st.Groups["ops"] = Group{ID: "ops", MemberIDs: []string{member.ID}, Permissions: []string{"monitor"}}
	if !mayManage(st, member, request) || mayManage(st, member, httptest.NewRequest("GET", "/api/v1/notifications", nil)) {
		t.Fatal("cross-menu privilege")
	}
	result, err := metrics(request, member, st)
	if err != nil {
		t.Fatal(err)
	}
	report := result.(map[string]any)
	today := report["today"].(dayUsage)
	if today.Count != 1 || today.Bytes != 80 || today.TotalBytes != 80 || len(report["trend"].([]dayUsage)) != 7 {
		t.Fatal("metrics ignored bucket selection or discovery time")
	}
}
