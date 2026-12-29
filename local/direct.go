package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"sync"
	"time"
)

const reconnectGrace = 60 * time.Second

type ServerCredential struct {
	Origin  string   `json:"origin"`
	UserID  string   `json:"userId"`
	Token   string   `json:"token"`
	Relay   []string `json:"relay,omitempty"`
	RelayOn *bool    `json:"relayOn,omitempty"` // nil = never configured: this computer may relay
}

// relayAllowed 始终允许云端单向借用本机网桥（按账户隔离），不再读取已废弃的中继开关。
func (s ServerCredential) relayAllowed() bool { return true }

type connectionStatus struct {
	Code       string `json:"code"`
	HTTPStatus int    `json:"httpStatus,omitempty"`
	Message    string `json:"message,omitempty"`
}
type directConnection struct {
	origin     string
	token      string
	instance   string
	jobs       *jobRunner
	autoUpdate bool
	cancel     context.CancelFunc
	status     connectionStatus
	changed    chan struct{}
}

func (a *Agent) connectionStatus(connection *directConnection, status connectionStatus) {
	a.mu.Lock()
	previous := connection.status
	connection.status = status
	close(connection.changed)
	connection.changed = make(chan struct{})
	a.mu.Unlock()
	// 连不上时日志里必须留下后端回的原话，不然只能看到“未连接”。
	if previous.Code != status.Code || previous.Message != status.Message {
		detail := status.Code
		if status.HTTPStatus != 0 {
			detail += fmt.Sprintf(" HTTP %d", status.HTTPStatus)
		}
		if status.Message != "" {
			detail += "：" + status.Message
		}
		a.clientLog("后端 %s %s", connection.origin, detail)
	}
}

func (a *Agent) saveCredential(origin string, proof loginProof) (ServerCredential, error) {
	if origin != a.pinnedOrigin {
		return ServerCredential{}, fmt.Errorf("此客户端属于 %s，不能保存 %s 的凭据", a.pinnedOrigin, origin)
	}
	protected, err := protectToken(proof.DeviceToken)
	if err != nil {
		return ServerCredential{}, err
	}
	saved := ServerCredential{Origin: origin, UserID: proof.UserID, Token: protected}
	a.mu.Lock()
	defer a.mu.Unlock()
	next := a.config
	next.Servers = nil
	// 同一站点只保留当前登录的账户：换号前配对过的账户否则会一直连着，等于让别人也能用这台电脑。
	var replaced []string
	for _, item := range a.config.Servers {
		if item.Origin != origin {
			next.Servers = append(next.Servers, item)
			continue
		}
		if item.UserID != proof.UserID {
			replaced = append(replaced, item.UserID)
			continue
		}
		saved.Relay = item.Relay
		saved.RelayOn = item.RelayOn
	}
	next.Servers = append(next.Servers, saved)
	if err = a.saveConfig(next); err != nil {
		return saved, err
	}
	a.config = next
	for _, userID := range replaced {
		key := origin + "\x00" + userID
		if connection := a.direct[key]; connection != nil {
			connection.cancel()
			if connection.jobs != nil {
				go connection.jobs.close()
			}
			delete(a.direct, key)
		}
	}
	return saved, nil
}

// removeCredential 删掉一个已被后端拒绝的设备凭据；需重新在站点授权。
func (a *Agent) removeCredential(origin, userID string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	next := a.config
	next.Servers = nil
	for _, item := range a.config.Servers {
		if item.Origin != origin || item.UserID != userID {
			next.Servers = append(next.Servers, item)
		}
	}
	if len(next.Servers) == len(a.config.Servers) {
		return
	}
	if err := a.saveConfig(next); err == nil {
		a.config = next
		a.clientLog("已移除被后端拒绝的配对凭据 %s %s", origin, userID)
	}
}

