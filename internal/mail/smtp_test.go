package mail

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/LongMorse/LongMorse/internal/secret"
)

type fakeSMTP struct {
	ln       net.Listener
	mu       sync.Mutex
	received []string
	authSeen bool
	tlsUsed  bool
	mode     string // "plain", "starttls", "starttls_fail"
	tlsCfg   *tls.Config
}

func startFakeSMTP(t *testing.T, mode string) *fakeSMTP {
	t.Helper()
	var tlsCfg *tls.Config
	if mode == "starttls" {
		tlsCfg = generateSelfSignedTLS(t)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	f := &fakeSMTP{ln: ln, mode: mode, tlsCfg: tlsCfg}
	go f.serve()
	t.Cleanup(func() { _ = ln.Close() }) //nolint:errcheck // test cleanup
	return f
}

func (f *fakeSMTP) port(t *testing.T) int {
	t.Helper()
	_, p, err := net.SplitHostPort(f.ln.Addr().String())
	if err != nil {
		t.Fatalf("split host port: %v", err)
	}
	n, err := strconv.Atoi(p)
	if err != nil {
		t.Fatalf("atoi port: %v", err)
	}
	return n
}

func (f *fakeSMTP) serve() {
	for {
		conn, err := f.ln.Accept()
		if err != nil {
			return
		}
		go f.handleConn(conn)
	}
}

func (f *fakeSMTP) handleConn(conn net.Conn) {
	defer func() { _ = conn.Close() }() //nolint:errcheck // test cleanup
	r := bufio.NewReader(conn)
	write := func(s string) { _, _ = fmt.Fprintf(conn, "%s\r\n", s) } //nolint:errcheck // test server
	write("220 localhost ESMTP ready")
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		var done bool
		conn, r, done = f.handleCommand(conn, r, strings.ToUpper(strings.TrimSpace(line)), write)
		if done {
			return
		}
	}
}

func (f *fakeSMTP) handleCommand(conn net.Conn, r *bufio.Reader, upper string, write func(string)) (net.Conn, *bufio.Reader, bool) {
	switch {
	case strings.HasPrefix(upper, "EHLO") || strings.HasPrefix(upper, "HELO"):
		f.handleEHLO(write)
	case upper == "STARTTLS":
		return f.handleSTARTTLS(conn, r, write)
	case strings.HasPrefix(upper, "AUTH PLAIN"):
		f.mu.Lock()
		f.authSeen = true
		f.mu.Unlock()
		write("235 Authentication succeeded")
	case upper == "DATA":
		return conn, r, f.handleDATA(r, write)
	case upper == "QUIT":
		write("221 Bye")
		return conn, r, true
	default:
		write("250 OK")
	}
	return conn, r, false
}

func (f *fakeSMTP) handleEHLO(write func(string)) {
	write("250-localhost")
	if f.mode == "starttls" || f.mode == "starttls_fail" {
		write("250-STARTTLS")
	}
	write("250 AUTH PLAIN")
}

func (f *fakeSMTP) handleSTARTTLS(conn net.Conn, r *bufio.Reader, write func(string)) (net.Conn, *bufio.Reader, bool) {
	if f.mode == "starttls_fail" {
		write("454 TLS not available")
		return conn, r, false
	}
	write("220 Ready to start TLS")
	tlsConn := tls.Server(conn, f.tlsCfg)
	if err := tlsConn.Handshake(); err != nil {
		return conn, r, true
	}
	f.mu.Lock()
	f.tlsUsed = true
	f.mu.Unlock()
	return tlsConn, bufio.NewReader(tlsConn), false
}

func (f *fakeSMTP) handleDATA(r *bufio.Reader, write func(string)) bool {
	write("354 End data with <CR><LF>.<CR><LF>")
	var body strings.Builder
	for {
		dl, err := r.ReadString('\n')
		if err != nil {
			return true
		}
		if strings.TrimSpace(dl) == "." {
			break
		}
		body.WriteString(dl)
	}
	f.mu.Lock()
	f.received = append(f.received, body.String())
	f.mu.Unlock()
	write("250 Queued")
	return false
}

func generateSelfSignedTLS(t *testing.T) *tls.Config {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("create cert: %v", err)
	}
	cert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}
	return &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
}

