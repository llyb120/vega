package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// The real Go Agent + its HTTP channel and real shell. No deployed account, GUI, or model.
func TestNativeBashOutputCursorWire(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell fixture")
	}
	const jid = "native-test-ready"
	id := strings.Repeat("c", 32)
	accepted := make(chan *channelPeer, 1)
	hello := make(chan map[string]any, 1)
	results := make(chan map[string]any, 16)
	backend := httptest.NewServer(newChannelServer(func(p *channelPeer, r *http.Request) {
		m, ok := p.poll()
		if !ok {
			return
		}
		var h map[string]any
		if json.Unmarshal(m.raw, &h) != nil || h["type"] != "hello" {
			return
		}
		hello <- h
		_ = p.send(map[string]any{"type": "ready", "userId": "bash-ready-test", "clientId": id, "resume": true})
		accepted <- p
		for {
			m, ok := p.poll()
			if !ok {
				return
			}
			var v map[string]any
			if json.Unmarshal(m.raw, &v) != nil {
				return
			}
			switch v["type"] {
			case "ping":
				_ = p.send(map[string]string{"type": "pong"})
			case "result":
				results <- v
			}
		}
	}))
	defer backend.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ag := &Agent{pinnedOrigin: backend.URL, config: Config{ClientID: id, TrustedOrigins: []string{backend.URL}}, connections: make(map[*Conn]struct{}), context: ctx}
	if ag.startConnection(ServerCredential{Origin: backend.URL, UserID: "bash-ready-test"}, strings.Repeat("t", 43)) == nil {
		t.Fatal("no connection")
	}
	h := receive(t, hello)
	if h["backgroundBash"] != true || h["bashIdempotentPoll"] != true || h["bashOutputCursorV1"] != true {
		t.Fatal("expected native background and idempotent polling capabilities")
	}
	peer := receive(t, accepted)
	send := func(n int, op string, args map[string]any) string {
		t.Helper()
		cid := fmt.Sprintf("61000000-0000-0000-0000-%012d", n)
		if err := peer.send(map[string]any{"id": cid, "op": op, "args": args}); err != nil {
			t.Fatal(err)
		}
		return cid
	}
	result := func(want string) map[string]any {
		t.Helper()
		select {
		case envelope := <-results:
			if envelope["id"] != want {
				t.Fatalf("unexpected reply id %v", envelope["id"])
			}
			v, ok := envelope["result"].(map[string]any)
			if !ok {
				t.Fatalf("no reply payload for %s", want)
			}
			_ = peer.send(map[string]string{"type": "ack", "id": want})
			return v
		case <-time.After(24 * time.Second):
			t.Fatalf("no native reply for %s", want)
		}
		return nil
	}
	dir := t.TempDir()
	write := func(f string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, f), []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	// Child cannot exit until a separate file is opened. READY cannot be confused with a terminal receipt.
	command := "echo once >> starts; while [ ! -f allow ]; do sleep 0.025; done; printf 'READY native\\n'; touch ready; while [ ! -f finish ]; do sleep 0.025; done; printf 'PASS one item\\n'; printf 'terminal-stderr\\n' >&2; exit 7"
	launch := result(send(1, "exec", map[string]any{"cwd": dir, "command": command, "timeout": 45, "yieldSecs": 1, "jobId": jid}))
	if launch["running"] != true || strings.Contains(fmt.Sprint(launch["output"]), "READY") {
		t.Fatalf("unexpected launch state: %v", launch)
	}
	cursor, ok := launch["outputCursor"].(float64)
	if !ok {
		t.Fatal("launch must expose cursor")
	}
	first := send(2, "exec_poll", map[string]any{"jobId": jid, "wait": 15, "afterOutputCursor": cursor})
	time.Sleep(120 * time.Millisecond)
	write("allow")
	deadline := time.Now().Add(3 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(dir, "ready")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("real child did not write READY marker")
		}
		time.Sleep(5 * time.Millisecond)
	}
	ready := time.Now()
	p := result(first)
	lag := time.Since(ready)
	if p["running"] != true || !strings.Contains(fmt.Sprint(p["output"]), "READY native") || p["exitCode"] != nil {
		t.Fatalf("first wake is not a real running snapshot: %v", p)
	}
	if lag > 1200*time.Millisecond {
		t.Fatalf("negotiated READY exceeded bound: %s", lag)
	}
	next, ok := p["outputCursor"].(float64)
	if !ok || next <= cursor {
		t.Fatal("cursor must advance")
	}
	quietID := send(20, "exec_poll", map[string]any{"jobId": jid, "wait": 1, "afterOutputCursor": next})
	quietAt := time.Now()
	quiet := result(quietID)
	if quiet["running"] != true || quiet["outputCursor"] != next || time.Since(quietAt) < 800*time.Millisecond {
		t.Fatal("quiet lease replayed progress")
	}
	finish := send(3, "exec_poll", map[string]any{"jobId": jid, "wait": 15, "afterOutputCursor": next})
	time.Sleep(120 * time.Millisecond)
	released := time.Now()
	write("finish")
	end := result(finish)
	terminalLag := time.Since(released)
	if end["running"] != false || end["exitCode"] != float64(7) || !strings.Contains(fmt.Sprint(end["output"]), "PASS one item") || !strings.Contains(fmt.Sprint(end["output"]), "terminal-stderr") || terminalLag > 2*time.Second {
		t.Fatalf("wrong wire terminal output/exit or timing: %v %s", end, terminalLag)
	}
	if data, err := os.ReadFile(filepath.Join(dir, "starts")); err != nil || string(data) != "once\n" {
		t.Fatal("unexpected child starts")
	}
	repeat := result(send(40, "exec_poll", map[string]any{"jobId": jid, "wait": 0}))
	if repeat["exitCode"] != end["exitCode"] || repeat["output"] != end["output"] {
		t.Fatal("replayed terminal differed")
	}
	ack := result(send(4, "exec_ack", map[string]any{"jobId": jid}))
	if ack["ok"] != true || ack["removed"] != true {
		t.Fatal("native job was not acknowledged")
	}
	t.Logf("native negotiated READY %d ms, exit7 %d ms, quiet lease and idempotent terminal preserved", lag.Milliseconds(), terminalLag.Milliseconds())
}