func (a *Agent) startConnections(ctx context.Context) {
	a.mu.Lock()
	a.context = ctx
	_ = json.Unmarshal([]byte(os.Getenv("VEGA_LOCAL_RESUME")), &a.resumeInstances)
	_ = os.Unsetenv("VEGA_LOCAL_RESUME")
	servers := append([]ServerCredential{}, a.config.Servers...)
	a.mu.Unlock()
	for _, saved := range servers {
		if token, err := unprotectToken(saved.Token); err == nil {
			a.startConnection(saved, token)
		}
	}
}
func (a *Agent) startConnection(saved ServerCredential, token string) *directConnection {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.updating || !validSiteBase(saved.Origin) {
		return nil
	}
	trusted := false
	for _, origin := range a.config.TrustedOrigins {
		trusted = trusted || origin == saved.Origin
	}
	if !trusted {
		return nil
	}
	if a.direct == nil {
		a.direct = make(map[string]*directConnection)
	}
	key := saved.Origin + "\x00" + saved.UserID
	if old := a.direct[key]; old != nil {
		// 已取消的连接（下线交接超时、凭据被移除）留着也重连不回来，换一条新的。
		if old.token == token && old.jobs.ctx.Err() == nil {
			return old
		}
		old.cancel()
	}
	parent := a.context
	if parent == nil {
		parent = context.Background()
	}
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		return nil
	}
	instance := hex.EncodeToString(id)
	if resumed := a.resumeInstances[key]; len(resumed) == 32 {
		if _, err := hex.DecodeString(resumed); err == nil {
			instance = resumed
		}
	}
	delete(a.resumeInstances, key)
	ctx, cancel := context.WithCancel(parent)
	connection := &directConnection{origin: saved.Origin, token: token, instance: instance, jobs: newJobRunner(ctx, true), cancel: cancel, status: connectionStatus{Code: "backend_connecting"}, changed: make(chan struct{})}
	connection.jobs.supplement = a.config.Supplement
	connection.jobs.browser = browserPlace(a.config.Browser)
	allowed := true
	connection.jobs.loginState = &allowed
	keys := true
	connection.jobs.sshKeys = &keys
	connection.jobs.onRuntime = a.applyRuntime
	a.configureRelay(connection, saved, ctx)
	a.direct[key] = connection
	go func() {
		defer func() { cancel(); connection.jobs.close() }()
		defer func() {
			a.mu.Lock()
			if a.direct[key] == connection {
				delete(a.direct, key)
			}
			a.mu.Unlock()
		}()
		delay := time.Second
		for ctx.Err() == nil {
			retry, connected := a.connectBackend(ctx, saved, connection)
			if !retry {
				return // Revoked credentials need a new explicit website handshake.
			}
			if connected {
				delay = time.Second
			}
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			if delay < 30*time.Second {
				delay *= 2
				if delay > 30*time.Second {
					delay = 30 * time.Second
				}
			}
		}
	}()
	return connection
}
func (a *Agent) connectBackend(ctx context.Context, saved ServerCredential, connection *directConnection) (bool, bool) {
	a.mu.Lock()
	updating := a.updating
	a.mu.Unlock()
	if updating {
		return true, false
	}
	u, _ := url.Parse(saved.Origin + "/api/local-agent/socket")
	// 下行 SSE、上行 POST，同一个地址；重定向仍当失败上报，避免 HTTP/HTTPS 混用静默通过。
	conn, response, err := DialContext(ctx, u.String(), http.Header{"Authorization": {"Bearer " + connection.token}})
	if err != nil {
		status := connectionStatus{Code: "backend_network"}
		if response != nil {
			_ = response.Body.Close()
			status = connectionStatus{Code: "backend_http", HTTPStatus: response.StatusCode}
		} else {
			var certificateError *tls.CertificateVerificationError
			if errors.As(err, &certificateError) {
				status.Code = "backend_tls"
			}
		}
		a.connectionStatus(connection, status)
		if response != nil && (response.StatusCode == 401 || response.StatusCode == 403) {
			// 设备凭据已被服务端撤销；需重新在站点授权。
			a.removeCredential(saved.Origin, saved.UserID)
		}
		return response == nil || (response.StatusCode != 401 && response.StatusCode != 403), false
	}
	defer conn.Close()
	stopClose := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stopClose()
	cwd, err := os.Getwd()
	if err != nil {
		a.connectionStatus(connection, connectionStatus{Code: "backend_cwd"})
		return true, false
	}
	name, _ := os.Hostname()
	if name == "" {
		name = "牵牛星 " + runtime.GOOS
	}
	a.mu.Lock()
	clientID, supplement := a.config.ClientID, a.config.Supplement
	browser := browserPlace(a.config.Browser)
	a.mu.Unlock()
	connection.jobs.mu.Lock()
	rules := append([]string{}, connection.jobs.relayRules...)
	connection.jobs.mu.Unlock()
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if conn.WriteJSON(map[string]any{"type": "hello", "instance": connection.instance, "clientId": clientID, "supplement": supplement, "browser": browser, "loginState": true, "sshKeys": true, "relay": rules, "relayOn": true, "name": name, "cwd": cwd, "platform": runtime.GOOS, "arch": runtime.GOARCH, "version": clientVersion, "autoUpdate": true, "resume": true, "backgroundBash": true, "bashIdempotentPoll": true, "adaptiveYield": true, "bashOutputCursorV1": true}) != nil {
		a.connectionStatus(connection, connectionStatus{Code: "backend_network"})
		return true, false
	}
	conn.SetReadLimit(maxBody)
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	var ready struct {
		Type, UserID, ClientID, Code, Message string
		Resume, AutoUpdate, SessionIdle, Busy bool
		Pending, Leases                       []string
		Runtime                               *RuntimeView `json:"runtime"`
	}
	if conn.ReadJSON(&ready) != nil {
		a.connectionStatus(connection, connectionStatus{Code: "backend_protocol"})
		return true, false
	}
	// The node refuses clients older than its minimum version; show its reason instead of a bare protocol error.
	if ready.Type == "error" {
		code := ready.Code
		if code == "" {
			code = "backend_protocol"
		}
		a.connectionStatus(connection, connectionStatus{Code: code, Message: ready.Message})
		return true, false
	}
	if ready.Type != "ready" || ready.UserID != saved.UserID || ready.ClientID != clientID {
		a.connectionStatus(connection, connectionStatus{Code: "backend_protocol"})
		return true, false
	}
	if ready.Runtime != nil {
		a.applyRuntime(*ready.Runtime)
	}
	a.mu.Lock()
	a.connections[conn] = struct{}{}
	connection.autoUpdate = ready.AutoUpdate && ready.Resume && ready.SessionIdle
	setState(true)
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		delete(a.connections, conn)
		connection.autoUpdate = false
		setState(len(a.connections) > 0)
		a.mu.Unlock()
	}()
	connection.jobs.mu.Lock()
	connection.jobs.sessionBusy = ready.Busy
	connection.jobs.upload = resultUploader(saved.Origin, connection.token, connection.instance)
	connection.jobs.mu.Unlock()
	a.connectionStatus(connection, connectionStatus{Code: "connected"})
	if ready.Resume {
		connection.jobs.run(conn, ready.Pending, ready.Leases)
	} else {
		runJobs(ctx, conn)
	}
	a.connectionStatus(connection, connectionStatus{Code: "backend_disconnected"})
	return true, true
}

