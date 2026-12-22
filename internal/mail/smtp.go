// Package mail provides outbound SMTP delivery with opportunistic STARTTLS,
// implicit TLS on port 465, concurrency bounding, and localized plain-text
// email builders for self-registration and password recovery.
package mail

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/mail"
	"net/smtp"
	"strconv"
	"strings"
	"time"

	"github.com/LongMorse/LongMorse/internal/config"
	"github.com/LongMorse/LongMorse/internal/secret"
)

// ErrBusy is returned when all outbound SMTP concurrency slots are occupied.
var ErrBusy = errors.New("smtp sender concurrency limit reached")

// Sender delivers a plain-text UTF-8 email message.
type Sender interface {
	Send(ctx context.Context, to, subject, body string) error
}

// SMTPConfig configures SMTPSender.
type SMTPConfig struct {
	Host               string
	Port               int
	From               string
	Username           string
	Password           secret.String
	MaxConcurrent      int
	DialTimeout        time.Duration
	TransactionTimeout time.Duration
}

// SMTPSender delivers email over SMTP with opportunistic STARTTLS or implicit TLS (port 465).
type SMTPSender struct {
	host               string
	port               int
	fromHeader         string
	fromAddr           string
	username           string
	password           secret.String
	sem                chan struct{}
	dialTimeout        time.Duration
	transactionTimeout time.Duration
}

// NewSMTPSender constructs an SMTPSender using canonical defaults for omitted timeouts/limits.
func NewSMTPSender(cfg SMTPConfig) (*SMTPSender, error) {
	if strings.ContainsAny(cfg.From, "\r\n") {
		return nil, fmt.Errorf("smtp from address must not contain CR/LF")
	}
	parsed, err := mail.ParseAddress(cfg.From)
	if err != nil {
		return nil, fmt.Errorf("parse smtp from address: %w", err)
	}
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = config.DefaultSMTPHost
	}
	port := cfg.Port
	if port <= 0 {
		port = config.DefaultSMTPPort
	}
	maxConc := cfg.MaxConcurrent
	if maxConc <= 0 {
		maxConc = config.SMTPMaxConcurrent
	}
	dialTimeout := cfg.DialTimeout
	if dialTimeout <= 0 {
		dialTimeout = config.SMTPDialTimeout
	}
	txTimeout := cfg.TransactionTimeout
	if txTimeout <= 0 {
		txTimeout = config.SMTPTransactionTimeout
	}
	return &SMTPSender{
		host:               host,
		port:               port,
		fromHeader:         cfg.From,
		fromAddr:           parsed.Address,
		username:           cfg.Username,
		password:           cfg.Password,
		sem:                make(chan struct{}, maxConc),
		dialTimeout:        dialTimeout,
		transactionTimeout: txTimeout,
	}, nil
}

// Send delivers a single plain-text UTF-8 message to the recipient.
func (s *SMTPSender) Send(ctx context.Context, to, subject, body string) error {
	if err := validateHeaderValue("to", to); err != nil {
		return err
	}
	if err := validateHeaderValue("subject", subject); err != nil {
		return err
	}
	parsedTo, err := mail.ParseAddress(to)
	if err != nil {
		return fmt.Errorf("invalid recipient address: %w", err)
	}

	select {
	case s.sem <- struct{}{}:
		defer func() { <-s.sem }()
	default:
		return ErrBusy
	}

	conn, tlsActive, err := s.dial(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }() //nolint:errcheck // best-effort close

	deadline := time.Now().Add(s.transactionTimeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	if err := conn.SetDeadline(deadline); err != nil {
		return fmt.Errorf("set smtp deadline: %w", err)
	}

	return s.sendOnConn(conn, tlsActive, parsedTo.Address, subject, body)
}

func (s *SMTPSender) sendOnConn(conn net.Conn, tlsActive bool, toAddr, subject, body string) error {
	client, err := smtp.NewClient(conn, s.host)
	if err != nil {
		return fmt.Errorf("create smtp client: %w", err)
	}
	defer func() { _ = client.Close() }() //nolint:errcheck // best-effort close

	if !tlsActive {
		if ok, _ := client.Extension("STARTTLS"); ok {
			if err := client.StartTLS(&tls.Config{ServerName: s.host, MinVersion: tls.VersionTLS12}); err != nil {
				return fmt.Errorf("smtp starttls failed: %w", err)
			}
			tlsActive = true
		}
	}

	if err := s.authenticateClient(client, tlsActive); err != nil {
		return err
	}
	if err := client.Mail(s.fromAddr); err != nil {
		return fmt.Errorf("smtp MAIL FROM failed: %w", err)
	}
	if err := client.Rcpt(toAddr); err != nil {
		return fmt.Errorf("smtp RCPT TO failed: %w", err)
	}
	wc, err := client.Data()
	if err != nil {
		return fmt.Errorf("smtp DATA failed: %w", err)
	}
	msg := buildRFC5322Message(s.fromHeader, toAddr, subject, body)
	if _, err := wc.Write([]byte(msg)); err != nil {
		_ = wc.Close() //nolint:errcheck // best-effort close on write error
		return fmt.Errorf("smtp write body failed: %w", err)
	}
	if err := wc.Close(); err != nil {
		return fmt.Errorf("smtp finish DATA failed: %w", err)
	}
	_ = client.Quit() //nolint:errcheck // message already accepted
	return nil
}

func (s *SMTPSender) authenticateClient(client *smtp.Client, tlsActive bool) error {
	if s.username == "" {
		return nil
	}
	if !tlsActive && !isLoopbackHost(s.host) {
		return fmt.Errorf("refusing plaintext smtp auth over non-loopback host without TLS")
	}
	auth := smtp.PlainAuth("", s.username, s.password.Raw(), s.host)
	if err := client.Auth(auth); err != nil {
		return fmt.Errorf("smtp auth failed: %w", err)
	}
	return nil
}

func (s *SMTPSender) dial(ctx context.Context) (net.Conn, bool, error) {
	addr := net.JoinHostPort(s.host, strconv.Itoa(s.port))
	dialer := &net.Dialer{Timeout: s.dialTimeout}
	if s.port == config.SMTPImplicitTLSPort {
		tlsDialer := &tls.Dialer{
			NetDialer: dialer,
			Config:    &tls.Config{ServerName: s.host, MinVersion: tls.VersionTLS12},
		}
		conn, err := tlsDialer.DialContext(ctx, "tcp", addr)
		if err != nil {
			return nil, false, fmt.Errorf("smtp tls dial failed: %w", err)
		}
		return conn, true, nil
	}
	conn, err := dialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, false, fmt.Errorf("smtp dial failed: %w", err)
	}
	return conn, false, nil
}

