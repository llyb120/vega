//go:build native_cursor_fixture

package main

import (
	"context"
	"io"
	"net"
	"net/url"
	"os"
	"strings"
	"testing"
)

// Compiled only by the native/server integration gate. Its credentials and
// working directory come from a fresh loopback test server, never user config.
func TestNativeCursorLoopbackPeer(t *testing.T) {
	origin := os.Getenv("VEGA_CURSOR_TEST_ORIGIN")
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" ||
		u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || net.ParseIP(u.Hostname()) == nil {
		t.Fatal("fixture requires an explicit HTTP loopback endpoint")
	}
	user, token := os.Getenv("VEGA_CURSOR_TEST_OWNER"), os.Getenv("VEGA_CURSOR_TEST_TOKEN")
	if user == "" || len(token) < 40 {
		t.Fatal("fixture requires synthetic paired credentials")
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	key := origin + "\x00" + user
	agent := &Agent{
		pinnedOrigin: origin,
		config:       Config{ClientID: strings.Repeat("c", 32), TrustedOrigins: []string{origin}},
		connections:  make(map[*Conn]struct{}), context: ctx,
		resumeInstances: map[string]string{key: strings.Repeat("a", 32)},
	}
	if agent.startConnection(ServerCredential{Origin: origin, UserID: user}, token) == nil {
		t.Fatal("fixture could not connect to loopback peer")
	}
	// The Node test owns the lifetime; EOF shuts down the peer.
	_, _ = io.Copy(io.Discard, os.Stdin)
}