type localJob struct {
	cancel context.CancelFunc
	result []byte
	owner  string
	// Deliveries so far. A result that went out and came back unacknowledged must stop trusting the
	// socket: if the server refused it as too large (1009), resending the same frame loops forever.
	attempts int
}

// Results larger than this go over HTTP so a big file read never holds the socket (and its heartbeat) for seconds.
// Keep safely below the server's CLIENT_SOCKET_LIMIT (1 MiB) to leave room for the JSON channel envelope
// ({"channel":...,"message":...}) and prevent HTTP 413 rejections.
const (
	inlineResultLimit  = (1 << 20) - 8192
	seenRingCapacity   = 4096
	earlyCancelTTL     = 60 * time.Second
	earlyCancelMaxSize = 256
	maxRunningDataOps  = 16
	maxRunningCtrlOps  = 16
	maxRetainedTasks   = 80
)

type seenRing struct {
	cap   int
	set   map[string]struct{}
	order []string
	pos   int
}

func newSeenRing(capacity int) *seenRing {
	if capacity <= 0 {
		capacity = seenRingCapacity
	}
	return &seenRing{
		cap:   capacity,
		set:   make(map[string]struct{}, capacity),
		order: make([]string, 0, capacity),
	}
}

func (r *seenRing) Has(id string) bool {
	_, ok := r.set[id]
	return ok
}