func TestOutputCursorAtomicArmAndSnapshot(t *testing.T) {
	b := &limitedOutput{}
	text, cut, start := b.snapshotWithCursor()
	if text != "" || cut || start != 0 {
		t.Fatal("initial cursor")
	}
	changed, a := b.watchAfter(start)
	if changed || a == nil {
		t.Fatal("expected quiet lease")
	}
	_, _ = b.Write([]byte{0xE4, 0xB8})
	select {
	case <-a:
	default:
		t.Fatal("lost first write")
	}
	text, cut, first := b.snapshotWithCursor()
	if text != "" || cut || first <= start {
		t.Fatal("partial UTF8 must remain hidden")
	}
	changed, _ = b.watchAfter(start)
	if !changed {
		t.Fatal("missed earlier write")
	}
	changed, b2 := b.watchAfter(first)
	if changed {
		t.Fatal("quiet cursor replay")
	}
	_, _ = b.Write([]byte{0xAD})
	select {
	case <-b2:
	default:
		t.Fatal("lost rearmed write")
	}
	text, cut, last := b.snapshotWithCursor()
	if text != "中" || cut || last <= first {
		t.Fatal("inconsistent snapshot")
	}
}

func TestCursorCancelIsNotCommandCancel(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell fixture")
	}
	s := newBashJobStore()
	dir := t.TempDir()
	const id = "cursor-cancel"
	launch := s.runCommandYield(context.Background(), execReq{JobID: id, Cwd: dir, Command: "echo once >> starts; while [ ! -f finish ]; do sleep 0.025; done; echo real-finish; exit 7", Timeout: 30, YieldMs: 50, Background: true})
	if launch["running"] != true {
		t.Fatal("expected native live job")
	}
	defer s.kill(id)
	cursor := launch["outputCursor"].(uint64)
	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan map[string]any, 1)
	go func() { result <- s.pollWithOutput(id, 15, false, ctx, &cursor) }()
	time.Sleep(80 * time.Millisecond)
	cancel()
	select {
	case snap := <-result:
		if snap["running"] != true || snap["outputCursor"] != cursor {
			t.Fatal("cancelled observation must not cancel command")
		}
	case <-time.After(time.Second):
		t.Fatal("observation failed to cancel promptly")
	}
	if err := os.WriteFile(filepath.Join(dir, "finish"), []byte("done"), 0600); err != nil {
		t.Fatal(err)
	}
	fin := s.pollWithWait(id, 5, false, context.Background())
	if fin["exitCode"] != 7 || !strings.Contains(fmt.Sprint(fin["output"]), "real-finish") {
		t.Fatalf("original command lost after cancelled wait: %v", fin)
	}
	starts, err := os.ReadFile(filepath.Join(dir, "starts"))
	if err != nil || string(starts) != "once\n" {
		t.Fatal("native command replayed")
	}
}