func validateHeaderValue(name, val string) error {
	if strings.TrimSpace(val) == "" {
		return fmt.Errorf("smtp %s header must not be empty", name)
	}
	if strings.ContainsAny(val, "\r\n") {
		return fmt.Errorf("smtp %s header must not contain CR/LF", name)
	}
	return nil
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func buildRFC5322Message(from, to, subject, body string) string {
	var b strings.Builder
	b.WriteString("From: ")
	b.WriteString(from)
	b.WriteString("\r\nTo: ")
	b.WriteString(to)
	b.WriteString("\r\nSubject: ")
	b.WriteString(subject)
	b.WriteString("\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n")
	b.WriteString(strings.ReplaceAll(strings.ReplaceAll(body, "\r\n", "\n"), "\n", "\r\n"))
	return b.String()
}

// FormatVerificationEmail builds the localized plain-text email for account verification.
func FormatVerificationEmail(locale, publicOrigin, username, token string) (subject, body string) {
	link := publicOrigin + "/?verify=" + token
	if locale == "es" {
		subject = "Verifica tu cuenta de LongMorse"
		body = fmt.Sprintf(
			"Hola %s,\n\n"+
				"Usa este enlace para verificar tu cuenta de LongMorse:\n%s\n\n"+
				"Si usas la aplicación instalada (PWA), copia y pega este token en Cuenta y sincronización:\n%s\n\n"+
				"Este token caduca en 24 horas. No compartas este enlace ni el token con nadie.\n",
			username, link, token,
		)
		return subject, body
	}
	subject = "Verify your LongMorse account"
	body = fmt.Sprintf(
		"Hello %s,\n\n"+
			"Open this link to verify your LongMorse account:\n%s\n\n"+
			"If you are using the installed app (PWA), copy and paste this token in Account & Sync:\n%s\n\n"+
			"This token expires in 24 hours. Do not share this link or token with anyone.\n",
		username, link, token,
	)
	return subject, body
}

// FormatPasswordResetEmail builds the localized plain-text email for password recovery.
func FormatPasswordResetEmail(locale, publicOrigin, username, token string) (subject, body string) {
	link := publicOrigin + "/?reset=" + token
	if locale == "es" {
		subject = "Restablece tu contraseña de LongMorse"
		body = fmt.Sprintf(
			"Hola %s,\n\n"+
				"Usa este enlace para restablecer la contraseña de tu cuenta (%s):\n%s\n\n"+
				"Si usas la aplicación instalada (PWA), copia y pega este token en Cuenta y sincronización:\n%s\n\n"+
				"Este token caduca en 1 hora. Si no solicitaste este cambio, ignora este mensaje.\n",
			username, username, link, token,
		)
		return subject, body
	}
	subject = "Reset your LongMorse password"
	body = fmt.Sprintf(
		"Hello %s,\n\n"+
			"Open this link to reset the password for your account (%s):\n%s\n\n"+
			"If you are using the installed app (PWA), copy and paste this token in Account & Sync:\n%s\n\n"+
			"This token expires in 1 hour. If you did not request this change, you can ignore this email.\n",
		username, username, link, token,
	)
	return subject, body
}