func (r *seenRing) Add(id string) {
	if _, ok := r.set[id]; ok {
		return
	}
	if len(r.order) < r.cap {
		r.order = append(r.order, id)
	} else {
		delete(r.set, r.order[r.pos])
		r.order[r.pos] = id
		r.pos = (r.pos + 1) % r.cap
	}
	r.set[id] = struct{}{}
}

func (r *seenRing) Len() int {
	return len(r.set)
}

func isControlOp(op string) bool {
	return op == "exec_kill" || op == "exec_ack" || op == "exec_yield_now"
}

type jobRunner struct {
	running        int
	runningData    int
	runningCtrl    int
	ctx            context.Context
	mu             sync.Mutex
	conn           *Conn
	tasks          map[string]*localJob
	bash           *bashJobStore
	earlyCancelled map[string]time.Time
	resumable      bool
	sessionBusy    bool
	supplement     string
	browser        string
	loginState     *bool
	sshKeys        *bool
	lastActivity   time.Time
	updateReady    chan bool
	recovery       *time.Timer
	upload         func(context.Context, []byte) error
	relayRules     []string
	relayOn        bool
	relay          func(context.Context, job)
	relayCancel    context.CancelFunc
	onRuntime      func(RuntimeView)
}

func newJobRunner(ctx context.Context, resumable bool) *jobRunner {
	return &jobRunner{
		ctx:            ctx,
		tasks:          make(map[string]*localJob),
		bash:           newBashJobStore(),
		earlyCancelled: make(map[string]time.Time),
		resumable:      resumable,
		lastActivity:   time.Now(),
	}
}
func runJobs(parent context.Context, conn *Conn) {
	ctx, cancel := context.WithCancel(parent)
	runner := newJobRunner(ctx, false)
	defer func() { cancel(); runner.close() }()
	runner.run(conn, nil, nil)
}
func (runner *jobRunner) close() {
	runner.mu.Lock()
	if runner.recovery != nil {
		runner.recovery.Stop()
		runner.recovery = nil
	}
	for _, task := range runner.tasks {
		if task.cancel != nil {
			task.cancel()
		}
	}
	localChrome.releaseConnection(runner.ctx)
	relayCancel := runner.relayCancel
	bash := runner.bash
	runner.mu.Unlock()

	if relayCancel != nil {
		relayCancel()
	}
	if bash != nil {
		bash.killAll(2 * time.Second)
	}
}
func (runner *jobRunner) suspend(conn *Conn) {
	runner.mu.Lock()
	defer runner.mu.Unlock()
	if runner.conn != conn {
		return
	}
	runner.conn = nil
	if runner.updateReady != nil {
		select {
		case runner.updateReady <- false:
		default:
		}
		runner.updateReady = nil
	}
	if runner.resumable {
		var timer *time.Timer
		timer = time.AfterFunc(reconnectGrace, func() {
			runner.mu.Lock()
			if runner.recovery != timer || runner.conn != nil {
				runner.mu.Unlock()
				return
			}
			for _, task := range runner.tasks {
				if task.cancel != nil {
					task.cancel()
				}
			}
			localChrome.releaseConnection(runner.ctx)
			bash := runner.bash
			runner.mu.Unlock()
			if bash != nil {
				bash.killAll(2 * time.Second)
			}
		})
		runner.recovery = timer
	}
}