func TestSMTPSender_PlainLoopbackAndAuth(t *testing.T) {
	srv := startFakeSMTP(t, "plain")
	sender, err := NewSMTPSender(SMTPConfig{
		Host:     "127.0.0.1",
		Port:     srv.port(t),
		From:     "noreply@example.com",
		Username: "alice",
		Password: secret.New("s3cr3t-pass"),
	})
	if err != nil {
		t.Fatalf("NewSMTPSender: %v", err)
	}
	if err := sender.Send(context.Background(), "bob@example.com", "Hello", "Line1\nLine2"); err != nil {
		t.Fatalf("Send: %v", err)
	}
	srv.mu.Lock()
	defer srv.mu.Unlock()
	if !srv.authSeen {
		t.Fatalf("expected PLAIN auth on loopback host")
	}
	if len(srv.received) != 1 || !strings.Contains(srv.received[0], "Subject: Hello") || !strings.Contains(srv.received[0], "Line1\r\nLine2") {
		t.Fatalf("unexpected received messages: %#v", srv.received)
	}
}

func TestSMTPSender_STARTTLSAbortOnFailure(t *testing.T) {
	srv := startFakeSMTP(t, "starttls_fail")
	sender, err := NewSMTPSender(SMTPConfig{
		Host: "127.0.0.1",
		Port: srv.port(t),
		From: "noreply@example.com",
	})
	if err != nil {
		t.Fatalf("NewSMTPSender: %v", err)
	}
	if err := sender.Send(context.Background(), "bob@example.com", "Hello", "Body"); err == nil {
		t.Fatalf("expected error when advertised STARTTLS fails")
	}
}

func TestSMTPSender_ValidationAndConcurrency(t *testing.T) {
	if _, err := NewSMTPSender(SMTPConfig{From: "bad\r\n@example.com"}); err == nil {
		t.Fatalf("expected CR/LF rejection on from")
	}
	sender, err := NewSMTPSender(SMTPConfig{Host: "127.0.0.1", Port: 2525, From: "noreply@example.com", MaxConcurrent: 1})
	if err != nil {
		t.Fatalf("NewSMTPSender: %v", err)
	}
	if err := sender.Send(context.Background(), "bob@example.com\r\nBcc: x@y.com", "Subj", "Body"); err == nil {
		t.Fatalf("expected CR/LF rejection on to")
	}
	if err := sender.Send(context.Background(), "bob@example.com", "Subj\nEvil", "Body"); err == nil {
		t.Fatalf("expected CR/LF rejection on subject")
	}

	// Fill semaphore to verify ErrBusy.
	sender.sem <- struct{}{}
	defer func() { <-sender.sem }()
	if err := sender.Send(context.Background(), "bob@example.com", "Subj", "Body"); !errors.Is(err, ErrBusy) {
		t.Fatalf("expected ErrBusy, got %v", err)
	}
}

func TestSMTPSender_FormatEmails(t *testing.T) {
	subj, body := FormatVerificationEmail("en", "https://lm.example", "alice", "tok123")
	if !strings.Contains(subj, "Verify") || !strings.Contains(body, "https://lm.example/?verify=tok123") || !strings.Contains(body, "tok123") {
		t.Fatalf("unexpected EN verify email: %q / %q", subj, body)
	}
	subj, body = FormatVerificationEmail("es", "https://lm.example", "alice", "tok123")
	if !strings.Contains(subj, "Verifica") || !strings.Contains(body, "https://lm.example/?verify=tok123") {
		t.Fatalf("unexpected ES verify email: %q / %q", subj, body)
	}
	subj, body = FormatPasswordResetEmail("en", "https://lm.example", "alice", "rst456")
	if !strings.Contains(subj, "Reset") || !strings.Contains(body, "https://lm.example/?reset=rst456") || !strings.Contains(body, "alice") {
		t.Fatalf("unexpected EN reset email: %q / %q", subj, body)
	}
	subj, body = FormatPasswordResetEmail("es", "https://lm.example", "alice", "rst456")
	if !strings.Contains(subj, "Restablece") || !strings.Contains(body, "https://lm.example/?reset=rst456") {
		t.Fatalf("unexpected ES reset email: %q / %q", subj, body)
	}
}

func TestIsLoopbackHost(t *testing.T) {
	for _, h := range []string{"localhost", "LOCALHOST", "127.0.0.1", "::1"} {
		if !isLoopbackHost(h) {
			t.Errorf("expected %q to be loopback", h)
		}
	}
	for _, h := range []string{"smtp.example.com", "192.0.2.1"} {
		if isLoopbackHost(h) {
			t.Errorf("expected %q not to be loopback", h)
		}
	}
}

func TestSMTPSender_RefusesPlaintextAuthNonLoopback(t *testing.T) {
	nonLoopback, err := NewSMTPSender(SMTPConfig{
		Host:     "smtp.example.com",
		Port:     587,
		From:     "noreply@example.com",
		Username: "mailer",
		Password: secret.New("s3cr3t"),
	})
	if err != nil {
		t.Fatalf("NewSMTPSender non-loopback: %v", err)
	}
	if err := nonLoopback.authenticateClient(nil, false); err == nil {
		t.Fatal("expected refusal of plaintext SMTP auth on non-loopback host without TLS")
	}
}