func writeConnRaw(conn *Conn, data []byte) {
	if conn == nil || len(data) == 0 {
		return
	}
	_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if conn.WriteMessage(TextMessage, data) != nil {
		_ = conn.Close()
	}
}

func writeConnJSON(conn *Conn, value any) {
	data, err := json.Marshal(value)
	if err == nil {
		writeConnRaw(conn, data)
	}
}

// write snapshots runner.conn under runner.mu and performs the blocking network write outside the lock.
func (runner *jobRunner) write(value any) {
	data, err := json.Marshal(value)
	if err == nil {
		runner.writeRaw(data)
	}
}

// writeRaw snapshots runner.conn under runner.mu and performs the blocking network write outside the lock.
func (runner *jobRunner) writeRaw(data []byte) {
	runner.mu.Lock()
	conn := runner.conn
	runner.mu.Unlock()
	writeConnRaw(conn, data)
}

func (runner *jobRunner) recordEarlyCancelLocked(id string) {
	if runner.earlyCancelled == nil {
		runner.earlyCancelled = make(map[string]time.Time)
	}
	now := time.Now()
	for k, exp := range runner.earlyCancelled {
		if !exp.After(now) {
			delete(runner.earlyCancelled, k)
		}
	}
	for len(runner.earlyCancelled) >= earlyCancelMaxSize {
		var oldestID string
		var oldestExp time.Time
		for k, exp := range runner.earlyCancelled {
			if oldestID == "" || exp.Before(oldestExp) {
				oldestID = k
				oldestExp = exp
			}
		}
		if oldestID == "" {
			break
		}
		delete(runner.earlyCancelled, oldestID)
	}
	runner.earlyCancelled[id] = now.Add(earlyCancelTTL)
}

func (runner *jobRunner) consumeEarlyCancelLocked(id string) bool {
	if runner.earlyCancelled == nil {
		return false
	}
	exp, ok := runner.earlyCancelled[id]
	if !ok {
		return false
	}
	delete(runner.earlyCancelled, id)
	return exp.After(time.Now())
}

// deliverLocked prepares delivery of a finished result while the caller holds runner.mu.
// If an inline socket write is required, it returns (conn, data) for the caller to send AFTER releasing runner.mu.
// Large or retried results are posted over HTTP in a background goroutine outside runner.mu.
func (runner *jobRunner) deliverLocked(id string, task *localJob) (*Conn, []byte) {
	task.attempts++
	if (task.attempts == 1 && len(task.result) <= inlineResultLimit) || runner.upload == nil {
		return runner.conn, task.result
	}
	upload, data := runner.upload, task.result
	go func() {
		err := upload(runner.ctx, data)
		runner.mu.Lock()
		if runner.tasks[id] != task {
			runner.mu.Unlock()
			return
		}
		if err != nil {
			// Upload failed while the control socket may still be healthy. Keeping the result only
			// for a future reconnect leaves the server waiting out the browser timeout with
			// "连接仍正常". Settle on the uplink when possible; payloads above the socket limit
			// must become a small error (rewriting the full body would close the connection).
			fmt.Fprintln(os.Stderr, "vega-local result upload failed:", err)
			conn := runner.conn
			if conn == nil {
				runner.mu.Unlock()
				return // retain for resume
			}
			payload := data
			if len(data) > inlineResultLimit {
				payload, _ = json.Marshal(map[string]any{
					"type": "result",
					"id":   id,
					"result": map[string]any{
						"error": "Large result upload failed (" + err.Error() + "); check reverse-proxy client_max_body_size (≥48m for /api/local-agent/result), Authorization forwarding, and that the client Origin matches the site URL (HTTP≠HTTPS redirect). Connection stayed up; do not replay until you inspect the page.",
					},
				})
			}
			if !runner.resumable {
				delete(runner.tasks, id)
			}
			runner.mu.Unlock()
			writeConnRaw(conn, payload)
			return
		}
		delete(runner.tasks, id)
		runner.mu.Unlock()
	}()
	return nil, nil
}
func (runner *jobRunner) run(conn *Conn, pending, leases []string) {
	type outboundFrame struct {
		conn *Conn
		data []byte
	}
	var resend []outboundFrame
	runner.mu.Lock()
	if runner.recovery != nil {
		runner.recovery.Stop()
		runner.recovery = nil
	}
	runner.conn = conn
	if runner.resumable {
		localChrome.releaseConnection(runner.ctx, leases...)
		wanted := make(map[string]bool, len(pending))
		for _, id := range pending {
			wanted[id] = true
		}
		for id, task := range runner.tasks {
			if !wanted[id] {
				if task.cancel != nil {
					task.cancel()
				}
				delete(runner.tasks, id)
			} else if task.result != nil {
				if c, data := runner.deliverLocked(id, task); c != nil && len(data) > 0 {
					resend = append(resend, outboundFrame{conn: c, data: data})
				}
			}
		}
	}
	runner.mu.Unlock()
	for _, frame := range resend {
		writeConnRaw(frame.conn, frame.data)
	}
	defer runner.suspend(conn)
	ctx, cancel := context.WithCancel(runner.ctx)
	defer cancel()
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				var message map[string]any
				runner.mu.Lock()
				if runner.conn == conn {
					message = map[string]any{"type": "ping", "supplement": runner.supplement, "loginState": true, "sshKeys": true, "relayOn": true}
					if runner.browser != "" {
						message["browser"] = runner.browser
					}
					if runner.relay != nil {
						message["relay"] = append([]string{}, runner.relayRules...)
					}
				}
				runner.mu.Unlock()
				if message != nil {
					writeConnJSON(conn, message)
				}
			}
		}
	}()
	seen := newSeenRing(seenRingCapacity)
	for {
		_ = conn.SetReadDeadline(time.Now().Add(30 * time.Second))
		var request job
		if err := conn.ReadJSON(&request); err != nil {
			if IsCloseError(err, CloseMessageTooBig) {
				fmt.Fprintln(os.Stderr, "vega-local: server refused a frame as too large (1009); results retry over HTTP")
			}
			return
		}
		if request.Type == "relay" {
			runner.mu.Lock()
			relay := runner.relay
			runner.mu.Unlock()
			if relay != nil {
				// Use runner.ctx (not per-SSE ctx) so transient SSE reconnects keep live NetworkRelay tunnels up.
				go relay(runner.ctx, request)
			}
			continue
		}
		if view, ok := runtimeFromJob(request); ok && runner.onRuntime != nil {
			runner.onRuntime(view)
		}
		if request.Type == "runtime" {
			continue
		}
		if request.Type == "pong" {
			runner.mu.Lock()
			runner.sessionBusy = request.Busy
			runner.mu.Unlock()
			continue
		}
		if request.Type == "update_ready" || request.Type == "update_busy" {
			runner.mu.Lock()
			if runner.updateReady != nil {
				select {
				case runner.updateReady <- request.Type == "update_ready":
				default:
				}
				if request.Type == "update_busy" {
					runner.sessionBusy = true
					runner.updateReady = nil
				}
			}
			runner.mu.Unlock()
			continue
		}
		if request.Type == "offline_ready" {
			// 站点已完成下线交接，接着会断开这条连接；不再重连由 connectBackend 的下线判断负责。
			continue
		}
		if request.Type == "task_status" {
			// 服务端算好的任务栏五档（对齐 Nova taskbar_status）：本地 appuse 优先级更高。
			if status := request.Status; status != nil {
				butterflyChipStatus(status.Kind, status.Text, status.Trailing, status.Detail, status.Thread)
			}
			continue
		}
		// Fire-and-forget Lane 0 control frames (without RPC UUID) are accepted alongside standard RPC ops.
		if request.Type == "exec_yield_now" {
			jobID, graceMs := request.JobID, request.GraceMs
			if jobID == "" && len(request.Args) > 0 {
				var req execYieldNowReq
				if json.Unmarshal(request.Args, &req) == nil {
					jobID, graceMs = req.JobID, req.GraceMs
				}
			}
			if jobID != "" && runner.bash != nil {
				runner.bash.yieldNow(jobID, graceMs)
			}
			continue
		}
		if request.Type == "exec_ack" {
			jobID := request.JobID
			if jobID == "" && len(request.Args) > 0 {
				var req execAckReq
				if json.Unmarshal(request.Args, &req) == nil {
					jobID = req.JobID
				}
			}
			if jobID != "" && runner.bash != nil {
				runner.bash.ack(jobID)
			}
			continue
		}
		if len(request.ID) != 36 {
			return
		}
		runner.mu.Lock()
		runner.lastActivity = time.Now()
		if request.Type == "ack" {
			if task := runner.tasks[request.ID]; task != nil && task.result != nil {
				delete(runner.tasks, request.ID)
			}
			runner.mu.Unlock()
			continue
		}
		if request.Op == "cancel" {
			if task := runner.tasks[request.ID]; task != nil {
				if task.cancel != nil {
					task.cancel()
				}
			} else {
				runner.recordEarlyCancelLocked(request.ID)
			}
			runner.mu.Unlock()
			continue
		}
		ctrl := isControlOp(request.Op)
		overCap := len(runner.tasks) >= maxRetainedTasks || (ctrl && runner.runningCtrl >= maxRunningCtrlOps) || (!ctrl && runner.runningData >= maxRunningDataOps)
		if seen.Has(request.ID) || runner.tasks[request.ID] != nil || overCap {
			runner.mu.Unlock()
			return
		}
		seen.Add(request.ID)
		taskCtx, stop := context.WithCancel(runner.ctx)
		if runner.consumeEarlyCancelLocked(request.ID) {
			stop()
		}
		task := &localJob{cancel: stop}
		runner.tasks[request.ID] = task
		runner.running++
		if ctrl {
			runner.runningCtrl++
		} else {
			runner.runningData++
		}
		bashStore := runner.bash
		runner.mu.Unlock()
		go func(request job, ctrl bool, bashStore *bashJobStore) {
			var result map[string]any
			if taskCtx.Err() != nil {
				if request.Op == "exec" {
					result = map[string]any{"output": "", "truncated": false, "exitCode": -1, "error": "Cancelled/timeout"}
				} else {
					result = failure("Cancelled/timeout")
				}
			} else if request.Op == "browser" {
				result = localChrome.execute(runner.ctx, taskCtx, request)
			} else {
				result = executeWithStore(taskCtx, request, bashStore)
			}
			stop()
			var outConn *Conn
			var outData []byte
			runner.mu.Lock()
			runner.running--
			if ctrl {
				runner.runningCtrl--
			} else {
				runner.runningData--
			}
			runner.lastActivity = time.Now()
			if runner.tasks[request.ID] == task {
				// Keep only results, never inputs: reconnecting must not replay an operation.
				task.result, _ = json.Marshal(map[string]any{"type": "result", "id": request.ID, "result": result})
				outConn, outData = runner.deliverLocked(request.ID, task)
				if !runner.resumable {
					delete(runner.tasks, request.ID)
				}
			}
			runner.mu.Unlock()
			writeConnRaw(outConn, outData)
		}(request, ctrl, bashStore)
	}
}

func resultUploader(origin, token, instance string) func(context.Context, []byte) error {
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return func(ctx context.Context, data []byte) error {
		// At least 30s, plus time for a slow uplink (64 KB/s).
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second+time.Duration(len(data)/(64<<10))*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, origin+"/api/local-agent/result", bytes.NewReader(data))
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Vega-Instance", instance)
		response, err := client.Do(req)
		if err != nil {
			return err
		}
		_, _ = io.Copy(io.Discard, response.Body)
		_ = response.Body.Close()
		if response.StatusCode != http.StatusOK {
			return fmt.Errorf("result upload: HTTP %d", response.StatusCode)
		}
		return nil
	}
}
